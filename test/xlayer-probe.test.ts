// ── X Layer is readable on-chain, because OpenSea is not an option there ─────
//
// X Layer is one of the chains OpenSea does not list, so the on-chain path is the ONLY
// path — and it was closed: the registry had no deployment for chain 196, so the buy gate
// answered "no swap backend", `discoverPools` never asked a factory anything, and the sniper
// could not see a pool that plainly exists.
//
// The reason it stayed closed is a trap worth a test: Uniswap V3 IS on X Layer, but at
// addresses that are not the canonical ones. The canonical 0x1F98…factory, 0x68b34658…
// SwapRouter02, 0x61fFE014…QuoterV2 and 0xC36442b4…NPM all have zero bytecode on chain 196
// (checked by eth_getCode). Probing those and concluding "no DEX" is how a chain with $1.2M
// in one pool gets called unreadable.
//
// What was verified live on https://xlayerrpc.okx.com (chainId 196) before any of this was
// written down:
//   factory     0x4b2ab38dbf28d31d467aa8993f6c2585981d6804
//               feeAmountTickSpacing: 100→1, 500→10, 3000→60, 10000→200
//               getPool(WOKB, USDC, 500) = 0x9f73888f…e148, liquidity 435586736252159061
//               (that pool reports factory() = the same address, and two more pools report
//               it too: WOKB/USDC 500, WOKB/USD₮0 500, WOKB/USDG 500)
//   NPM         0x315e413A11AB0df498eF83873012430ca36638Ae  factory() ✓  WETH9() = WOKB ✓
//   SwapRouter02 0x4f0c28f5926afda16bf2506d5d9e57ea190f9bca factory() ✓  WETH9() = WOKB ✓
//   QuoterV2    0xd1b797d92d87b688193a2b976efc8d577d204343 factory() ✓  WETH9() = WOKB ✓
//   WOKB        0xe538905cf8410324e03a5a23c1c177a474d59b2b symbol ✓ decimals 18 ✓
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { dexesForChain } from "../src/lp-dexes";
import { onchainQuoteBackend, quoteSources, v3Wiring } from "../src/dex-quote";

