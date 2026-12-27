import { describe, expect, it } from "vitest";
import {
  countPulls,
  extractPackList,
  extractPullRows,
  normalisePack,
  parsePacksPayload,
  pullTimeMs,
  summariseSiteLimits,
} from "../src/site-limits";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const HOUR = 3600_000;

// The shape scrapcage.com/api/packs actually served, trimmed to the fields that
// matter here.
const PACK = {
  id: 1,
  price: "6470412003285672",
  accepting: true,
  maxSales: 34689,
  sold: 34689,
  curve: { anchorTime: 1797977713, anchorSold: 15106 },
  size: 1,
  batchLimit: 10,
  drop: 19,
  oddsVersion: 3,
  playerCap: 5,
  history: [{ time: 1797977713, price: "1" }],
};

describe("pack parsing", () => {
  it("reads a bare array, a wrapped list, and a single pack object", () => {
    expect(extractPackList([PACK])).toHaveLength(1);
    expect(extractPackList({ packs: [PACK, PACK] })).toHaveLength(2);
    expect(extractPackList(PACK)).toHaveLength(1);
    expect(extractPackList({ nope: 1 })).toEqual([]);
  });

  it("keeps the fields the site publishes", () => {
    const [p] = parsePacksPayload([PACK]);
    expect(p).toMatchObject({ packId: "1", playerCap: 5, sold: 34689, maxSales: 34689, accepting: true });
    expect(p.resetsAt).toBeNull();
  });

  it("leaves an absent playerCap null instead of inventing a cap", () => {
    const { playerCap, ...rest } = PACK as any;
    const [p] = parsePacksPayload([rest]);
    expect(playerCap).toBe(5); // guard: the fixture really had one
    expect(p.playerCap).toBeNull();
  });

  it("normalises a reset timestamp only when the payload carries one", () => {
    expect(normalisePack({ id: 2, resetsAt: 1798070400 }, 0).resetsAt).toBe(
      new Date(1798070400 * 1000).toISOString()
    );
    expect(normalisePack({ id: 2, resetsAt: 1798070400000 }, 0).resetsAt).toBe(
      new Date(1798070400000).toISOString()
    );
  });
});

describe("pull counting", () => {
  it("accepts seconds, milliseconds, ISO strings and nested objects", () => {
    const s = Math.floor((NOW - HOUR) / 1000);
    expect(pullTimeMs(s)).toBe(s * 1000);
    expect(pullTimeMs(NOW - HOUR)).toBe(NOW - HOUR);
    expect(pullTimeMs("2026-12-23T11:00:00Z")).toBe(NOW - HOUR);
    expect(pullTimeMs({ time: s })).toBe(s * 1000);
    expect(pullTimeMs({ nothing: 1 })).toBeNull();
  });

  it("counts a rolling 24h window and reports undated rows separately", () => {
    const rows = [
      { time: Math.floor((NOW - HOUR) / 1000) },
      { time: Math.floor((NOW - 2 * HOUR) / 1000) },
      { time: Math.floor((NOW - 30 * HOUR) / 1000) },
      { noTime: true },
    ];
    expect(countPulls(rows, NOW)).toEqual({ inWindow: 2, total: 4, undated: 1 });
  });

  it("counts pulls, not bot rows: one multi-bot pull is one against the cap", () => {
    const t = Math.floor((NOW - HOUR) / 1000);
    const rows = [
      { pullId: "7", firstBotId: "1", mintedAt: t * 1000 },
      { pullId: "7", firstBotId: "2", mintedAt: t * 1000 },
      { pullId: "7", firstBotId: "3", mintedAt: t * 1000 },
      { pullId: "8", firstBotId: "9", mintedAt: t * 1000 },
    ];
    expect(countPulls(rows, NOW)).toEqual({ inWindow: 2, total: 2, undated: 0 });
  });

  it("reads mintedAt, the field /api/wallet-pulls actually returns", () => {
    expect(pullTimeMs({ mintedAt: 1797525242000 })).toBe(1797525242000);
  });

  it("finds rows in either a bare array or a wrapped payload", () => {
    expect(extractPullRows([{ id: 1 }])).toHaveLength(1);
    expect(extractPullRows({ pulls: [{ id: 1 }, { id: 2 }] })).toHaveLength(2);
  });
});

describe("summariseSiteLimits", () => {
  it("states the cap, the remains, the supply and that no reset is published", () => {
    const packs = parsePacksPayload([PACK]);
    const got = summariseSiteLimits(packs, [{ time: Math.floor((NOW - HOUR) / 1000) }], NOW);
    expect(got.ok).toBe(true);
    expect(got.text).toContain("pack 1 playerCap=5");
    expect(got.text).toContain("4 of 5 left for this wallet (1 pulled)");
    expect(got.text).toContain("supply: 34689/34689 sold (sold out)");
    expect(got.text).toContain("resetsAt: not published");
  });

  it("does not claim a rolling window is a daily reset", () => {
    const packs = parsePacksPayload([PACK]);
    const got = summariseSiteLimits(packs, [{ time: Math.floor((NOW - HOUR) / 1000) }], NOW);
    expect(got.wallet?.window).toMatch(/rolling window, not a daily reset/);
  });

  it("says usage is unknown rather than zero when pulls carry no timestamps", () => {
    const packs = parsePacksPayload([PACK]);
    const got = summariseSiteLimits(packs, [{ id: "abc" }], NOW);
    expect(got.wallet?.last24h).toBeNull();
    expect(got.text).toContain("wallet usage unknown");
  });

  it("reports a reached cap plainly", () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ time: Math.floor((NOW - (i + 1) * HOUR) / 1000) }));
    const got = summariseSiteLimits(parsePacksPayload([PACK]), rows, NOW);
    expect(got.text).toContain("cap reached: 5/5 pulled");
  });

  it("says so when no cap is published, and never renders an unlimited claim", () => {
    const got = summariseSiteLimits(parsePacksPayload([{ id: 9, sold: 1, maxSales: 10 }]), null, NOW);
    expect(got.text).toContain("site: no playerCap published");
    expect(got.text).not.toMatch(/unlimited/i);
  });
});
