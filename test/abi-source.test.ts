// Tests for the supplied-ABI loader and for the discovery path it unblocks.
//
// Context: the packs contract on Ink Sepolia is unverified, so the explorer has
// no ABI. With no ABI the tool listed its 44 selectors as `unknown` and offered a
// phantom `buy(uint256)` from the hardcoded catalog while the real
// `buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes)` stayed invisible.
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Interface, id } from "ethers";
import { extractAbiSets, loadSuppliedAbi, pickAbiSet, siteApiBases } from "../src/abi-source";
import { deriveMintCandidates, readPriceFromAbi } from "../src/abi-mint";
import { routeHints, scoreManifestKey } from "../src/target-resolver";

const BUY = {
  type: "function",
  name: "buy",
  stateMutability: "payable",
  inputs: [
    { name: "termsId", type: "uint64" },
    { name: "count", type: "uint8" },
    { name: "maxTotal", type: "uint256" },
    { name: "oddsVersion", type: "uint32" },
    { name: "permit", type: "uint64" },
    { name: "expiry", type: "uint40" },
    { name: "signature", type: "bytes" },
  ],
  outputs: [{ name: "firstPull", type: "uint256" }],
};
const INVALID_PERMIT = { type: "error", name: "InvalidPermit", inputs: [] };
const TERMS_COUNT = {
  type: "function", name: "termsCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }],
};

const tmpFile = (name: string, body: string) => {
  const dir = mkdtempSync(join(tmpdir(), "abi-source-"));
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
};

describe("extractAbiSets", () => {
  it("accepts a raw fragment array", () => {
    const sets = extractAbiSets([BUY, TERMS_COUNT]);
    expect(sets).toHaveLength(1);
    expect(sets[0].abi).toHaveLength(2);
  });

  it("accepts an etherscan-shaped {abi} wrapper", () => {
    expect(extractAbiSets({ abi: [BUY] })[0].abi).toHaveLength(1);
  });

  it("accepts a multi-contract payload with a market section", () => {
    const sets = extractAbiSets({
      contracts: [{ name: "PackFactory", abi: [BUY] }, { name: "Workshop", abi: [TERMS_COUNT] }],
      market: { address: "0xc43Df51baF6a008318155E82B49edef6DA33138e", abi: [TERMS_COUNT] },
    });
    expect(sets.map((s) => s.name)).toEqual(["PackFactory", "Workshop", "market"]);
  });

  it("ignores junk payloads", () => {
    expect(extractAbiSets(null)).toEqual([]);
    expect(extractAbiSets("nope")).toEqual([]);
    expect(extractAbiSets({ contracts: [{ name: "X" }] })).toEqual([]);
  });
});

describe("pickAbiSet", () => {
  const sets = [
    { name: "PackFactory", abi: [BUY] },
    { name: "Workshop", abi: [TERMS_COUNT] },
  ];

  it("refuses to guess between several contracts", () => {
    const r = pickAbiSet(sets);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/--abi-contract/);
  });

  it("picks by name, case-insensitively", () => {
    const r = pickAbiSet(sets, "packfactory");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.entry.name).toBe("PackFactory");
  });

  it("lists the available names when the requested one is missing", () => {
    const r = pickAbiSet(sets, "Ledger");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/PackFactory, Workshop/);
  });

  it("takes the only contract without needing a name", () => {
    const r = pickAbiSet([{ name: "Only", abi: [BUY] }]);
    expect(r.ok).toBe(true);
  });
});

