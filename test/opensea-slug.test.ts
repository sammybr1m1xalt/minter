// ── One slug table, consulted by everyone who builds an OpenSea path ────────
//
// Our chain keys are ours. OpenSea's are not: it calls BNB Chain `bsc`, and a path built
// with `bnb` is not a degraded read, it is a 400 that reads like a fact about the chain:
//
//   GET /api/v2/chain/bnb/token/0x0e09…ce82  →  400 {"errors":["Unrecognized chain: bnb. …"]}
//   GET /api/v2/chain/bsc/token/0x0e09…ce82  →  200 {"chain":"bsc","symbol":"Cake",…}
//
// The cost was not cosmetic. `swapSupported("bnb")` answered false for a chain OpenSea
// supports, so BNB never used the OpenSea swap route; and every market-cap, liquidity and
// profit read on that chain came back empty, which the gates correctly read as "unknown"
// — a blind spot that looked like a quiet market.
//
// This file pins the table and, more importantly, pins that the five places which build an
// OpenSea path go through it. Checked structurally because the failure mode is a string
// literal typed somewhere new, which no unit test of the helper would catch.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { CHAINS, openseaChainSlug } from "../src/chains";

const ROOT = path.join(__dirname, "..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("openseaChainSlug", () => {
  it("translates the key OpenSea does not use", () => {
    expect(openseaChainSlug("bnb")).toBe("bsc");
  });

  it("passes through every key that is already a slug", () => {
    for (const key of ["ethereum", "base", "robinhood", "arc", "ink", "soneium", "xlayer", "longyu"]) {
      expect(openseaChainSlug(key)).toBe(key);
    }
  });

  it("is tolerant of the shapes a key arrives in", () => {
    expect(openseaChainSlug(" BNB ")).toBe("bsc");
    expect(openseaChainSlug("Bnb")).toBe("bsc");
  });

  it("answers for every chain the CLI can be asked to run on", () => {
    // A new chain with an OpenSea slug of its own belongs in the table; a chain that is
    // not on OpenSea (xlayer, longyu) answers with itself and its reads simply fail.
    for (const chain of CHAINS) expect(openseaChainSlug(chain.key)).toBe(chain.key === "bnb" ? "bsc" : chain.key);
  });
});

describe("every OpenSea path is built from the slug", () => {
  // The five modules that interpolate a chain into an OpenSea URL. A sixth added later
  // fails here until it is listed *and* converted, which is the point.
  const FILES = [
    "src/token-buy.ts",
    "src/token-profit.ts",
    "src/token-hot.ts",
    "src/token-snipe.ts",
    "src/sell-after-mint.ts",
  ];

  for (const rel of FILES) {
    it(`${path.basename(rel)} asks OpenSea by slug`, () => {
      const text = src(rel);
      expect(text, `${rel} does not consult the slug table`).toContain("openseaChainSlug(");
      // Every line that builds an OpenSea chain path must feed it the slug, not the raw
      // key. Line-based because the expressions nest (`encodeURIComponent(openseaChainSlug(x))`)
      // and a regex that stops at the first brace reads the wrong thing.
      const lines = text.split("\n").filter((line) => line.includes("/api/v2/chain/"));
      for (const line of lines) {
        expect(line, `${rel} builds an OpenSea path from a raw chain key: ${line.trim()}`).toContain(
          "openseaChainSlug"
        );
      }
    });
  }

  it("names the chain by slug in the swap quote as well", () => {
    // The quote is a query, not a path: `from_chain=bnb` failed the same way the token
    // path did, and the pipeline happily moved BNB onto OpenSea before this was caught.
    const buy = src("src/token-buy.ts");
    const q = buy.slice(buy.indexOf("new URLSearchParams({"));
    for (const param of ["from_chain", "to_chain"]) {
      const line = q.split("\n").find((l) => l.includes(param));
      expect(line, `${param} is missing from the quote`).toBeTruthy();
      expect(line, `${param} is sent as a raw chain key`).toContain("slug");
    }
  });

  it("keeps the swap-support lookup on the same table", () => {
    // The cache is filled with OpenSea's own slugs; a raw-key lookup misses every time
    // and answers "this chain has no swaps" instead of "I cannot find it".
    const buy = src("src/token-buy.ts");
    expect(buy).toMatch(/chainSupportCache\.get\(openseaChainSlug\(chainKey\)\)/);
  });
});
