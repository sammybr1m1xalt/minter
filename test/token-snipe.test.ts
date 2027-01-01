// ── Waiting for a token, then buying it once ─────────────────────────────────
//
// `--token-buy --wait` fires on the first usable pool; `--token-buy --mcap <usd>`
// fires when the market cap rises to the target. docs/tui-flow.md §17. Three things
// are worth pinning here, and they are the three ways a sniper turns into a loss:
//
//   1. The trigger is a window, not a comparison. At or above the target, and no more
//      than 5% past it, is a fire; further past it is not, because by then the trade
//      the operator described no longer exists. `no-price` is never zero.
//   2. A snipe spends through `executeBuy` — the ordinary buy — and asks for
//      confirmation once, before the wait, not at the moment it fires.
//   3. `--mcap` without an OpenSea key is a refusal, not a guess at a market cap.
import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({ buys: [] as Array<{ auto: boolean }> }));

// The sniper must not grow a second way to spend. Any buy it makes goes through the
// one-shot path, so the only thing to assert is that `executeBuy` was the door.
vi.mock("../src/token-buy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/token-buy")>();
  return {
    ...actual,
    executeBuy: async (_setup: unknown, confirm: () => Promise<boolean>) => {
      hoisted.buys.push({ auto: await confirm() });
      return 0;
    },
  };
});

import { parseTokenBuyArgs } from "../src/token-buy";
import {
  mcapVerdict,
  probeLiquidPool,
  readMarketCap,
  runTokenSnipe,
  SNIPE_TOLERANCE_PCT,
  type SnipeOptions,
} from "../src/token-snipe";
import fs from "node:fs";
import path from "node:path";

const TOKEN = "0xb65d92c3717badcfcdde18739a0a1e0875e46c5f";

/** The smallest thing `runTokenSnipe` accepts, for the paths that refuse early. */
function fakeSetup(over: Record<string, unknown> = {}): any {
  return {
    chain: { key: "base", name: "Base", nativeSymbol: "ETH", chainId: 8453 },
    opts: { token: TOKEN, amountEth: "0.01", slippageBps: 50, dryRun: false },
    amountWei: 10n ** 16n,
    maxPriceWei: null,
    dex: null,
    apiKey: "k",
    osSupported: true,
    signer: {},
    walletAddress: "0x0000000000000000000000000000000000000001",
    urls: ["http://rpc.invalid"],
    provider: { destroy() {} },
    ...over,
  };
}

/** One stub covers OpenSea's token stats and its liquidity-pool list. */
function stubOpenSea(handlers: {
  pools?: () => any;
  stats?: () => any;
}): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    const body = u.includes("/liquidity-pools")
      ? (handlers.pools ? handlers.pools() : { pools: [] })
      : handlers.stats
        ? handlers.stats()
        : { usd_price: "0.001", stats: {} };
    return { ok: true, json: async () => body } as any;
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  hoisted.buys.length = 0;
});

describe("the market cap trigger is a window, not a promise", () => {
  it("does not fire below the target, and says how far below", () => {
    const v = mcapVerdict(200_000, 250_000);
    expect(v.fire).toBe(false);
    expect(v.state).toBe("below");
    expect(v.note).toContain("20.0% below $250,000");
  });

  it("fires at the target", () => {
    const v = mcapVerdict(250_000, 250_000);
    expect(v.fire).toBe(true);
    expect(v.state).toBe("in-window");
  });

  it(`fires up to ${SNIPE_TOLERANCE_PCT}% past the target, and at exactly that edge`, () => {
    expect(mcapVerdict(260_000, 250_000).fire).toBe(true);
    expect(SNIPE_TOLERANCE_PCT).toBe(5);
    // 250,000 × 1.05 = 262,500 — the last price that still counts as lag.
    expect(mcapVerdict(262_500, 250_000).fire).toBe(true);
    expect(mcapVerdict(262_501, 250_000).fire).toBe(false);
  });

  it("refuses a number that ran past the window, and keeps the state so the loop can watch", () => {
    const v = mcapVerdict(400_000, 250_000);
    expect(v.fire).toBe(false);
    expect(v.state).toBe("above");
    expect(v.note).toContain("past the target $250,000");
    expect(v.note).toContain("5% tolerance");
  });

  it("never reads an unknown market cap as zero", () => {
    for (const missing of [null, Number.NaN, 0, -5]) {
      const v = mcapVerdict(missing as any, 250_000);
      expect(v.fire).toBe(false);
      expect(v.state).toBe("no-price");
    }
  });
});