describe("loadSuppliedAbi", () => {
  it("loads a file and labels the provenance", async () => {
    const path = tmpFile("abi.json", JSON.stringify({ contracts: [{ name: "PackFactory", abi: [BUY, INVALID_PERMIT] }] }));
    const got = await loadSuppliedAbi({ file: path });
    expect(got.label).toMatch(/supplied:PackFactory \(file\)/);
    expect(got.abi).toHaveLength(2);
  });

  it("selects the named contract out of a multi-contract file", async () => {
    const path = tmpFile("abi.json", JSON.stringify({
      contracts: [{ name: "PackFactory", abi: [BUY] }, { name: "Workshop", abi: [TERMS_COUNT] }],
    }));
    await expect(loadSuppliedAbi({ file: path })).rejects.toThrow(/--abi-contract/);
    const got = await loadSuppliedAbi({ file: path, contract: "Workshop" });
    expect(got.abi[0].name).toBe("termsCount");
  });

  it("rejects a non-JSON file with the flag in the message", async () => {
    const path = tmpFile("abi.json", "not json");
    await expect(loadSuppliedAbi({ file: path })).rejects.toThrow(/not JSON/);
  });

  it("rejects a payload with no function fragments", async () => {
    const path = tmpFile("abi.json", JSON.stringify([INVALID_PERMIT]));
    await expect(loadSuppliedAbi({ file: path })).rejects.toThrow(/no function fragments/);
  });
});

describe("what the supplied ABI unblocks", () => {
  it("derives the seven-arg buy as a mint candidate (the catalog only knew buy(uint256))", () => {
    const candidates = deriveMintCandidates([BUY, TERMS_COUNT] as any);
    const buy = candidates.find((c) => c.name === "buy");
    expect(buy).toBeDefined();
    expect(buy!.selector).toBe(id("buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes)").slice(0, 10));
    expect(buy!.selector).toBe("0x49c26d34");
    expect(buy!.inputs).toHaveLength(7);
    // The catalog's guess is a DIFFERENT function that this contract never installed.
    expect(id("buy(uint256)").slice(0, 10)).not.toBe(buy!.selector);
  });

  it("names every fragment of the payload deterministically", () => {
    const iface = new Interface([BUY, INVALID_PERMIT, TERMS_COUNT] as any);
    const fns = iface.fragments.filter((f) => f.type === "function").map((f: any) => f.selector);
    expect(fns).toContain("0x49c26d34");
  });
});

// ── site-manifest discovery ────────────────────────────────────────────────

import { matchContractName, resolveSiteAbi } from "../src/abi-source";

describe("matchContractName", () => {
  const sets = [
    { name: "DogTags", abi: [TERMS_COUNT] },
    { name: "Workshop", abi: [TERMS_COUNT] },
    { name: "PackFactory", abi: [BUY] },
    { name: "Ledger", abi: [TERMS_COUNT] },
  ];

  it("matches manifest address keys to contract names", () => {
    expect(matchContractName(sets, "packs")).toBe("PackFactory");
    expect(matchContractName(sets, "tags")).toBe("DogTags");
    expect(matchContractName(sets, "workshop")).toBe("Workshop");
    expect(matchContractName(sets, "ledger")).toBe("Ledger");
  });

  it("does not invent a match", () => {
    expect(matchContractName(sets, "vault")).toBeNull();
  });
});

