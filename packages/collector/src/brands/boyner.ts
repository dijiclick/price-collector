import type { ProductRecord, SizeVariant } from "../types";
import { getJson } from "../http";
import { categoryPath, toMinor } from "../normalize";

// Boyner — big Turkish multi-brand store. Its mobile listing API (same host the
// app uses) is public — no auth, just an app-style UA. Every page of each
// category is walked, so this is the FULL in-stock catalogue of those
// categories (2026-10-19): discounted rows as before, full-price rows with
// `listPrice: null`.
const API = "https://mpcore-listingsearch-prod.boyner.com.tr/api/v2/product/search";
const SITE = "https://www.boyner.com.tr";
const CATEGORIES = [1, 4]; // Kadın (women), Kozmetik (beauty)
// CategoryID is the section: 1 is the women's tree; 4 (beauty) carries no gender.
const CATEGORY_GENDER: Record<number, ProductRecord["gender"]> = { 1: "kadin", 4: null };
const MAX_PAGES = Number(process.env.BOYNER_MAX_PAGES ?? 6000); // per category; women is ~3,560 today
const HEADERS = { "User-Agent": "okhttp/4.12.0" }; // mimic the app client

const LETTER_SIZES = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL", "4XL", "5XL"];
function sizeRank(label: string): number {
  const n = Number(label.replace(",", "."));
  if (Number.isFinite(n)) return n; // numeric sizes sort by value
  const i = LETTER_SIZES.indexOf(label.toUpperCase());
  return i >= 0 ? -100 + i : 500; // letter sizes in canonical order, first
}

/** Per-size stock from Variants[]: sum the Stocks[].Quantity per size, sorted. */
function pickSizes(p: any): SizeVariant[] {
  const seen = new Set<string>();
  const sizes: SizeVariant[] = [];
  for (const v of p?.Variants ?? []) {
    const label = String(v?.Size?.AttributeValueText ?? "").trim();
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const qty = (v?.Stocks ?? []).reduce((s: number, x: any) => s + (Number(x?.Quantity) || 0), 0);
    sizes.push({ label, availability: qty <= 0 ? "out_of_stock" : qty <= 2 ? "low_on_stock" : "in_stock" });
  }
  return sizes.sort((a, b) => sizeRank(a.label) - sizeRank(b.label));
}

/**
 * Every EAN on the product, product-level plus one per size. The listing API
 * already returns these, so this costs no extra requests — and the per-size
 * ones matter because a shopper scans the tag of the size in their hand, which
 * is never the product-level code.
 */
function collectBarcodes(p: any): string[] | null {
  const out = new Set<string>();
  const add = (v: unknown) => {
    const s = String(v ?? "").replace(/\D/g, "");
    if (s.length >= 8 && s.length <= 14) out.add(s);
  };
  add(p?.Barcode);
  for (const v of p?.Variants ?? []) {
    add(v?.Barcode);
    for (const st of v?.Stocks ?? []) add(st?.Barcode);
  }
  return out.size > 0 ? [...out] : null;
}

/**
 * Boyner prices, by `PriceInfo.CampaignType` (surveyed live 2026-09-25):
 *
 * - `discount` — a direct markdown: StrikeThrough crossed out, Actual paid.
 * - `inBasketWithDiscount` — an "Özel Fiyat" campaign: CampaignPrice is the
 *   price the product page prints as "Sepette …" and every basket gets it with
 *   no code, card or minimum; Actual is the price printed above it.
 * - `bestOffer` — a "Sepette %N İndirim" coupon-style offer whose price lives
 *   ONLY in `PriceInfo.Price`. That price is never read. When a bestOffer
 *   product also carries a CampaignPrice, the product page shows CampaignPrice
 *   as the plain price and does NOT print Actual at all (checked on
 *   p-15930828: "649,95 TL · %30 İndirim Sepette 454,96 TL", no 799,99
 *   anywhere) — so quoting Actual as its was-price invented a discount the
 *   shop does not show. Only a StrikeThrough can make it a deal there.
 *
 * Loyalty offers (Hopi "paracık") and multi-buy / basket-threshold campaigns
 * ("2 Ürün ve Üzeri %25", "Her 3000 TL'ye 300 TL") appear in `Campaigns[]`
 * with no price of their own and are never read either.
 */