describe("the market cap number says where it came from", () => {
  it("prefers OpenSea's circulating market cap", async () => {
    stubOpenSea({ stats: () => ({ usd_price: "0.01", stats: { market_cap_usd: 250_000, fdv_usd: 900_000 } }) });
    const read = await readMarketCap("base", TOKEN, "k");
    expect(read.usd).toBe(250_000);
    expect(read.kind).toBe("market-cap");
    expect(read.priceUsd).toBe(0.01);
    expect(read.note).toBe("market cap $250,000");
  });

  it("falls back to FDV and labels it, rather than passing one quantity off as the other", async () => {
    stubOpenSea({ stats: () => ({ usd_price: "0.01", stats: { fdv_usd: 900_000 } }) });
    const read = await readMarketCap("base", TOKEN, "k");
    expect(read.kind).toBe("fdv");
    expect(read.usd).toBe(900_000);
    expect(read.note).toContain("using FDV $900,000");
  });

  it("reports no number when OpenSea reports none", async () => {
    stubOpenSea({ stats: () => ({ usd_price: "0.01", stats: {} }) });
    const read = await readMarketCap("base", TOKEN, "k");
    expect(read.usd).toBeNull();
    expect(read.kind).toBe("none");
    expect(read.priceUsd).toBe(0.01); // a price is still a fact, even without a cap
  });

  it("treats an unreachable feed as unknown, not as a number", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("ETIMEDOUT");
    });
    const read = await readMarketCap("base", TOKEN, "k");
    expect(read.usd).toBeNull();
    expect(read.kind).toBe("none");
  });
});

describe("the liquidity probe", () => {
  it("calls a listed OpenSea pool with reserves liquid", async () => {
    stubOpenSea({
      pools: () => ({ pools: [{ total_reserve_usd: "41234.5" }, { total_reserve_usd: "0" }] }),
    });
    const probe = await probeLiquidPool(fakeSetup());
    expect(probe.liquid).toBe(true);
    expect(probe.pools).toBe(2);
    expect(probe.source).toBe("opensea");
    expect(probe.detail).toBe("2 pools listed, 1 with reserves");
  });

  it("does not call a pool with no reserves liquid", async () => {
    stubOpenSea({ pools: () => ({ pools: [{ total_reserve_usd: "0" }] }) });
    const probe = await probeLiquidPool(fakeSetup());
    expect(probe.liquid).toBe(false);
    expect(probe.detail).toBe("1 pool listed, 0 with reserves");
  });

  it("says so when it has nothing to see with", async () => {
    const probe = await probeLiquidPool(fakeSetup({ apiKey: null, dex: null }));
    expect(probe.liquid).toBe(false);
    expect(probe.source).toBe("none");
    expect(probe.detail).toContain("cannot see pools");
  });
});

describe("a snipe cannot run without a condition or without a way to read it", () => {
  it("refuses --mcap with no OpenSea key", async () => {
    const code = await runTokenSnipe(fakeSetup({ apiKey: null }), { wait: false, mcapUsd: 250_000 }, {
      askBefore: async () => true,
    });
    expect(code).toBe(2);
  });

  it("refuses to enter the loop with no condition at all", async () => {
    const code = await runTokenSnipe(fakeSetup(), { wait: false, mcapUsd: null }, {
      askBefore: async () => true,
    });
    expect(code).toBe(2);
  });

  it("asks for the deliberate act before the wait, and sends nothing if it is refused", async () => {
    stubOpenSea({ pools: () => ({ pools: [{ total_reserve_usd: "5000" }] }) });
    const asked = vi.fn(async () => false);
    const code = await runTokenSnipe(fakeSetup(), { wait: true, mcapUsd: null }, { askBefore: asked });
    expect(asked).toHaveBeenCalledTimes(1);
    expect(code).toBe(0);
    expect(hoisted.buys).toHaveLength(0);
  });
});