describe("resolveSiteAbi", () => {
  const PACKS = "0x2291D812Ed5C2bc1120add9174d0BBE42Ae8E833";
  const realFetch = globalThis.fetch;

  const stub = (routes: Record<string, any>) => {
    globalThis.fetch = (async (url: string) => {
      const path = new URL(url).pathname + (new URL(url).search || "");
      const body = routes[path] ?? routes[new URL(url).pathname];
      if (body === undefined) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => body };
    }) as any;
  };

  const manifest = {
    addresses: { tags: "0x079ac6798eE7e600BfbF29692C77E19B841c3fCF", packs: PACKS },
    interfaces: "_digest123",
  };
  const bundle = { contracts: [{ name: "PackFactory", abi: [BUY] }, { name: "DogTags", abi: [TERMS_COUNT] }] };

  it("picks the ABI the manifest's address key names", async () => {
    stub({ "/api/protocol": manifest, "/api/protocol/interfaces": bundle });
    const got = await resolveSiteAbi("https://scrapcage.com", PACKS);
    expect(got.label).toBe("site:https://scrapcage.com#PackFactory");
    expect(got.abi[0].name).toBe("buy");
  });

  it("refuses an address the manifest does not list, and says what it does list", async () => {
    stub({ "/api/protocol": manifest, "/api/protocol/interfaces": bundle });
    await expect(resolveSiteAbi("https://scrapcage.com", "0x" + "11".repeat(20)))
      .rejects.toThrow(/does not list .*it lists: tags=/);
  });

  it("refuses when the bundle has no ABI for that key", async () => {
    stub({ "/api/protocol": manifest, "/api/protocol/interfaces": { contracts: [{ name: "Other", abi: [BUY] }] } });
    await expect(resolveSiteAbi("https://scrapcage.com", PACKS)).rejects.toThrow(/no ABI in the bundle matches/);
  });

  it("refuses a manifest without an interfaces digest", async () => {
    stub({ "/api/protocol": { addresses: { packs: PACKS } } });
    await expect(resolveSiteAbi("https://scrapcage.com", PACKS)).rejects.toThrow(/no interfaces digest/);
  });

  it("surfaces a 404 from the site instead of returning an empty ABI", async () => {
    stub({});
    await expect(resolveSiteAbi("https://scrapcage.com", PACKS)).rejects.toThrow(/HTTP 404/);
  });

  // restore after each
  it("restores fetch", () => {
    globalThis.fetch = realFetch;
    expect(globalThis.fetch).toBe(realFetch);
  });
});

describe("siteApiBases", () => {
  // ScrapCage and PressINK both publish a hash route as the mint URL. Appending
  // /api/protocol to "https://site/#/pulls" asks the SPA for a path it does not
  // serve and returns HTML, which is how site ABI discovery died with
  // "Unexpected token '<'".
  it("drops a hash route before appending the manifest path", () => {
    expect(siteApiBases("https://scrapcage.com/#/pulls")).toEqual([
      "https://scrapcage.com",
    ]);
    expect(siteApiBases("https://pressink.xyz/#mint")).toEqual([
      "https://pressink.xyz",
    ]);
  });

  it("keeps a real path and still offers the origin as a fallback", () => {
    expect(siteApiBases("https://example.com/mint/")).toEqual([
      "https://example.com/mint",
      "https://example.com",
    ]);
  });

  it("tolerates a URL with no scheme and a bare trailing slash", () => {
    expect(siteApiBases("scrapcage.com/")).toEqual(["scrapcage.com"]);
    expect(siteApiBases("  https://scrapcage.com// ")).toEqual(["https://scrapcage.com"]);
  });
});

