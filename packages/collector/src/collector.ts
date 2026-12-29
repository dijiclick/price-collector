import { writeFileSync } from "node:fs";
import { canResolveLive } from "../../../lib/live-lookup";
import { DEFAULT_COUNTRY, minPriceFor } from "../../../lib/countries";
import { refreshFeedCache } from "../../../lib/feed-cache";
import { hostGroup } from "./hosts";
import type { BrandAdapter, SizeVariant } from "./types";
import { diff, diffSizes, isBackfill } from "./differ";
import {
  connect,
  migrate,
  upsertProducts,
  latestSnapshots,
  insertSnapshots,
  insertEvents,
  pruneSnapshots,
  dbNow,
  countInStock,
  recentRuns,
  markMissingOutOfStock,
  getWatchedSizes,
  getVariantsByIds,
  getSizedExternalIds,
  key,
  type Db,
} from "./db";
import { setSizedLoader } from "./sizes";

/** Postgres `integer`: what a stored price must fit in. */
export const fitsInt = (n: number): boolean => Number.isFinite(n) && Math.abs(n) <= 2_147_483_647;

export interface BrandResult {
  brand: string;
  /** The market this result is for — the log line reads `zara/AE`. */
  country: string;
  count: number;
  events: number;
  /**
   * Of `count`: in stock, and reduced (listPrice above price). Recorded so the
   * watchdog sees a crawler that still collects but reads everything as sold
   * out (Universal Store, Mango 10-02) or loses every strike price.
   */
  inStock?: number;
  discounted?: number;
  /** Products no longer listed, marked out of stock this run. */
  gone?: number;
  /** Wall-clock split, so a slow run can be attributed without guesswork. */
  fetchMs?: number;
  writeMs?: number;
  error?: string;
  /**
   * Collected nothing while the brand still had stock from a previous run.
   * Adapters swallow fetch failures and return [], so a WAF/IP block looks
   * exactly like "nothing on sale" — this separates the two so a silently
   * dead brand fails the run instead of logging a green tick.
   */
  blocked?: boolean;
}

/**
 * Run every adapter, persist snapshots, and record diffed events. Per-brand isolated.
 * Uses bulk DB operations (a handful of queries per brand) so it stays fast against a
 * networked Postgres instead of doing per-product round-trips.
 */
/**
 * Per-brand ceiling. 5 minutes, raised from 4 on 2026-08-25.
 *
 * Beymen is the largest catalogue at ~42.000 products and was measured across
 * nine successful runs at 150–185s, with a failure the same day — i.e. it was
 * grazing a 240s limit and losing a whole sweep whenever it crossed. A brand
 * that times out is not fatal (the others still land, and it retries in 90
 * minutes), but it is the biggest catalogue going stale for no good reason.
 *
 * Costs nothing in practice: brands run six at a time, the whole sweep takes
 * ~6 minutes, and even the pathological case of every brand hanging is three
 * waves of 5 minutes against the workflow's 40-minute budget.
 */
const BRAND_TIMEOUT_MS = Number(process.env.BRAND_TIMEOUT_MS ?? 300000);

function withTimeout<T>(p: Promise<T>, ms: number, brand: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms).unref?.(),
    ),
  ]);
}

/**
 * How many brands fetch at once. Collecting them one after another made the run
 * the *sum* of every brand's fetch time (~14 min, against a 25 min job cap);
 * concurrently it is the slowest single brand instead. Brands each hit a
 * different host, so this adds no per-host load.
 */
const BRAND_CONCURRENCY = Number(process.env.BRAND_CONCURRENCY ?? 9);

/**
 * How many brands may be writing at once.
 *
 * This was hard-serialised (effectively 1) because a single brand's upsert was
 * enormous — Beymen rewrote ~45k rows every run. Change-detection cut the total
 * write time from 1413s to ~306s, so the thing the serialisation protected
 * against no longer exists, and one writer now leaves 4 of the pool's 5
 * connections idle while every other brand queues behind it.
 *
 * Kept below the pool size so the reads each brand does outside the gate
 * (dbNow, countInStock) still have connections to use.
 */
const WRITE_CONCURRENCY = Number(process.env.WRITE_CONCURRENCY ?? 3);

/**
 * Counting semaphore. A released slot is handed straight to the next waiter
 * rather than decremented and re-acquired — otherwise a caller arriving in the
 * gap between the decrement and the waiter waking would push past `width`.
 */
