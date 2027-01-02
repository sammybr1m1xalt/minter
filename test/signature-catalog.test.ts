// ── Naming an unnamed mint selector without inventing one ────────────────────
//
// The live case that produced this file: nullsector's NULL contract on Ink
// reports 42 selector constants and 0 ABI names, and the busiest row in its mint
// window was `0x08dc9f42`. The report said `unknown`, so the only way to learn it
// was `mint(uint256,uint256,bytes)` was to sample calldata by hand.
//
// The catalog fixes that, and these tests pin the three things that make it safe:
// a keccak match is exact, the list may not contain a selector twice (which
// would make a label depend on iteration order), and a catalogue name never
// outranks an ABI name.

import { describe, expect, it } from "vitest";
import { id } from "ethers";
import {
  CATALOG_SIZE,
  catalogFamily,
  catalogName,
  MINT_SIGNATURE_CATALOG,
} from "../src/signature-catalog";
import { labelUnnamedSelector } from "../src/selector-inspect";

describe("the catalog contains the case that motivated it", () => {
  it("names the NULL voucher mint: 0x08dc9f42", () => {
    // Verified against the deployed contract: every call in the mint window was
    // 228 bytes of `mint(price=0, expiry, bytes[65])`.
    expect(id("mint(uint256,uint256,bytes)").slice(0, 10)).toBe("0x08dc9f42");
    expect(catalogName("0x08dc9f42")).toBe("mint(uint256,uint256,bytes)");
  });

  it("keeps the plain shapes, so a quantity-only mint is named too", () => {
    expect(catalogName(id("mint(uint256)").slice(0, 10))).toBe("mint(uint256)");
    expect(catalogName(id("mint()").slice(0, 10))).toBe("mint()");
    expect(catalogName(id("publicMint(uint256)").slice(0, 10))).toBe("publicMint(uint256)");
  });

  it("names the allowlist shapes, which differ only by the proof argument", () => {
    expect(catalogName(id("mint(uint256,bytes32[])").slice(0, 10))).toBe("mint(uint256,bytes32[])");
    expect(catalogName(id("whitelistMint(uint256,bytes32[])").slice(0, 10))).toBe(
      "whitelistMint(uint256,bytes32[])"
    );
  });
});

describe("what the catalog refuses to do", () => {
  it("returns null for a selector it does not know, instead of guessing by arity", () => {
    expect(catalogName("0xdeadbeef")).toBeNull();
    expect(catalogName("0x08dc9f43")).toBeNull();
    expect(catalogName("")).toBeNull();
  });

  it("is case-insensitive on the selector, because bytecode extraction is not", () => {
    expect(catalogName("0x08DC9F42")).toBe("mint(uint256,uint256,bytes)");
    expect(catalogName(" 0x08dc9f42 ")).toBe("mint(uint256,uint256,bytes)");
  });

  it("survives a non-string, because callers are not always typed", () => {
    expect(catalogName(undefined as any)).toBeNull();
    expect(catalogName(1234 as any)).toBeNull();
  });

  it("has no selector twice — a duplicate would make a label order-dependent", () => {
    const selectors = MINT_SIGNATURE_CATALOG.map((sig) => id(sig).slice(0, 10).toLowerCase());
    expect(new Set(selectors).size).toBe(selectors.length);
    expect(CATALOG_SIZE).toBe(new Set(selectors).size);
  });

  it("has no repeated signature string", () => {
    expect(new Set(MINT_SIGNATURE_CATALOG).size).toBe(MINT_SIGNATURE_CATALOG.length);
  });

  it("holds only well-formed signatures — no free text, no selector hex", () => {
    for (const sig of MINT_SIGNATURE_CATALOG) {
      expect(sig, sig).toMatch(/^[a-zA-Z_][a-zA-Z0-9_]*\([a-zA-Z0-9_,\[\]]*\)$/);
      expect(sig.startsWith("0x"), sig).toBe(false);
    }
  });

  it("assigns every entry to a family, so a report can group them", () => {
    for (const sig of MINT_SIGNATURE_CATALOG) {
      expect(catalogFamily(sig), sig).toBeTruthy();
    }
    expect(catalogFamily("not-a-signature")).toBeNull();
  });
});

describe("how a catalogue name is labelled", () => {
  it("never claims to be a verified ABI", () => {
    const named = labelUnnamedSelector("0x08dc9f42");
    expect(named.signature).toBe("mint(uint256,uint256,bytes)");
    expect(named.labelNote).toMatch(/catalog/i);
    expect(named.labelNote).toMatch(/hash match/i);
    expect(named.labelNote).not.toMatch(/verified ABI$/);
  });

  it("lets the standard interface list win over the mint catalog", () => {
    // transfer(address,uint256) is in the standard list; the label must be the
    // standard one, not a catalog one, so the counts stay separable.
    const named = labelUnnamedSelector(id("transfer(address,uint256)").slice(0, 10));
    expect(named.signature).toBe("transfer(address,uint256)");
    expect(named.labelNote).toMatch(/standard interface signature/);
    expect(named.labelNote).not.toMatch(/mint-signature catalog/);
  });

  it("returns an empty note when nothing knows the selector", () => {
    const named = labelUnnamedSelector("0xdeadbeef");
    expect(named.signature).toBeNull();
    expect(named.labelNote).toBe("");
  });
});
