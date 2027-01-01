// ── Which source quotes the buy, and what may be quoted at all ───────────────
//
// The buy path had two props holding it in a box narrower than the label on the door:
//
//   1. The on-chain path was only reached when OpenSea was UNSUPPORTED, never when it was
//      supported but had no route for the token. On Base, a token minted an hour ago with
//      a live Uniswap V3 pool was refused because OpenSea shrugged — even though the
//      verified-pool quote sitting next to it would have worked.
//   2. The gate asked for a V2 *router*. Robinhood's verified PancakeSwap V3 therefore
//      counted as "no swap backend", its pools were never discovered, and the sniper
//      could not see them either.
//
// `quoteSources` is the order, as data, so both halves are testable without a chain, and
// `onchainQuoteBackend` is the question the gate meant to ask.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { onchainQuoteBackend, quoteSources } from "../src/dex-quote";

const ROOT = path.join(__dirname, "..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("the quote sources, in order", () => {
  const backend = onchainQuoteBackend("base");

  it("tries OpenSea first where the chain supports it, then the pools", () => {
    expect(quoteSources(true, "key", backend)).toEqual(["opensea", "onchain"]);
  });

  it("goes straight to the pools where OpenSea is unsupported or keyless", () => {
    expect(quoteSources(false, "key", backend)).toEqual(["onchain"]);
    expect(quoteSources(true, null, backend)).toEqual(["onchain"]);
  });

  it("still lets OpenSea quote where nothing is registered on-chain", () => {
    expect(quoteSources(true, "key", null)).toEqual(["opensea"]);
  });

  it("has nothing to try, and so refuses, where neither exists", () => {
    // longyu: OpenSea does not list it and no deployment is verified, so the refusal is
    // honest rather than a guess at a pool. (xlayer used to be here too — it now has a
    // live-verified Uniswap V3 deployment, so it is tested as a backend instead. See
    // test/xlayer-probe.test.ts.)
    expect(quoteSources(false, null, null)).toEqual([]);
    expect(onchainQuoteBackend("longyu")).toBe(null);
    expect(onchainQuoteBackend("arc")).toBe(null);
  });
});

describe("an on-chain backend is any verified deployment, not only a V2 router", () => {
  it("admits a chain whose only verified deployment is V3", () => {
    const rh = onchainQuoteBackend("robinhood");
    expect(rh?.dex).toBe("pancakeswap-v3");
    expect(rh?.version).toBe("v3");
    // V3 quoting re-verifies SwapRouter02's factory()/WETH9() on every call, so admitting
    // the chain here cannot smuggle a guessed router: it refuses there, with evidence.
    expect(src("src/dex-quote.ts")).toMatch(/V3 router verification failed/);
  });

  it("keeps the chains that already quoted through V2", () => {
    expect(onchainQuoteBackend("ethereum")?.dex).toBe("uniswap-v3");
    expect(onchainQuoteBackend("base")?.dex).toBe("pancakeswap-v3");
    expect(onchainQuoteBackend("bnb")?.dex).toBe("pancakeswap-v3");
  });

  it("is what the buy gate and the sniper's probe both ask", () => {
    const buy = src("src/token-buy.ts");
    expect(buy).toContain("onchainQuoteBackend(chain.key)");
    expect(buy).toContain("quoteSources(osSupported, apiKey, dex).length");
    // The sniper inherits the buy's backend rather than inventing a second test.
    const snipe = src("src/token-snipe.ts");
    expect(snipe).toContain("const { chain, opts, dex, apiKey, urls } = setup");
    expect(snipe).toContain("if (dex?.wrappedNative)");
  });
});

describe("OpenSea is a first try, not a single point of failure", () => {
  const buy = src("src/token-buy.ts");
  const body = buy.slice(buy.indexOf("export async function executeBuy"));

  it("falls through to the pools when a supported chain has no route", () => {
    // The order inside the loop: both sources come from quoteSources, and a failure on
    // OpenSea says so and continues rather than returning.
    expect(body).toMatch(/for \(const source of sources\)/);
    expect(body, "an OpenSea failure returned instead of trying the pools").toMatch(
      /OpenSea could not quote this token[\s\S]{0,400}continue;/
    );
  });

  it("reports every source it tried when nothing quotes", () => {
    expect(body).toMatch(/no verified pool produced a safe quote \(\$\{tried\.join\(" \| "\)\}\)/);
    expect(body).toContain('tried.push(`OpenSea: ${why}`)');
  });
});

describe("the labels describe what the code does", () => {
  it("no longer promises a single DEX and a single pool version", () => {
    const actions = src("src/gui/actions.ts");
    const help = src("src/index.ts");
    for (const text of [actions, help]) {
      expect(text).not.toContain("verified PancakeSwap V2 pair");
      expect(text).not.toContain("verified PancakeSwap V2 on BNB");
    }
    expect(actions).toContain("V3 pool via SwapRouter02/QuoterV2");
    expect(help).toContain("verified on-chain V2/V3 pool");
  });
});
