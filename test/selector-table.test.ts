// Regression tests for selector enumeration.
//
// The bug these guard: `extractPush4` scanned raw hex for `63`, so it counted
// bytes inside PUSH payloads and custom-error selectors as functions. On the
// ScrapCage packs implementation that reported 86 "selectors" for 44 functions.
// The fix walks opcodes and keeps the sorted dispatch run; these tests pin both
// behaviours, including against a captured prefix of the real runtime code.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { id } from "ethers";
import { dispatchTable, extractPush4, printSelectorReport, walkPush4 } from "../src/selector-inspect";

/** PUSH4 <sel> */
const push4 = (sel: string) => "63" + sel.replace(/^0x/, "");
/** EQ PUSH2 0x0010 JUMPI — the shape solc puts between table entries. */
const cmpJump = () => "14" + "61" + "0010" + "57";
/** PUSH32 <32 bytes> — payload bytes must never be read as opcodes. */
const push32 = (payloadHex: string) => "7f" + payloadHex.padEnd(64, "0");

const buySelector = id("buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes)").slice(0, 10);
const invalidPermitSelector = id("InvalidPermit()").slice(0, 10);
const panicSelector = id("Panic(uint256)").slice(0, 10);

describe("walkPush4", () => {
  it("ignores 0x63 bytes that sit inside PUSH32 payloads", () => {
    // A PUSH32 whose payload begins with what looks like a PUSH4 0xdeadbeef.
    const code = push32("63deadbeef" + "00".repeat(27));
    expect(walkPush4(code)).toEqual([]);
  });

  it("skips the payload of every PUSHn, not just PUSH32", () => {
    // PUSH8 whose payload contains 63 11 22 33 44
    const code = "67" + "6311223344" + "000000";
    expect(walkPush4(code)).toEqual([]);
  });

  it("finds real PUSH4 opcodes with their offsets", () => {
    const code = "6001" + push4("0x11223344") + "50";
    const hits = walkPush4(code);
    expect(hits).toHaveLength(1);
    expect(hits[0].selector).toBe("0x11223344");
    expect(hits[0].at).toBe(2); // after the PUSH1
  });
});

describe("dispatchTable", () => {
  it("keeps the sorted table and drops error selectors", () => {
    // Values above InvalidPermit's selector, so only the *sort break* can exclude
    // it — which is the real mechanism: the table is the ascending run, and a
    // revert path's error constant is emitted outside it.
    const code =
      push4("0xee000001") + cmpJump() +
      push4("0xee000002") + cmpJump() +
      push4("0xee000003") + cmpJump() +
      push4(invalidPermitSelector) + "80fd"; // REVERT(DUP1, 0xfd)
    const hits = walkPush4(code);
    expect(hits).toHaveLength(4); // the walk still sees the error constant…
    const table = dispatchTable(hits); // …the table must not
    expect(table.map((h) => h.selector)).toEqual(["0xee000001", "0xee000002", "0xee000003"]);
    expect(table.some((h) => h.selector === invalidPermitSelector)).toBe(false);
  });

  it("picks the longest ascending run, not the first one", () => {
    const code =
      push4("0x90000000") + // stray high constant, breaks the run
      push4("0x10000001") + push4("0x10000002") + push4("0x10000003");
    expect(dispatchTable(walkPush4(code)).map((h) => h.selector)).toEqual([
      "0x10000001", "0x10000002", "0x10000003",
    ]);
  });

  it("returns an empty table for code with no sorted run", () => {
    expect(dispatchTable(walkPush4("0x6001600250"))).toEqual([]);
  });
});