export function createGate(width: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function gate<T>(fn: () => Promise<T>): Promise<T> {
    if (active < width) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/**
 * How many markets of ONE brand may fetch at a time. One, and it should stay
 * one — see `hosts.ts` for why the per-brand concurrency inside each adapter
 * cannot simply be multiplied by the number of countries.
 */
const HOST_CONCURRENCY = Number(process.env.HOST_CONCURRENCY ?? 1);

export async function runCollect(adapters: BrandAdapter[], db: Db): Promise<BrandResult[]> {
  // Indexed rather than pushed, so the report keeps registry order regardless of
  // which brand happens to finish first.
  const results: BrandResult[] = new Array(adapters.length);
  // Lets rotating detail passes spend their budget on products with no stored
  // sizes first (sizes.ts). Read lazily, once per brand × market, only by
  // adapters that ask.
  setSizedLoader((brand, country) => getSizedExternalIds(db, brand, country));

  /**
   * Fetching parallelises freely; writing is bounded so a burst of brands cannot
   * exhaust the connection pool. Brands write disjoint rows — each one's
   * products, snapshots, events and delist sweep are scoped to its own brand —
   * so concurrent writers do not contend for the same tuples.
   */
  const withWriteLock = createGate(WRITE_CONCURRENCY);

  /**
   * One gate per origin, so the countries of a brand queue behind each other
   * while different brands still overlap. Built lazily from the adapter list
   * actually being run, so a Turkey-only sweep allocates one width-1 gate per
   * brand and behaves exactly as it did before this existed.
   */
  const hostGates = new Map<string, <T>(fn: () => Promise<T>) => Promise<T>>();
  const withHostLock = <T>(brand: string, fn: () => Promise<T>): Promise<T> => {
    const host = hostGroup(brand);
    let gate = hostGates.get(host);
    if (!gate) hostGates.set(host, (gate = createGate(HOST_CONCURRENCY)));
    return gate(fn);
  };

  // Which (product, size) pairs someone watches — bounds per-size back_in_stock
  // events to what's actually wanted. Read once; the set barely changes mid-run.
  const watchedSizes = await getWatchedSizes(db);

  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(BRAND_CONCURRENCY, adapters.length) }, async () => {
      while (cursor < adapters.length) {
        const i = cursor++;
        results[i] = await collectBrand(adapters[i], db, withWriteLock, withHostLock, watchedSizes);
      }
    }),
  );
  return results;
}

