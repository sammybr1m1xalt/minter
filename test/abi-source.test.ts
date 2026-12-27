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
import { extractAbiSets, loadSuppliedAbi, pickAbiSet } from "../src/abi-source";
import { deriveMintCandidates } from "../src/abi-mint";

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
