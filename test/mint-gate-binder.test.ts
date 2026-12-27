// Network-free tests for the two modules that landed in 16fb321 without coverage.
import { describe, expect, it } from "vitest";
import { id } from "ethers";
import { bindAbiArgs, permitBinder, type BindContext } from "../src/abi-binder";
import { findPermitGate, gateFromProof, parsePermitGate } from "../src/mint-gate";

const BUY_INPUTS = [
  { name: "termsId", type: "uint64" },
  { name: "count", type: "uint8" },
  { name: "maxTotal", type: "uint256" },
  { name: "oddsVersion", type: "uint32" },
  { name: "permit", type: "uint64" },
  { name: "expiry", type: "uint40" },
  { name: "signature", type: "bytes" },
];

const ctx = (over: Partial<BindContext> = {}): BindContext => ({
  to: "0x2291D812Ed5C2bc1120add9174d0BBE42Ae8E833",
  amount: 1n,
  gate: {
    kind: "permit",
    permit: 777n,
    expiry: Math.floor(Date.now() / 1000) + 600,
    signature: "0x" + "cd".repeat(65),
  },
  ...over,
});

describe("bindAbiArgs", () => {
  const siteBinders = () => ({
    ...permitBinder(),
    termsId: () => 1n,
    count: () => 2n,
    maxTotal: () => 8_074_880_513_910_410n,
    oddsVersion: () => 3n,
  });

  it("binds a seven-parameter pull call end to end", () => {
    const r = bindAbiArgs(BUY_INPUTS, siteBinders(), ctx());
    expect(r.ok).toBe(true);
    expect(r.args).toHaveLength(7);
    expect(r.args?.[0]).toBe(1n);
    expect(r.args?.[4]).toBe(777n); // permit comes from the gate
    expect(r.args?.[6]).toBe("0x" + "cd".repeat(65));
  });

  it("refuses an unbound parameter instead of zero-filling it", () => {
    const binders = siteBinders() as Record<string, unknown>;
    delete binders.oddsVersion;
    const r = bindAbiArgs(BUY_INPUTS, binders as any, ctx());
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/unbound ABI parameter "oddsVersion"/);
  });

  it("refuses when a binder's JS type does not match the declared ABI type", () => {
    const r = bindAbiArgs(BUY_INPUTS, { ...siteBinders(), count: () => "2" }, ctx());
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/expected ABI uint8/);
  });

  it("refuses when the gate is not a permit (no credential to bind)", () => {
    const r = bindAbiArgs(BUY_INPUTS, siteBinders(), ctx({ gate: { kind: "none" } }));
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/permit/);
  });

  it("refuses a uint64 overflow rather than truncating", () => {
    const over = 2n ** 64n;
    const r = bindAbiArgs(BUY_INPUTS, { ...siteBinders(), permit: () => over }, ctx());
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/expected ABI uint64/);
  });
});

describe("parsePermitGate", () => {
  const now = 1_800_000_000;
  const good = { permit: 42, expiry: now + 300, signature: "0x" + "ab".repeat(65) };

  it("parses a complete, unexpired permit", () => {
    const r = parsePermitGate(good, { nowSec: now, cookie: "sc_session=abc" });
    expect(r.gate.kind).toBe("permit");
    if (r.gate.kind !== "permit") return;
    expect(r.gate.permit).toBe(42n);
    expect(r.gate.expiry).toBe(now + 300);
    expect(r.gate.cookie).toBe("sc_session=abc");
  });

  it("refuses an expired permit", () => {
    const r = parsePermitGate({ ...good, expiry: now - 1 }, { nowSec: now });
    expect(r.gate.kind).toBe("none");
    expect(r.error).toMatch(/expired/);
  });

  it("refuses a missing signature", () => {
    const r = parsePermitGate({ permit: 1, expiry: now + 10 }, { nowSec: now });
    expect(r.gate.kind).toBe("none");
    expect(r.error).toMatch(/signature/);
  });

  it("refuses a permit above uint64", () => {
    const r = parsePermitGate({ ...good, permit: 2n ** 64n }, { nowSec: now });
    expect(r.gate.kind).toBe("none");
    expect(r.error).toMatch(/uint64/);
  });

  it("finds a permit nested in an API wrapper", () => {
    const r = findPermitGate({ data: { gate: good } }, { nowSec: now });
    expect(r.gate.kind).toBe("permit");
  });
});

describe("gateFromProof", () => {
  it("keeps a real merkle proof", () => {
    const proof = ["0x" + "11".repeat(32)];
    expect(gateFromProof(proof).kind).toBe("merkle");
  });

  it("never invents a permit from a lone signature", () => {
    const g = gateFromProof(undefined, "0x" + "22".repeat(65));
    expect(g.kind).toBe("none");
  });
});

describe("selector sanity", () => {
  it("buy(...) hashes to the deployed selector", () => {
    expect(id("buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes)").slice(0, 10)).toBe("0x49c26d34");
  });
});