describe("firing is the one-shot buy, reached by waiting", () => {
  it("--wait fires on the first usable pool and does not stop to ask again", async () => {
    stubOpenSea({ pools: () => ({ pools: [{ total_reserve_usd: "5000" }] }) });
    const opts: SnipeOptions = { wait: true, mcapUsd: null };
    const code = await runTokenSnipe(fakeSetup(), opts, { askBefore: async () => true });
    expect(code).toBe(0);
    expect(hoisted.buys).toEqual([{ auto: true }]);
  });

  it("--mcap waits out a market cap below the target, then fires on the tick it reaches it", async () => {
    let reads = 0;
    stubOpenSea({
      pools: () => ({ pools: [{ total_reserve_usd: "5000" }] }),
      stats: () => {
        reads++;
        const mcap = reads < 2 ? 100_000 : 251_000;
        return { usd_price: "0.01", stats: { market_cap_usd: mcap } };
      },
    });
    const opts: SnipeOptions = { wait: false, mcapUsd: 250_000 };
    const code = await runTokenSnipe(fakeSetup(), opts, { askBefore: async () => true });
    expect(code).toBe(0);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(hoisted.buys).toEqual([{ auto: true }]);
  }, 15_000);

  it("does not fire while the market cap sits past the tolerance", async () => {
    // Every read is 40% past the target: the loop must keep watching, not buy. The
    // guard is that `executeBuy` is never reached within the window we wait for.
    stubOpenSea({
      pools: () => ({ pools: [{ total_reserve_usd: "5000" }] }),
      stats: () => ({ usd_price: "0.01", stats: { market_cap_usd: 350_000 } }),
    });
    const opts: SnipeOptions = { wait: false, mcapUsd: 250_000 };
    const run = runTokenSnipe(fakeSetup(), opts, { askBefore: async () => true });
    const settled = await Promise.race([run, new Promise((r) => setTimeout(() => r("watching"), 2_200))]);
    expect(settled).toBe("watching");
    expect(hoisted.buys).toHaveLength(0);
  }, 15_000);
});

describe("the flags", () => {
  it("reads --wait and --mcap off the command line", () => {
    const opts = parseTokenBuyArgs([TOKEN, "--chain", "base", "--amount", "0.01", "--wait"]);
    expect(opts.wait).toBe(true);
    expect(opts.mcapUsd).toBeNull();
    const mcap = parseTokenBuyArgs([TOKEN, "--chain", "base", "--amount", "0.01", "--mcap", "$250,000"]);
    expect(mcap.wait).toBe(false);
    expect(mcap.mcapUsd).toBe(250_000);
  });

  it("refuses a market cap that is not a positive number", () => {
    for (const bad of ["0", "-5", "abc", ""]) {
      expect(() =>
        parseTokenBuyArgs([TOKEN, "--chain", "base", "--amount", "0.01", "--mcap", bad])
      ).toThrow(/--mcap/);
    }
  });

  it("still has one name for the size, and it is --amount", () => {
    expect(() =>
      parseTokenBuyArgs([TOKEN, "--chain", "base", "--amount", "0.01", "--size", "0.01"])
    ).toThrow(/Unknown --token-buy option: --size/);
  });

  it("defaults to a one-shot buy", () => {
    const opts = parseTokenBuyArgs([TOKEN, "--chain", "base", "--amount", "0.01"]);
    expect(opts.wait).toBe(false);
    expect(opts.mcapUsd).toBeNull();
  });
});

describe("the sniper owns no send path of its own", () => {
  const snipe = fs.readFileSync(path.join(__dirname, "..", "src", "token-snipe.ts"), "utf8");

  it("has no signing, broadcasting or gas code in it", () => {
    for (const forbidden of ["signTransaction", "blastToAll", "sendTransaction", "autoGasBounded", "simulateTx"]) {
      expect(snipe).not.toContain(forbidden);
    }
  });

  it("fires by calling executeBuy", () => {
    expect(snipe).toContain("return executeBuy(setup, async () => true)");
  });

  it("is wired from the existing --token-buy command, not a new subcommand", () => {
    const buy = fs.readFileSync(path.join(__dirname, "..", "src", "token-buy.ts"), "utf8");
    expect(buy).toContain('import("./token-snipe")');
    expect(buy).toContain("opts.wait || opts.mcapUsd != null");
    const index = fs.readFileSync(path.join(__dirname, "..", "src", "index.ts"), "utf8");
    expect(index).toContain("--wait snipes the first usable pool");
    expect(index).toContain("--mcap <usd>");
  });
});