const ROOT = path.join(__dirname, "..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const XLAYER_FACTORY = "0x4b2ab38dbf28d31d467aa8993f6c2585981d6804";
const XLAYER_ROUTER = "0x4f0c28f5926afda16bf2506d5d9e57ea190f9bca";
const XLAYER_QUOTER = "0xd1b797d92d87b688193a2b976efc8d577d204343";
const WOKB = "0xe538905cf8410324e03a5a23c1c177a474d59b2b";
const CANONICAL = {
  factory: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
  router: "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45",
  quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
  npm: "0xc36442b4a4522e871399cd717abdd847ab11fe88",
};

describe("the X Layer deployment in the registry", () => {
  const [dex] = dexesForChain("xlayer");

  it("is there at all — a chain with no entry is a chain the probe cannot read", () => {
    expect(dexesForChain("xlayer")).toHaveLength(1);
    expect(dex.chain).toBe("xlayer");
    expect(dex.dex).toBe("uniswap-v3");
    expect(dex.version).toBe("v3");
  });

  it("uses the addresses that exist, not the canonical ones", () => {
    expect(dex.factory).toBe(XLAYER_FACTORY);
    expect(dex.router?.toLowerCase()).toBe(XLAYER_ROUTER);
    expect(dex.quoter?.toLowerCase()).toBe(XLAYER_QUOTER);
    for (const canonical of Object.values(CANONICAL)) {
      expect(dex.factory.toLowerCase()).not.toBe(canonical);
      expect((dex.router ?? "").toLowerCase()).not.toBe(canonical);
      expect((dex.quoter ?? "").toLowerCase()).not.toBe(canonical);
      expect((dex.spender ?? "").toLowerCase()).not.toBe(canonical);
    }
  });

  it("carries the fee tiers the factory actually enabled, so discovery asks real questions", () => {
    // Read live off feeAmountTickSpacing; a tier the factory does not enable would make
    // getPool revert and hide the pools that do exist.
    expect(dex.feeTiers).toEqual({ 100: 1, 500: 10, 3000: 60, 10000: 200 });
  });

  it("quotes in WOKB, the chain's wrapped native", () => {
    expect(dex.wrappedNative.toLowerCase()).toBe(WOKB);
  });
});

describe("the probe has somewhere to go on X Layer", () => {
  it("passes the buy gate that used to refuse the chain outright", () => {
    const backend = onchainQuoteBackend("xlayer");
    expect(backend).not.toBe(null);
    expect(backend?.dex).toBe("uniswap-v3");
  });

  it("quotes on-chain when OpenSea has nothing to say, which is always here", () => {
    // OpenSea does not list X Layer, so osSupported is false and apiKey may be null:
    // the pools must be the source that remains.
    expect(quoteSources(false, null, onchainQuoteBackend("xlayer"))).toEqual(["onchain"]);
    expect(quoteSources(false, "key", onchainQuoteBackend("xlayer"))).toEqual(["onchain"]);
  });

  it("still refuses a chain with no deployment, so the widening did not become a guess", () => {
    expect(onchainQuoteBackend("longyu")).toBe(null);
  });
});

describe("a V3 pool is quoted through the router its own chain has", () => {
  it("sends X Layer pools to Uniswap's X Layer router and quoter", () => {
    const wiring = v3Wiring("xlayer", XLAYER_FACTORY);
    expect(wiring.router).toBe(XLAYER_ROUTER);
    expect(wiring.quoter).toBe(XLAYER_QUOTER);
    expect(wiring.label).toBe("uniswap-v3");
  });

  it("matches the factory case-insensitively, because discovery never normalises it", () => {
    expect(v3Wiring("xlayer", XLAYER_FACTORY.toUpperCase().replace("0X", "0x")).router)
      .toBe(XLAYER_ROUTER);
  });

  it("keeps the PancakeSwap defaults on the chains that use them", () => {
    const wiring = v3Wiring("bnb", "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865");
    expect(wiring.router).toBe("0x13f4ea83d0bd40e75c8222255bc855a974568dd4");
    expect(wiring.quoter).toBe("0xb048bbc1ee6b733fffcfb9e9cef7375518e25997");
    expect(wiring.label).toBe("pancakeswap-v3");
  });

  it("falls back rather than inventing wiring for a factory it does not know", () => {
    const wiring = v3Wiring("xlayer", "0x000000000000000000000000000000000000dEaD");
    expect(wiring.label).toBe("pancakeswap-v3");
  });

  it("is what the quote path actually calls, and the label names the router called", () => {
    const quote = src("src/dex-quote.ts");
    expect(quote).toContain("v3Wiring(chain.key, discovered.factory)");
    expect(quote).not.toContain("const router = V3_SMART_ROUTER;");
    expect(quote).not.toContain("const quoter = V3_QUOTER_V2;");
    expect(quote).toContain("`${wiring.label}:${(fee / 10000).toFixed(2)}%`");
  });
});

describe("discovery reads the registry, so the entry is the probe", () => {
  it("asks every registered factory on the chain, not a hardcoded chain list", () => {
    const discover = src("src/pool-discover.ts");
    expect(discover).toContain("for (const dex of dexesForChain(chainKey))");
    expect(discover).toContain("V3_FACTORY.encodeFunctionData(\"getPool\", [w, lower, fee])");
    expect(discover).toContain("dex.feeTiers");
  });

  it("does not bury X Layer in a canonical-factory-only allowlist", () => {
    // pool-discover's step 3 and token-hot both probe the CANONICAL Uni V3 factory, which is
    // empty on chain 196 — that is a bonus path, and X Layer must be covered by step 2.
    const discover = src("src/pool-discover.ts");
    expect(discover).toContain('["ethereum", "base", "bnb", "robinhood"].includes(chainKey)');
    expect(dexesForChain("xlayer").every((d) => d.version === "v3")).toBe(true);
  });
});
