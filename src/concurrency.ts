// ── Fan out, but not all at once ────────────────────────────────────────────
//
// Three modules had grown their own copy of this loop — `doctor.ts`, `site-scanner.ts`
// and `reveal-deep.ts` (as `pooled`). Two of them were byte-identical, which is the
// usual sign that the fourth copy, written by whoever needed it next, would differ in
// a way nobody notices until a scan comes back short.
//
// The reason each of them exists at all is in reveal-deep's comment: *"a flat
// Promise.all over 30 getters throttles most RPCs."* Public endpoints and market
// APIs answer a burst of parallel requests with 429s, and a 429 in this codebase is
// an answer of "unknown", not an error — so the cheap-looking `Promise.all` does not
// fail loudly, it quietly reports less.
//
// One implementation, so the number of requests in flight is a decision rather than
// an accident.

/**
 * Run `fn` over `items` with at most `limit` in flight, preserving input order.
 *
 * `limit` is clamped to at least one and at most `items.length` — asking for more
 * workers than items would start threads that immediately find nothing to do, and
 * a limit of 0 would never finish the call, which is a deadlock rather than a
 * throttle. A rejection propagates, exactly as `Promise.all` would: callers in this
 * repo wrap their own per-item errors where they want a partial answer.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  if (items.length === 0) return out;

  const asked = Number.isFinite(limit) ? Math.floor(limit) : 1;
  const width = Math.max(1, Math.min(asked, items.length));
  let next = 0;

  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });

  await Promise.all(workers);
  return out;
}

/** How many RPC reads this codebase sends at once when nobody says otherwise. */
export const DEFAULT_READ_CONCURRENCY = 4;
