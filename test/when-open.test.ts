import { describe, expect, it } from "vitest";
import { siteGateFromSummary, waitUntilOpen } from "../src/when-open";
import type { SiteLimitSummary } from "../src/site-limits";

const summary = (over: Partial<SiteLimitSummary> & { packs?: any[] }): SiteLimitSummary => ({
  ok: true,
  text: "site",
  packs: [],
  wallet: null,
  ...over,
});

const pack = (over: Record<string, unknown> = {}) => ({
  packId: "1",
  playerCap: 5,
  sold: 10,
  maxSales: 100,
  accepting: true,
  price: "1",
  resetsAt: null,
  ...over,
});

describe("siteGateFromSummary", () => {
  it("is open when a pack accepts and supply is left", () => {
    expect(siteGateFromSummary(summary({ packs: [pack()] })).state).toBe("open");
  });

  it("is closed when every pack refuses", () => {
    const got = siteGateFromSummary(summary({ packs: [pack({ accepting: false })] }));
    expect(got.state).toBe("closed");
    expect(got.detail).toContain("accepting=false");
  });

  it("is sold-out — terminal — when every pack has exhausted supply", () => {
    const got = siteGateFromSummary(
      summary({ packs: [pack({ sold: 34689, maxSales: 34689 })] })
    );
    expect(got.state).toBe("sold-out");
    expect(got.detail).toContain("34689/34689");
  });

  it("prefers sold-out over closed: waiting cannot help either way", () => {
    const got = siteGateFromSummary(
      summary({ packs: [pack({ accepting: false, sold: 5, maxSales: 5 })] })
    );
    expect(got.state).toBe("sold-out");
  });

  it("is unknown when the site published nothing decisive", () => {
    expect(siteGateFromSummary(null).state).toBe("unknown");
    expect(siteGateFromSummary(summary({ ok: false, packs: [] })).state).toBe("unknown");
    expect(
      siteGateFromSummary(summary({ packs: [pack({ accepting: null, sold: null, maxSales: null })] }))
        .state
    ).toBe("unknown");
  });
});

const clock = (start = 1_000_000) => {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
};

describe("waitUntilOpen", () => {
  it("returns as soon as the selector simulates clean", async () => {
    const c = clock();
    let probes = 0;
    const got = await waitUntilOpen({
      checkLive: async () => {
        probes++;
        return probes >= 3 ? { live: true, reason: "simulation succeeded" } : { live: false, reason: "reverted" };
      },
      now: c.now,
      sleep: c.sleep,
      pollMs: 1000,
      timeoutMs: 60_000,
    });
    expect(got.opened).toBe(true);
    expect(got.polls).toBe(3);
    expect(got.terminal).toBe(false);
  });

  it("does not fire while the site still refuses, even if the call simulates", async () => {
    const c = clock();
    const got = await waitUntilOpen({
      checkLive: async () => ({ live: true, reason: "simulation succeeded" }),
      checkSite: async () => ({ state: "closed", detail: "accepting=false" }),
      now: c.now,
      sleep: c.sleep,
      pollMs: 1000,
      timeoutMs: 3000,
    });
    expect(got.opened).toBe(false);
    expect(got.reason).toMatch(/timed out/);
    expect(got.reason).toContain("site still refuses");
  });

  it("stops immediately and terminally when the drop is sold out", async () => {
    const c = clock();
    let liveChecks = 0;
    const got = await waitUntilOpen({
      checkLive: async () => {
        liveChecks++;
        return { live: false, reason: "reverted" };
      },
      checkSite: async () => ({ state: "sold-out", detail: "supply exhausted (5/5 sold)" }),
      now: c.now,
      sleep: c.sleep,
      pollMs: 1000,
      timeoutMs: 600_000,
    });
    expect(got.opened).toBe(false);
    expect(got.terminal).toBe(true);
    expect(got.polls).toBe(1);
    expect(liveChecks).toBe(0); // no point probing the chain
  });

  it("keeps waiting on timeout when the reason is unknown, not closed", async () => {
    const c = clock();
    const got = await waitUntilOpen({
      checkLive: async () => {
        throw new Error("rpc unreachable");
      },
      now: c.now,
      sleep: c.sleep,
      pollMs: 1000,
      timeoutMs: 5000,
    });
    expect(got.opened).toBe(false);
    expect(got.reason).toContain("probe failed");
    expect(got.terminal).toBe(false);
  });

  it("treats a failed site probe as unknown, not closed", async () => {
    const c = clock();
    let probes = 0;
    const got = await waitUntilOpen({
      checkLive: async () => {
        probes++;
        return probes >= 2 ? { live: true, reason: "simulation succeeded" } : { live: false, reason: "reverted" };
      },
      checkSite: async () => {
        throw new Error("429");
      },
      now: c.now,
      sleep: c.sleep,
      pollMs: 1000,
      timeoutMs: 60_000,
    });
    expect(got.opened).toBe(true);
  });

  it("backs off between polls but never past the cap", async () => {
    const c = clock();
    const waits: number[] = [];
    await waitUntilOpen({
      checkLive: async () => ({ live: false, reason: "reverted" }),
      now: c.now,
      sleep: async (ms: number) => {
        waits.push(ms);
        c.advance(ms);
      },
      pollMs: 1000,
      maxPollMs: 2000,
      timeoutMs: 20_000,
    });
    expect(waits[0]).toBe(1000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(2000);
    expect(waits.length).toBeGreaterThan(2);
  });
});