async function collectBrand(
  adapter: BrandAdapter,
  db: Db,
  withWriteLock: <T>(fn: () => Promise<T>) => Promise<T>,
  withHostLock: <T>(brand: string, fn: () => Promise<T>) => Promise<T>,
  watchedSizes: Map<number, Set<string>>,
): Promise<BrandResult> {
  const country = adapter.country ?? DEFAULT_COUNTRY;
  const res: BrandResult = { brand: adapter.brand, country, count: 0, events: 0 };
  try {
    const runStart = await dbNow(db);
    const prevInStock = await countInStock(db, adapter.brand, country);
    const fetchStart = Date.now();
    // `withTimeout` sits INSIDE the gate, so the 5-minute per-brand ceiling
    // starts when this market's turn does — a brand with four markets must not
    // time out three of them while queueing. `fetchMs` deliberately does
    // include the wait: that queueing is the cost of adding a market, and it is
    // exactly what should be visible when the 40-minute budget gets tight.
    const raw = await withHostLock(adapter.brand, () =>
      withTimeout(adapter.listProducts(country), BRAND_TIMEOUT_MS, adapter.brand),
    );
    res.fetchMs = Date.now() - fetchStart;
    // Stamp the adapter's market onto every record. Adapters that already set
    // their own country (once tasks 4–9 land) are left alone; the rest are
    // Turkish, which is what they are collecting.
    // Prices are stored as 32-bit integers of minor units. A luxury piece in
    // won (₩26.9M = 2,691,232,000) overflows and fails the whole brand's write
    // (THE OUTNET KR, 2026-11-10), so such rows are dropped here, for every store.
    const products = raw
      .map((r) => (r.country ? r : { ...r, country }))
      .filter((r) => fitsInt(r.price) && (r.listPrice == null || fitsInt(r.listPrice)));
    res.inStock = products.filter((p) => p.inStock).length;
    res.discounted = products.filter((p) => p.listPrice != null && p.listPrice > p.price).length;
    if (products.length === 0) {
      // Genuinely empty is possible (a brand with nothing listed), but a brand
      // that had stock last run and returns nothing now is a broken adapter or
      // an IP block — don't let that pass as success.
      if (prevInStock > 0) {
        res.blocked = true;
        res.error = `collected 0 products but ${prevInStock} were in stock last run — adapter broken or IP-blocked`;
      }
      return res;
    }

    const writeStart = Date.now();
    await withWriteLock(async () => {
      // Capture per-size availability BEFORE the upsert overwrites products.variants,
      // so diffSizes has a real "previous" to compare against. Only for watched ids.
      const prevVariants = watchedSizes.size
        ? await getVariantsByIds(db, [...watchedSizes.keys()])
        : new Map<number, SizeVariant[]>();

      const idByKey = await upsertProducts(db, products);
      const ids = products
        .map((p) => idByKey.get(key(p.brand, p.country ?? country, p.externalId))!)
        .filter(Boolean);
      const prevByProduct = await latestSnapshots(db, ids);

      const snapRows: { productId: number; price: number; listPrice: number | null; inStock: boolean }[] = [];
      const eventRows: { productId: number; e: ReturnType<typeof diff>[number] }[] = [];
      for (const rec of products) {
        const id = idByKey.get(key(rec.brand, rec.country ?? country, rec.externalId));
        if (!id) continue;
        const prev = prevByProduct.get(id) ?? null;
        const curr = { price: rec.price, listPrice: rec.listPrice, inStock: rec.inStock };
        for (const e of diff(prev, curr)) eventRows.push({ productId: id, e });

        // Per-size back_in_stock: only for sizes someone watches on this product.
        const sizesWatched = watchedSizes.get(id);
        if (sizesWatched?.size) {
          for (const label of diffSizes(prevVariants.get(id) ?? null, rec.variants?.sizes ?? [])) {
            if (sizesWatched.has(label)) {
              eventRows.push({
                productId: id,
                e: { type: "back_in_stock", oldPrice: null, newPrice: rec.price, pct: null, size: label },
              });
            }
          }
        }
        // Snapshot only on first sight or an actual change. Storing an identical
        // row for every product every run is what bloats the table — prices
        // rarely move between runs — and the latest stored snapshot still equals
        // the current state, so diffing and price history stay correct.
        if (
          !prev ||
          prev.price !== curr.price ||
          prev.listPrice !== curr.listPrice ||
          prev.inStock !== curr.inStock
        ) {
          snapRows.push({ productId: id, ...curr });
        }
        res.count++;
      }
      await insertSnapshots(db, snapRows);
      const newCount = eventRows.filter((r) => r.e.type === "new_product").length;
      if (isBackfill(newCount, products.length)) {
        console.log(`  ${adapter.brand}: backfill, ${newCount} new_product events not recorded`);
        for (let i = eventRows.length - 1; i >= 0; i--) if (eventRows[i].e.type === "new_product") eventRows.splice(i, 1);
      }
      await insertEvents(db, eventRows);
      res.events = eventRows.length;

      // Anything we didn't see this run is gone from the brand's listing — sold
      // out or delisted. Only sweep when the run looks complete, so a partial
      // collection (timeout, blocked category) can't wipe the whole brand —
      // unless the smaller count has held for several runs (sweepLooksComplete).
      const recent = products.length < prevInStock * 0.5
        ? await recentRuns(db, adapter.brand, country, STABLE_RUNS)
        : [];
      if (sweepLooksComplete(products.length, prevInStock, recent)) {
        // Tracked products of a resolvable brand are the reprice pass's to
        // own — the sweep never sees them, so "missing" is not evidence.
        res.gone = await markMissingOutOfStock(
          db, adapter.brand, country, runStart, canResolveLive(adapter.brand), ids,
        );
      }

      // Copy this brand's feed rows and catalogue tallies into the feed cache
      // (lib/feed-cache.ts) — last, so it sees the sweep's delistings too.
      // Inside the write gate: it reads rows this brand just wrote, and keeps
      // the database's concurrent writers at WRITE_CONCURRENCY. Never throws.
      await refreshFeedCache(
        db, country, adapter.brand, minPriceFor(country),
        eventRows.some((r) => r.e.type === "price_drop"),
      );
    });
    // Includes time queued behind another brand's write — that queueing is
    // exactly what we want visible, since the lock is serial by design.
    res.writeMs = Date.now() - writeStart;
  } catch (err) {
    res.error = err instanceof Error ? err.message : String(err);
  }
  return res;
}

