// The encoder the report uses must be the encoder the sender uses.
//
// Before this, inspection built calldata from the site ABI (synthFromAbi) and
// the send path rebuilt it from the hardcoded MINT_SIGNATURES catalog, so
// buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes) could be inspected,
// simulated and reported live, and still be skipped with "cannot build
// calldata" because it is not in that catalog.
import { describe, expect, it } from "vitest";
import { Interface } from "ethers";
import { encodeAbiCandidate, exceedsPriceCap, planValueFor } from "../src/abi-plan";

const BUY = {
  name: "buy",
  signature: "buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes)",
  selector: "0x49c26d34",
  stateMutability: "payable",
  payable: true,
  inputs: [
    { name: "termsId", type: "uint64" }, { name: "count", type: "uint8" },
    { name: "maxTotal", type: "uint256" }, { name: "oddsVersion", type: "uint32" },
    { name: "permit", type: "uint64" }, { name: "expiry", type: "uint40" },
    { name: "signature", type: "bytes" },
  ],
};
const SIG = "0x" + "ab".repeat(65);
const ARGS = { termsId: "1", maxTotal: "10000000000000000", oddsVersion: "3", permit: "42", expiry: "1798403956" };

describe("encodeAbiCandidate", () => {
  it("encodes a signature the catalog does not contain", () => {
    const got = encodeAbiCandidate(BUY, {
      to: "0x" + "cd".repeat(20), amount: 1n, signature: SIG, explicitArgs: ARGS,
    });
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.data.startsWith("0x49c26d34")).toBe(true);
    const decoded = new Interface([{ ...BUY, type: "function" } as any]).decodeFunctionData("buy", got.data);
    expect(decoded[0]).toBe(1n);
    expect(decoded[4]).toBe(42n);
    expect(decoded[6]).toBe(SIG);
  });

  it("refuses, with a reason, when a value it cannot invent is missing", () => {
    const got = encodeAbiCandidate(BUY, { to: "0x" + "cd".repeat(20), amount: 1n });
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.reason).toMatch(/signature|unclassifiable/);
  });
});

describe("planValueFor", () => {
  it("uses the operator's ceiling when one is supplied", () => {
    const got = planValueFor({
      payable: true, priceWei: 5n, amount: 1n,
      explicitArgs: { maxTotal: "10000000000000000" },
    });
    expect(got).toEqual({ ok: true, value: 10_000_000_000_000_000n });
  });

  it("uses the quoted price when there is no ceiling", () => {
    const got = planValueFor({ payable: true, priceWei: 6_300_000_000_000_000n, amount: 1n });
    expect(got).toEqual({ ok: true, value: 6_300_000_000_000_000n });
  });

  it("refuses a payable call whose price is unknown instead of sending 0", () => {
    const got = planValueFor({ payable: true, priceWei: null, amount: 1n });
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.reason).toMatch(/price unknown/);
  });

  it("sends 0 for a non-payable call whose price is unknown", () => {
    expect(planValueFor({ payable: false, priceWei: null, amount: 1n })).toEqual({ ok: true, value: 0n });
  });
});

describe("exceedsPriceCap", () => {
  it("refuses above the ceiling and allows at it", () => {
    expect(exceedsPriceCap(101n, 100n)).toBe(true);
    expect(exceedsPriceCap(100n, 100n)).toBe(false);
    expect(exceedsPriceCap(10n ** 30n, null)).toBe(false);
  });
});