export function boynerPrice(p: any): { price: number; oldPrice: number } {
  const camp = Number(p?.CampaignPrice);
  const actual = Number(p?.ActualPriceToShowOnScreen);
  const strike = Number(p?.StrikeThroughPriceToShowOnScreen);
  const type = p?.PriceInfo?.CampaignType;
  if (camp > 0 && type === "bestOffer") return { price: camp, oldPrice: strike > actual ? strike : NaN };
  if (camp > 0) return { price: camp, oldPrice: actual };
  return { price: actual, oldPrice: strike };
}

export function mapProduct(p: any, gender: ProductRecord["gender"]): ProductRecord | null {
  const id = p?.ID != null ? String(p.ID) : "";
  const { price, oldPrice: was } = boynerPrice(p);
  // `DiscountRate` is the shop's own "this is reduced" flag, and the gate the
  // sale-only crawl used: without it there is no was-price (a basket campaign
  // on an unreduced item is just its price), so a deal is never inferred.
  const oldPrice = Number(p?.DiscountRate) > 0 ? was : NaN;
  if (!id || !Number.isFinite(price) || price <= 0) return null;
  const uri: string | undefined = p?.FriendlyURI;
  const sizes = pickSizes(p);
  // Colours are separate products; ColorVariants lists the whole set (incl.
  // self). Group on the smallest id so they collapse to one card + swatches.
  const colorIds = (p?.ColorVariants ?? [])
    .map((c: any) => Number(c?.ProductId))
    .filter((n: number) => n > 0);
  const groupKey = colorIds.length > 1 ? "boyner:" + Math.min(Number(id), ...colorIds) : null;
  return {
    brand: "boyner",
    externalId: id,
    barcodes: collectBarcodes(p),
    name: p?.DisplayName ?? "",
    url: uri ? `${SITE}/${uri}` : SITE,
    imageUrl: p?.FirstProductImageUrl ?? null,
    price: toMinor(price),
    listPrice: Number.isFinite(oldPrice) && oldPrice > price ? toMinor(oldPrice) : null,
    currency: "TRY",
    inStock: p?.HasStock !== false,
    // The shop's breadcrumb ("Kadın > Giyim > Pantolon > Denim Pantolon"); the
    // label ("Love My Body", which filed 231 trousers as tops) is `maker` (2026-10-26).
    category: categoryPath(Array.isArray(p?.BreadCrumbs) ? p.BreadCrumbs.map((b: any) => b?.DisplayName) : [p?.CategoryName]),
    maker: typeof p?.BrandName === "string" && p.BrandName.trim() ? p.BrandName.trim() : null,
    gender,
    variants: sizes.length > 0 ? { colors: [], sizes } : null,
    groupKey,
    colorName: p?.ColorName ?? p?.Color ?? null,
  };
}

export const brand = "boyner";

/**
 * `OrderOption=Sale` is not monotonic in DiscountRate: zero-discount pages are
 * interleaved all through the ordering, deterministically. The old loop stopped
 * at the first page with no discount on it, which for CategoryID 1 is page 31 of
 * 2776 — and discounts run the entire depth (page 821 is still 23/24 reduced).
 * That single `break` was the real limiter; raising MAX_PAGES 60x changed
 * nothing while it was there.
 *
 * Page count is fixed at 24 per request (no page-size override exists:
 * PageSize/Size/Take/Limit all ignored, rechecked 2026-10-19), so full coverage
 * means ~3,900 requests (measured 2026-10-19: 93.7k products, 6.5k reduced,
 * 52 s from the Mac) — the same walk the sale-only crawl already made; only the
 * discount filter is gone. That
 * needs a wide pool to fit the 240s budget. Measured on one connection: 24
 * workers 224s (too close to the ceiling to risk), 32 workers 190s, 48 workers
 * 115s — all returning the same product count, so nothing is being throttled
 * away at the wider settings.
 */