/** CLI entry: connect, migrate, collect all registered brands, notify watchers, log. */
export async function main(adapters: BrandAdapter[]): Promise<void> {
  const db = await connect();
  await migrate(db);
  const results = await runCollect(adapters, db);
  // Defensive cap on history length (change-only inserts already keep it small).
  try {
    const pruned = await pruneSnapshots(db);
    if (pruned) console.log(`pruned ${pruned} old snapshot rows`);
  } catch (err) {
    console.error("prune failed:", err instanceof Error ? err.message : err);
  }
  // `zara` while only Turkey runs, `zara/AE` once a second market does — so an
  // existing log reader is unchanged and a multi-country run is attributable.
  const label = (r: BrandResult) => (r.country === DEFAULT_COUNTRY ? r.brand : `${r.brand}/${r.country}`);
  for (const r of results) {
    if (r.error) console.error(`✗ ${label(r)}: ${r.error}`);
    else
      console.log(
        `✓ ${label(r)}: ${r.count} products, ${r.events} events` +
          (r.gone ? `, ${r.gone} delisted` : "") +
          // Attribution for the run budget: minutes are billed by wall clock, so
          // knowing whether a slow brand is slow to fetch or slow to write is the
          // difference between tuning concurrency and tuning SQL.
          (r.fetchMs != null ? ` [fetch ${(r.fetchMs / 1000).toFixed(1)}s` : "") +
          (r.writeMs != null ? ` write ${(r.writeMs / 1000).toFixed(1)}s]` : r.fetchMs != null ? "]" : ""),
      );
  }
  // A burst of refusals in one market is the runner's IP on a bot wall's list
  // (2026-12-29: zara, five Inditex brands, Michael Kors, Zalando, COS,
  // Weekday and & Other Stories all 403 in one GB job; the run before passed).
  // Retrying from the same machine meets the same wall, so the brands are
  // written to REFUSED_OUT and collect-intl.yml re-runs them on a fresh runner.
  if (process.env.REFUSED_OUT) {
    const refused = refusedBrands(results);
    try {
      writeFileSync(process.env.REFUSED_OUT, refused.join(","));
      if (refused.length) console.log(`refused burst: ${refused.join(", ")} — listed for a retry on another runner`);
    } catch (err) {
      console.warn("refused list not written:", err instanceof Error ? err.message : err);
    }
  }
  // Crawler watchdog: record every brand's outcome. Its own failure-tolerant
  // block — the table arrives with db/schema.sql, and a watchdog must never be
  // the reason a run fails.
  await recordRun(db, results).catch((err: unknown) =>
    console.warn("watchdog: run not recorded:", err instanceof Error ? err.message : err),
  );
  // SWEEP_ONLY: collect and stop. The international matrix runs one job per
  // market, and twenty notifiers racing over the same unsent events would send
  // each alert more than once — nothing locks them. So those jobs only write
  // events, and the Turkish sweep's notifier (every 90 min) sends them all:
  // it reads events regardless of country, and reprices every tracked product.
  if (sweepOnly()) {
    await db.close();
    failOnBlocked(results, label);
    return;
  }
  // After the sweeps and before anyone is notified: a drop found here has to
  // reach the same run's notifier, or it waits 90 minutes for no reason.
  try {
    const { repriceTracked } = await import("./reprice");
    const r = await repriceTracked(db);
    if (r.considered > 0) {
      console.log(
        `↻ reprice: ${r.repriced}/${r.considered} re-checked, ${r.changed} moved, ` +
          `${r.events} events` + (r.gone ? `, ${r.gone} gone from the shop` : "") +
          (r.failed ? `, ${r.failed} unreachable` : ""),
      );
    }
  } catch (err) {
    console.error("reprice failed:", err instanceof Error ? err.message : err);
  }

  try {
    const { notify } = await import("./notifier");
    await notify(db);
  } catch (err) {
    console.error("notifier failed:", err instanceof Error ? err.message : err);
  }
  try {
    const { pushNotify } = await import("./push");
    await pushNotify(db);
  } catch (err) {
    console.error("push notifier failed:", err instanceof Error ? err.message : err);
  }
  // Stilist alarms (saved searches): after reprice and pushNotify, so every
  // product and event this run wrote is in catalogue_items/events.
  try {
    const { pushStilistAlarms } = await import("./stilist-alarms");
    await pushStilistAlarms(db);
  } catch (err) {
    console.error("stilist alarms failed:", err instanceof Error ? err.message : err);
  }
  try {
    const { pushReminders } = await import("./push-reminder");
    await pushReminders(db);
  } catch (err) {
    console.error("push reminders failed:", err instanceof Error ? err.message : err);
  }
  // News (round-up, sale start, calendar) — capped and evening-only; never
  // allowed to fail a collection run.
  try {
    const { detectBrandSales } = await import("./brand-sales");
    await detectBrandSales(db);
    // A sale start or a calendar eve first: rarer, and the day's one nudge goes to
    // it. Then the one push a day, to everybody who had no nudge today (push-brands.ts).
    const { pushNews } = await import("./push-news");
    await pushNews(db);
    const { pushBrands } = await import("./push-brands");
    await pushBrands(db);
  } catch (err) {
    console.error("push news failed:", err instanceof Error ? err.message : err);
  }
  // First-week series for devices that track nothing yet — after news, so the
  // shared nudge budget already counts tonight's round-ups.
  try {
    const { pushWelcome } = await import("./push-welcome");
    await pushWelcome(db);
    const { prunePushLog } = await import("./push-log");
    await prunePushLog(db);
  } catch (err) {
    console.error("push welcome failed:", err instanceof Error ? err.message : err);
  }
  await db.close();
  failOnBlocked(results, label);
}