describe("readPriceFromAbi getter choice", () => {
  // ScrapCage's packs ABI exposes MAX_MINT, PACK_GRANTER_ROLE, PAYMENT_GAS and
  // priceOf(uint64). The old name filter accepted anything matching /mint/ and
  // read MAX_MINT() = 50 as the price, printing 0.00000000000000005 ETH.
  const ABI = [
    { type: "function", name: "MAX_MINT", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
    { type: "function", name: "PAYMENT_GAS", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
    { type: "function", name: "pullCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
    { type: "function", name: "priceOf", stateMutability: "view", inputs: [{ name: "termsId", type: "uint64" }], outputs: [{ type: "uint256" }] },
    { type: "function", name: "launchPrice", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  ];
  const providerReturning = (values: Record<string, bigint>) => {
    const iface = new Interface(ABI as any);
    return {
      call: async ({ data }: { data: string }) => {
        const parsed = iface.parseTransaction({ data });
        return iface.encodeFunctionResult(parsed.name, [values[parsed.name] ?? 0n]);
      },
    } as any;
  };

  it("never reads a limit/counter constant as a price", async () => {
    const provider = providerReturning({ MAX_MINT: 50n, PAYMENT_GAS: 21_000n, pullCount: 34_689n, priceOf: 6_470_412_003_285_672n, launchPrice: 630_000_000_000_000n });
    const got = await readPriceFromAbi("0x" + "22".repeat(20), provider, ABI, 1n);
    expect(got?.getter).toBe("priceOf(1)");
    expect(got?.price).toBe(6_470_412_003_285_672n);
  });

  it("still finds a launchPrice-style getter when that is all there is", async () => {
    const provider = providerReturning({ launchPrice: 630_000_000_000_000n, MAX_MINT: 50n });
    const got = await readPriceFromAbi("0x" + "22".repeat(20), provider, [ABI[0], ABI[4]], 1n);
    expect(got?.getter).toBe("launchPrice");
  });
});

describe("site manifest ranking", () => {
  it("reads route words out of a hash route", () => {
    expect(routeHints("https://scrapcage.com/#/pulls")).toEqual(["pulls"]);
    expect(routeHints("https://cage.xyz/market/packs?x=1")).toEqual(["market", "packs"]);
  });

  it("prefers the packs contract for the pulls route, not the workshop", () => {
    const hints = routeHints("https://scrapcage.com/#/pulls");
    const packs = scoreManifestKey("packs", hints);
    const workshop = scoreManifestKey("workshop", hints);
    const ledger = scoreManifestKey("ledger", hints);
    expect(packs).toBeGreaterThan(workshop);
    expect(packs).toBeGreaterThan(ledger);
  });

  it("still prefers the workshop for the workshop route", () => {
    const hints = routeHints("https://scrapcage.com/#/workshop");
    expect(scoreManifestKey("workshop", hints)).toBeGreaterThan(scoreManifestKey("packs", hints));
  });

  it("falls back to mint-capable roles when the route names nothing", () => {
    const hints = routeHints("https://scrapcage.com/");
    expect(hints).toEqual([]);
    expect(scoreManifestKey("packs", hints)).toBe(40);
    expect(scoreManifestKey("ledger", hints)).toBe(0);
  });
});

describe("readPriceFromAbi quote preference", () => {
  // ScrapCage: buy(termsId, count, …) charges quoteOf(terms, count) — the total
  // for the batch, which matched the charged amount in every sampled sale —
  // while priceOf(terms) is only the price of the next single pull.
  const ABI = [
    { type: "function", name: "priceOf", stateMutability: "view", inputs: [{ name: "termsId", type: "uint64" }], outputs: [{ type: "uint256" }] },
    { type: "function", name: "quoteOf", stateMutability: "view", inputs: [{ name: "termsId", type: "uint64" }, { name: "count", type: "uint8" }], outputs: [{ type: "uint256" }] },
    { type: "function", name: "oddsOf", stateMutability: "view", inputs: [{ name: "termsId", type: "uint64" }], outputs: [{ type: "uint64[]" }] },
  ];
  const provider = () => {
    const iface = new Interface(ABI as any);
    return {
      call: async ({ data }: { data: string }) => {
        const parsed = iface.parseTransaction({ data });
        if (parsed.name === "quoteOf") return iface.encodeFunctionResult("quoteOf", [6_341_000_000_000_000n]);
        if (parsed.name === "priceOf") return iface.encodeFunctionResult("priceOf", [6_334_000_000_000_000n]);
        throw new Error("not a price getter");
      },
    } as any;
  };

  it("prefers the (id, quantity) quote and labels the arguments it used", async () => {
    const got = await readPriceFromAbi("0x" + "22".repeat(20), provider(), ABI, 1n);
    expect(got?.getter).toBe("quoteOf(1,1)");
    expect(got?.price).toBe(6_341_000_000_000_000n);
  });

  it("ignores a two-input getter that is not a price", async () => {
    const got = await readPriceFromAbi(
      "0x" + "22".repeat(20), provider(),
      [ABI[0], ABI[2]], 1n
    );
    expect(got?.getter).toBe("priceOf(1)");
  });
});