const PAGE_CONCURRENCY = Number(process.env.BOYNER_CONCURRENCY ?? 48);

/**
 * Re-ask the pages a walk lost, in rounds: after each pause, `width` at a
 * time. Returns the pages still missing. One round at 10 s was not enough on
 * the runners (2026-11-24: 3 pages of category 4 lost two runs running, while
 * the same walk from a home line lost none), so a second, narrower round
 * follows a longer pause. Costs nothing when no page was lost.
 */
export async function retryPages(
  pages: number[],
  fetchPage: (n: number) => Promise<any>,
  absorb: (data: any) => void,
  rounds: { pauseMs: number; width: number }[] = [
    { pauseMs: 10_000, width: 4 },
    { pauseMs: 30_000, width: 2 },
  ],
): Promise<number[]> {
  let todo = [...pages];
  for (const { pauseMs, width } of rounds) {
    if (!todo.length) break;
    await new Promise((r) => setTimeout(r, pauseMs));
    const queue = todo;
    const lost: number[] = [];
    await Promise.all(
      Array.from({ length: Math.min(width, queue.length) }, async () => {
        for (let n = queue.shift(); n != null; n = queue.shift()) {
          const d = await fetchPage(n);
          if (d?.Result) absorb(d);
          else lost.push(n);
        }
      }),
    );
    todo = lost.sort((a, b) => a - b);
  }
  return todo;
}

/**
 * Re-ask rounds for pages lost in the walk. They run once, after EVERY
 * category has been walked, so the first round already comes a full category
 * walk (~40-60 s) after the burst that lost them. 2026-12-28/29: runners lost
 * 2-13 pages of category 1 in 5 of 8 runs and the old in-place rounds (10 s +
 * 30 s pauses) never won them back, while the same pages answered fine from a
 * quiet line minutes later.
 */
const LATE_ROUNDS = [
  { pauseMs: 5_000, width: 4 },
  { pauseMs: 20_000, width: 2 },
  { pauseMs: 40_000, width: 1 },
];
/** Retries stop being started past this point, well inside the 300 s brand timeout. */
const WALK_DEADLINE_MS = Number(process.env.BOYNER_DEADLINE_MS ?? 250_000);

/** `order` "fill" asks the default ordering, for the gap-fill walk. */
type PageFetcher = (cat: number, page: number, order?: "sale" | "fill") => Promise<any>;