export const sweepOnly = (env: NodeJS.ProcessEnv = process.env): boolean => env.SWEEP_ONLY === "1";

/** Error-free runs in a row, at about this run's size, that prove a shrink is real. */
export const STABLE_RUNS = 3;

/**
 * Whether this run may delist what it did not see.
 *
 * Normally: it collected at least half of what is in stock in the database, so
 * a partial walk (timeout, blocked category) cannot wipe the brand.
 *
 * But that guard alone ratchets. The in-stock count it compares against is
 * exactly what the sweep would have cleared, so once a brand's real sale more
 * than halves, the stale rows keep the count high, the guard skips the sweep,
 * and they stay "in stock" for good. Åhléns SE, 2026-10-23: the beauty sale
 * ended, runs settled at 201 rows while the feed held 392, and 211 deals —
 * every one a 404 on the shop — sat in the feed, last seen 2026-10-22.
 *
 * So the sweep also runs when the previous STABLE_RUNS runs all succeeded at
 * about this size (within 20%): one short run is a hiccup; the same short
 * count four times running is the catalogue. Pure.
 */
export function sweepLooksComplete(
  count: number,
  prevInStock: number,
  recent: { products: number; error: string | null }[],
): boolean {
  if (prevInStock === 0 || count >= prevInStock * 0.5) return true;
  if (count === 0 || recent.length < STABLE_RUNS) return false;
  return recent
    .slice(0, STABLE_RUNS)
    .every((r) => !r.error && r.products > 0 && Math.abs(r.products - count) <= 0.2 * Math.max(r.products, count));
}

/** How many refused brands in one run count as an IP-wide block (one alone is usually that shop's own wall). */
export const REFUSED_BURST = Number(process.env.REFUSED_BURST ?? 3);

/**
 * Brands refused outright (HTTP 403/429, nothing collected) in this run — only
 * when at least `REFUSED_BURST` of them were, the signature of a blocked IP.
 */
export function refusedBrands(results: Pick<BrandResult, "brand" | "error" | "count">[], burst = REFUSED_BURST): string[] {
  const refused = [...new Set(
    results.filter((r) => r.error && !r.count && /\bHTTP (403|429)\b/.test(r.error)).map((r) => r.brand),
  )];
  return refused.length >= burst ? refused : [];
}

function failOnBlocked(results: BrandResult[], label: (r: BrandResult) => string): void {
  // Fail the run so CI actually tells us a brand died. Only for brands that
  // went from "had stock" to "collected nothing" — a thrown error is usually a
  // transient hiccup that self-heals next run, so it logs but doesn't fail.
  const blocked = results.filter((r) => r.blocked);
  if (blocked.length > 0) {
    console.error(
      `\n${blocked.length} brand(s) collected nothing despite having stock: ` +
        blocked.map(label).join(", ") +
        `\nLikely an IP block (route that brand through a proxy) or a broken adapter.`,
    );
    process.exitCode = 1;
  }
}

/** One row per brand result in collector_runs, then drop rows older than 30 days. */
export async function recordRun(db: Db, results: BrandResult[], at: Date = new Date()): Promise<void> {
  if (results.length === 0) return;
  const runAt = at.toISOString();
  for (const r of results) {
    await db.query(
      `INSERT INTO collector_runs (run_at, brand, country, products, events, fetch_ms, write_ms, error, in_stock, discounted)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
      [
        runAt, r.brand, r.country, r.count, r.events, r.fetchMs ?? null, r.writeMs ?? null,
        r.error?.slice(0, 500) ?? null, r.inStock ?? null, r.discounted ?? null,
      ],
    );
  }
  await db.query(`DELETE FROM collector_runs WHERE run_at < $1::timestamptz - interval '30 days'`, [runAt]);
}
