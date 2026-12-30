// The chain table is what the wizard menu, the alias map and every RPC lookup
// read. A duplicate entry is not cosmetic: Ink Sepolia was listed twice
// (identical key, id, name and endpoints), so the menu offered it as choices 6
// and 7 and the numbering depended on which copy a lookup hit.
import { describe, expect, it } from "vitest";
import { CHAINS, chainKeyFromId, resolveChain } from "../src/chains";

describe("chain table", () => {
  it("has no duplicate keys", () => {
    const keys = CHAINS.map((c) => c.key);
    const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
    expect(dupes).toEqual([]);
  });

  it("has no duplicate chain ids", () => {
    const ids = CHAINS.map((c) => c.chainId);
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    expect(dupes).toEqual([]);
  });

  it("lists Ink Sepolia exactly once, and resolves it by key and by id", () => {
    expect(CHAINS.filter((c) => c.key === "ink-sepolia")).toHaveLength(1);
    expect(resolveChain("ink-sepolia")?.chainId).toBe(763373);
    expect(chainKeyFromId(763373)).toBe("ink-sepolia");
    expect(resolveChain(763373)?.name).toBe("Ink Sepolia");
  });

  it("lists X Layer once, by key, by id, by alias and by pasted chain word", () => {
    expect(CHAINS.filter((c) => c.key === "xlayer")).toHaveLength(1);
    expect(resolveChain("xlayer")?.chainId).toBe(196);
    expect(resolveChain("x-layer")?.key).toBe("xlayer");   // CHAIN_KEY_ALIASES
    expect(resolveChain("X-Layer")?.key).toBe("xlayer");   // case-insensitive
    expect(chainKeyFromId(196)).toBe("xlayer");
    const x = resolveChain(196)!;
    expect(x.nativeSymbol).toBe("OKB");
    expect(x.explorer).toBe("https://www.oklink.com/xlayer");
    // Every endpoint must be https and must have been reachable when the entry was
    // written; a plain-http or wss endpoint here would be skipped by the provider
    // builder and silently shrink the pool.
    expect(x.rpc.public.length).toBeGreaterThanOrEqual(3);
    for (const url of x.rpc.public) expect(url.startsWith("https://")).toBe(true);
    // OKLink tx links are /<chain>/tx/<hash>, not /tx/<hash>.
    expect(x.explorer).toContain("/xlayer");
  });

  it("keeps mainnet Ink separate from Ink Sepolia", () => {
    expect(resolveChain("ink")?.chainId).toBe(57073);
    expect(CHAINS.filter((c) => c.chainId === 57073)).toHaveLength(1);
  });
});
