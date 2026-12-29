/**
 * Category walks that survive a refusal burst (2026-12-29).
 *
 * Zara and the Inditex brands walk hundreds of category calls and used to
 * swallow every failed one ("a dead category shouldn't stop the crawl"). That
 * is right for one dead category, and wrong when Akamai starts refusing the
 * runner's IP halfway through: the walk then returns, say, 70% of the
 * catalogue as if it were all of it, and the delist sweep (which only holds
 * back below 50%) marks the missing 30% sold out.
 *
 * So: failed items get one more try after a pause, at lower concurrency (most
 * refusals are bursts), and a walk that still lost a large share of its calls
 * throws — the stored rows stay as they are instead of being half-swept. A few
 * stragglers are only logged, as before.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface WalkOutcome<T> {
  /** Items whose call failed twice. */
  failed: T[];
  /** Items that failed the first time (retried). */
  retried: number;
  /** The last error message seen, for the log line. */
  lastError: string | null;
}

/**
 * Run `fn` over `items`, `concurrency` at a time. Items whose call throws are
 * collected and, after `pauseMs`, tried once more `retryConcurrency` at a time.
 */
export async function walkWithRetry<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  opts: { pauseMs?: number; retryConcurrency?: number } = {},
): Promise<WalkOutcome<T>> {
  let lastError: string | null = null;
  const run = async (list: T[], width: number): Promise<T[]> => {
    const failed: T[] = [];
    let i = 0;
    await Promise.all(
      Array.from({ length: Math.min(width, list.length) }, async () => {
        while (i < list.length) {
          const item = list[i++];
          try {
            await fn(item);
          } catch (err) {
            lastError = err instanceof Error ? err.message : String(err);
            failed.push(item);
          }
        }
      }),
    );
    return failed;
  };
  const first = await run(items, concurrency);
  if (first.length === 0) return { failed: [], retried: 0, lastError };
  await sleep(opts.pauseMs ?? Number(process.env.WALK_RETRY_PAUSE_MS ?? 15_000));
  const failed = await run(first, opts.retryConcurrency ?? 4);
  return { failed, retried: first.length, lastError };
}

/** Share of calls a walk may lose (after its retry) and still be stored. */
export const MAX_LOST_SHARE = 0.25;

/**
 * Throw when the walk lost more than `MAX_LOST_SHARE` of `total` calls (and
 * more than 5); otherwise log the stragglers, if any. `what` names the calls
 * ("categories", "product chunks").
 */
export function checkWalk(label: string, what: string, outcome: WalkOutcome<unknown>, total: number): void {
  const lost = outcome.failed.length;
  if (lost > 5 && lost > total * MAX_LOST_SHARE) {
    throw new Error(
      `${label}: ${lost} of ${total} ${what} failed after a retry (${outcome.lastError ?? "unknown error"}) — partial walk not stored`,
    );
  }
  if (outcome.retried > 0) {
    console.warn(
      `${label}: ${outcome.retried} of ${total} ${what} failed once, ${lost} still failed after a retry` +
        (outcome.lastError ? ` (${outcome.lastError})` : ""),
    );
  }
}
