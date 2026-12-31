// The chain table is what the wizard menu, the alias map and every RPC lookup
// read. A duplicate entry is not cosmetic: Ink Sepolia was once listed twice
// (identical key, id, name and endpoints), so the menu offered it as choices 6
// and 7 and the numbering depended on which copy a lookup hit. That chain has since
// been removed from the table altogether — the duplicate guards below stay, because
// the next chain added can repeat the mistake.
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

  it("no longer serves Ink Sepolia, by key, by id or through its old alias", () => {
    // Removed on request. Nothing may resolve it: a menu entry, an id lookup or the
    // `ink-testnet` alias left behind would each resurrect a chain we do not serve,
    // and the alias would do it silently.
    expect(CHAINS.filter((c) => c.key === "ink-sepolia")).toEqual([]);
    expect(CHAINS.filter((c) => c.chainId === 763373)).toEqual([]);
    expect(resolveChain("ink-sepolia")).toBeUndefined();
    expect(resolveChain(763373)).toBeUndefined();
    expect(chainKeyFromId(763373)).toBeNull();
    expect(resolveChain("ink-testnet")).toBeUndefined();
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

  it("keeps mainnet Ink, which is not a testnet and was never the removed one", () => {
    // Ink (57073) stays: removing the Sepolia testnet must not take the mainnet with
    // it, and the two were adjacent in the table.
    expect(resolveChain("ink")?.chainId).toBe(57073);
    expect(CHAINS.filter((c) => c.chainId === 57073)).toHaveLength(1);
    expect(resolveChain("ink")?.name).toBe("Ink");
  });
});