/** Walk every category, retry the lost pages at the end, refuse a partial catalogue. */
export async function walkCategories(
  fetchPage: PageFetcher,
  opts: {
    categories?: number[];
    concurrency?: number;
    rounds?: { pauseMs: number; width: number }[];
    deadlineMs?: number;
    now?: () => number;
  } = {},
): Promise<ProductRecord[]> {
  const categories = opts.categories ?? CATEGORIES;
  const rounds = opts.rounds ?? LATE_ROUNDS;
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.deadlineMs ?? WALK_DEADLINE_MS);
  const byId = new Map<string, ProductRecord>();
  const walks: { cat: number; total: number; pages: number; seen: Set<string>; failed: number[]; lost: number }[] = [];

  const absorbInto = (seen: Set<string>, gender: ProductRecord["gender"]) => (data: any) => {
    for (const p of data?.Result?.ProductList ?? []) {
      if (p?.ID != null) seen.add(String(p.ID));
      const rec = mapProduct(p, gender);
      if (rec) byId.set(rec.externalId, rec);
    }
  };

  for (const cat of categories) {
    const gender = CATEGORY_GENDER[cat] ?? null;
    const seen = new Set<string>();
    const absorb = absorbInto(seen, gender);
    // Page 1 reports TotalPageCount, which is what bounds the crawl.
    const first = await fetchPage(cat, 1);
    if (!first?.Result) throw new Error(`boyner: category ${cat} page 1 failed — partial catalogue refused`);
    absorb(first);
    const total = Number(first.Result.TotalItemCount ?? 0);
    const pages = Number(first.Result.TotalPageCount ?? 1);
    if (pages > MAX_PAGES) throw new Error(`boyner: category ${cat} has ${pages} pages, over the cap of ${MAX_PAGES}`);

    let next = 2;
    const failed: number[] = [];
    await Promise.all(
      Array.from({ length: Math.min(opts.concurrency ?? PAGE_CONCURRENCY, Math.max(0, pages - 1)) }, async () => {
        while (next <= pages) {
          const n = next++;
          const d = await fetchPage(cat, n);
          if (d?.Result) absorb(d);
          else failed.push(n);
        }
      }),
    );
    walks.push({ cat, total, pages, seen, failed, lost: 0 });
  }

  // A lost page is 24 rows the collector would mark sold out: retry them (a few
  // at a time, after a pause — Cloudflare answers a burst with 429 for a
  // while).
  for (const w of walks) {
    if (!w.failed.length) continue;
    const gender = CATEGORY_GENDER[w.cat] ?? null;
    let todo = w.failed.splice(0);
    for (const round of rounds) {
      if (!todo.length || now() + round.pauseMs > deadline) break;
      todo = await retryPages(todo, (n) => fetchPage(w.cat, n), absorbInto(w.seen, gender), [round]);
    }
    w.lost = todo.length;
  }
  // OrderOption=Sale repeats rows across pages (2026-12-29: 93,682 distinct IDs
  // in 95,140 rows of category 1, ~1.5% the walk never sees; it was under 1% on
  // 12-28 and the check below passed). The default ordering repeats different
  // rows, so one walk in it fills the gap: the union was 95,059 of 95,140.
  //
  // The same walk recovers pages that stay lost after every retry. Since
  // 2026-12-29 21:10 two Sale-ordered pages of category 4 answer HTTP 500 to the
  // runners on every attempt (8x per run, 9 runs refused, all 118k rows stale),
  // while the rest of the walk is fine: the default ordering serves those rows
  // on other pages, and the completeness check below still refuses a real gap.
  for (const w of walks) {
    if (!w.lost && w.seen.size >= w.total * 0.99) continue;
    if (w.lost) console.warn(`boyner: ${w.lost} Sale pages of category ${w.cat} still lost after retries — filling from the default order`);
    const gender = CATEGORY_GENDER[w.cat] ?? null;
    const absorb = absorbInto(w.seen, gender);
    let next = 1;
    await Promise.all(
      Array.from({ length: Math.min(opts.concurrency ?? PAGE_CONCURRENCY, w.pages) }, async () => {
        while (next <= w.pages && now() < deadline) {
          const d = await fetchPage(w.cat, next++, "fill");
          if (d?.Result) absorb(d);
        }
      }),
    );
  }
  for (const w of walks) {
    // Paging a live index can shift rows between pages mid-walk; more than 1%
    // short of the shop's own count means the collector would sell out real stock.
    if (w.seen.size < w.total * 0.99) {
      const lost = w.lost ? ` (${w.lost} listing pages lost)` : "";
      throw new Error(`boyner: category ${w.cat} walk saw ${w.seen.size} of ${w.total} products${lost} — partial catalogue refused`);
    }
  }
  return [...byId.values()];
}

export async function listProducts(): Promise<ProductRecord[]> {
  const reasons = new Map<string, number>();
  const fetchPage: PageFetcher = (cat, page, order = "sale") =>
    getJson<any>(`${API}?CategoryID=${cat}&Page=${page}${order === "sale" ? "&OrderOption=Sale" : ""}`, {
      headers: HEADERS,
      // No timeout before 2026-12-29: one hung request held the brand to the
      // 300 s cut-off (12-28 22:40 run).
      timeoutMs: 30_000,
    }).catch((e) => {
      const why = String(e?.message ?? e).replace(/ for https?:\/\/\S+/, "").slice(0, 60);
      reasons.set(why, (reasons.get(why) ?? 0) + 1);
      return null;
    });
  try {
    return await walkCategories(fetchPage);
  } finally {
    if (reasons.size) console.warn(`boyner: lost page attempts: ${[...reasons].map(([k, v]) => `${v}× ${k}`).join(", ")}`);
  }
}
