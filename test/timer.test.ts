// ── A delay longer than a timer can hold ────────────────────────────────────
//
// The bug this covers was invisible until it was arithmetic: `setTimeout` stores its
// delay in a signed 32-bit integer, so anything above 2,147,483,647 ms (~24.8 days)
// is not "a long wait", it is 1 ms. A mint scheduled further out than that fired
// immediately — which, for a command whose whole purpose is to wait for a moment,
// means it did the opposite of what was asked. The second half of the bug was the
// final approach: an unbounded spin on the clock, which pinned a core and could
// hang forever if the system clock stepped backwards.
//
// The sleep is injected, so these tests are exact: they see the numbers that would
// have reached setTimeout.

import { describe, expect, it } from "vitest";
import { MAX_SPIN_MS, MAX_TIMEOUT_MS, sleepUntilNear } from "../src/timer";

/**
 * A recording sleep over a virtual clock: it never waits, and it moves time forward
 * by exactly what it was asked for — so a half-year wait is milliseconds of test.
 */
function recorder(start = 1_700_000_000_000) {
  const asked: number[] = [];
  let clock = start;
  return {
    asked,
    now: () => clock,
    sleep: async (ms: number) => {
      asked.push(ms);
      clock += ms;
    },
    fireIn: (ms: number) => new Date(start + ms),
  };
}

describe("sleepUntilNear", () => {
  it("never asks a timer for more than it can hold", async () => {
    const { asked, sleep, now, fireIn } = recorder();
    // Half a year out: several chunks of the maximum, plus a remainder.
    const fire = fireIn(180 * 24 * 3600 * 1000);
    await sleepUntilNear(fire, 0, sleep, now);
    expect(asked.length).toBeGreaterThan(1);
    for (const ms of asked) expect(ms).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
    // And the chunks add up to the distance it was asked to cover.
    const total = asked.reduce((a, b) => a + b, 0);
    expect(Math.abs(total - (fire.getTime() - 1_700_000_000_000))).toBeLessThan(1_000);
  });

  it("returns immediately when the moment has already passed", async () => {
    const { asked, sleep, now, fireIn } = recorder();
    await sleepUntilNear(fireIn(-5_000), 0, sleep, now);
    expect(asked).toEqual([]);
  });

  it("stops `slack` short of the moment, so the caller can fire early", async () => {
    const { asked, sleep, now, fireIn } = recorder();
    await sleepUntilNear(fireIn(10_000), 250, sleep, now);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBeLessThanOrEqual(10_000 - 250);
    expect(asked[0]).toBeGreaterThan(9_000);
  });

  it("sleeps in the longest chunks it is allowed, not in fixed steps", async () => {
    // Three hours is one sleep, not a hundred: the point of chunking is the ceiling,
    // not a polling interval.
    const { asked, sleep, now, fireIn } = recorder();
    await sleepUntilNear(fireIn(3 * 3600 * 1000), 0, sleep, now);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBeGreaterThan(2 * 3600 * 1000);
  });

  it("keeps the final spin short", () => {
    // The spin exists to land inside the last few milliseconds; a large window would
    // burn a core while the operator waits.
    expect(MAX_SPIN_MS).toBeLessThanOrEqual(250);
  });
});