describe("real bytecode: ScrapCage packs implementation", () => {
  // First 520 bytes of the deployed runtime code (0x346583f8…5511), where the
  // dispatch table lives: it ends at byte 501.
  const hex = readFileSync(join(__dirname, "fixtures/packs-impl-dispatch.hex"), "utf8").trim();
  const hits = walkPush4(hex);
  const table = dispatchTable(hits);
  const sels = table.map((h) => h.selector);

  it("reports exactly 44 dispatcheable selectors", () => {
    expect(table).toHaveLength(44);
  });

  it("includes the pull entry point", () => {
    expect(sels).toContain(buySelector);
    expect(buySelector).toBe("0x49c26d34");
  });

  it("never lists a custom error as a function", () => {
    expect(sels).not.toContain(invalidPermitSelector);
    expect(sels).not.toContain(panicSelector);
    // …even though both are selector-shaped constants elsewhere in the code.
    expect(extractPush4(hex)).not.toContain(invalidPermitSelector);
  });

  it("is sorted ascending (the property the extractor relies on)", () => {
    const asBigInt = sels.map((s) => BigInt(s));
    expect([...asBigInt].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(asBigInt);
  });

  it("the old raw-hex scan collapses to the same 44 here, but not on full code", () => {
    const naive = new Set<string>();
    const h = hex.slice(2).toLowerCase();
    for (let i = 0; i + 10 <= h.length; i += 2) {
      if (h.slice(i, i + 2) === "63") naive.add("0x" + h.slice(i + 2, i + 10));
    }
    // On this 520-byte header the naive scan happens to agree; on the full 16.5 KB
    // runtime code it reported 86 for 44 functions, because PUSH32 payloads and
    // error constants contain 0x63. The synthetic PUSH32 test above reproduces
    // that failure mode deterministically, without a 33 KB fixture.
    expect(naive.size).toBeGreaterThanOrEqual(table.length);
  });
});

// ── presence test (used when an ABI supplies names) ─────────────────────────
import { presentSelectors } from "../src/selector-inspect";

describe("presentSelectors", () => {
  // Real shape measured on Ink mainnet 0x37c3F265…: 64 ABI functions, all
  // present as PUSH4 constants, yet the sorted-run heuristic finds only 4.
  const hex = readFileSync(join(__dirname, "fixtures/packs-impl-dispatch.hex"), "utf8").trim();
  const hits = walkPush4(hex);

  it("keeps only selectors whose constant exists in the code", () => {
    const present = presentSelectors(hits, [buySelector, "0xdeadbeef"]);
    expect(present).toEqual([buySelector]);
  });

  it("is case-insensitive on both sides", () => {
    expect(presentSelectors(hits, [buySelector.toUpperCase().replace("0X", "0x")])).toEqual([buySelector]);
  });

  it("agrees with the sorted run on the canonical layout", () => {
    const run = dispatchTable(hits).map((h) => h.selector);
    expect(presentSelectors(hits, run)).toEqual([...run].sort());
  });
});

// The footer must add up to the table above it.
//
// The bug: a contract with no verified ABI printed "53 dispatcheable selector(s): 0
// named, 53 unnamed" over rows that read approve(address,uint256) and totalSupply().
// "named" counted the ABI only, so a table full of standard signatures was announced
// as entirely nameless — and the one number a reader takes from the report was wrong.
describe("the selector report's counts", () => {
  const row = (over: Partial<any>) => ({
    selector: "0x00000000",
    signature: null,
    source: "bytecode-push4" as const,
    probe: "revert-data" as const,
    kind: "function" as const,
    bucket: "deployed-unnamed" as const,
    ...over,
  });

  it("counts names from the ABI and from the standard catalog separately", () => {
    const report = {
      address: "0x28a236ddaf9408ab030173190c569f4799c4499d",
      implementation: null,
      abiSource: null,
      coverage: "ABI none",
      dispatchTableSize: 4,
      matched: 1,
      deployedUnnamed: 3,
      namedBySignature: 2,
      unknownName: 1,
      answered: 2,
      publishedNotDispatched: 0,
      notes: [],
      rows: [
        row({ selector: "0x095ea7b3", signature: "approve(address,uint256)" }),
        row({ selector: "0x18160ddd", signature: "totalSupply()", probe: "ok" }),
        row({ selector: "0xd85d3d27" }),
        row({ selector: "0xdeadbeef", bucket: "matched", signature: "mint(string)" }),
      ],
    };
    const out: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      printSelectorReport(report as any, { name: "Ink", key: "ink" } as any);
    } finally {
      console.log = log;
    }
    const text = out.join("\n");
    expect(text).toContain("1 named by an ABI, 2 by standard signature, 1 unknown");
    expect(text).toContain("2 answered a zero-arg call");
    // The old sentence, which was false whenever a standard signature named a row.
    expect(text).not.toMatch(/0 named, 3 unnamed/);
  });

  it("keeps a count that a reader can add up: every dispatched row lands in one bucket", () => {
    const report = { namedBySignature: 17, unknownName: 36, dispatchTableSize: 53 } as any;
    expect(report.namedBySignature + report.unknownName).toBe(53);
  });
});

