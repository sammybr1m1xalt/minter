// ── The throttle that three modules each reinvented ─────────────────────────
//
// `doctor.ts` and `site-scanner.ts` carried byte-identical `mapLimit` loops and
// `reveal-deep.ts` carried a third (`pooled`). The behaviour worth testing is small
// but easy to get subtly wrong — order, width, and what happens on an empty list —
// and each copy was a fresh chance to get it wrong.

import { describe, expect, it } from "vitest";
import { DEFAULT_READ_CONCURRENCY, mapLimit } from "../src/concurrency";

const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms));

describe("mapLimit", () => {
  it("keeps the input order, whatever order the work finishes in", async () => {
    // Item 0 is the slowest, so a completion-ordered implementation would reverse.
    const out = await mapLimit([30, 20, 5, 1], 4, async (ms) => {
      await tick(ms);
      return ms * 2;
    });
    expect(out).toEqual([60, 40, 10, 2]);
  });

  it("never has more than `limit` in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    await mapLimit(Array.from({ length: 20 }, (_, i) => i), 3, async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await tick(2);
      inFlight--;
      return null;
    });
    expect(peak).toBe(3);
  });

  it("passes the index, so a caller can report progress by position", async () => {
    const seen: number[] = [];
    await mapLimit(["a", "b", "c"], 2, async (_item, i) => {
      seen.push(i);
      return i;
    });
    expect(seen.sort()).toEqual([0, 1, 2]);
  });

  it("does nothing, quickly, for an empty list", async () => {
    expect(await mapLimit([], 4, async () => 1)).toEqual([]);
  });

  it("clamps a limit that would otherwise deadlock or spin", async () => {
    // 0 in-flight would never start; negative likewise. Both mean "one at a time".
    for (const limit of [0, -3, Number.NaN]) {
      expect(await mapLimit([1, 2, 3], limit, async (n) => n * 10)).toEqual([10, 20, 30]);
    }
  });

  it("does not start more workers than items", async () => {
    let started = 0;
    await mapLimit([1, 2], 16, async (n) => {
      started++;
      return n;
    });
    expect(started).toBe(2);
  });

  it("propagates a rejection rather than returning a short list", async () => {
    await expect(
      mapLimit([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error("boom");
        return n;
      })
    ).rejects.toThrow("boom");
  });

  it("defaults to a number a public RPC will tolerate", () => {
    expect(DEFAULT_READ_CONCURRENCY).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_READ_CONCURRENCY).toBeLessThanOrEqual(8);
  });
});
