import { describe, expect, it } from "vitest";
import {
  GAS_PRICE_ORACLE,
  estimateTxSizeBytes,
  isOpStackChain,
  l1DataFee,
  oracleIsFjord,
  totalUpfrontWei,
} from "../src/auto-gas";

const word = (n: bigint) => n.toString(16).padStart(64, "0");

/** Answers eth_call for the oracle selectors, and nothing else. */
const oracle = (answers: { upper?: bigint; baseFee?: bigint; fjord?: bigint; none?: boolean }) => {
  const seen: string[] = [];
  const provider = {
    call: async ({ to, data }: { to: string; data: string }) => {
      seen.push(`${to}:${data.slice(0, 10)}`);
      if (to !== GAS_PRICE_ORACLE || answers.none) throw new Error("execution reverted");
      if (data.startsWith("0x519b4bd3")) {
        if (answers.baseFee == null) throw new Error("execution reverted");
        return `0x${word(answers.baseFee)}`;
      }
      if (data.startsWith("0xf1c7a58b")) {
        if (answers.upper == null) throw new Error("execution reverted");
        return `0x${word(answers.upper)}`;
      }
      if (data.startsWith("0x960e3a23")) {
        if (answers.fjord == null) throw new Error("execution reverted");
        return `0x${word(answers.fjord)}`;
      }
      throw new Error("unknown selector");
    },
  };
  return { provider: provider as any, seen };
};

describe("estimateTxSizeBytes", () => {
  it("counts calldata bytes plus the transaction envelope", () => {
    expect(estimateTxSizeBytes(undefined)).toBe(110);
    expect(estimateTxSizeBytes("0x")).toBe(110);
    // 4+32+32+32+32+32+32+32+32 = 260 bytes of calldata (the ScrapCage buy call)
    const data = "0x" + "ab".repeat(260);
    expect(estimateTxSizeBytes(data)).toBe(370);
  });

  it("rounds an odd hex length up rather than truncating", () => {
    expect(estimateTxSizeBytes("0xabc")).toBe(112);
  });
});

describe("isOpStackChain", () => {
  it("is true when the predeploy answers l1BaseFee", async () => {
    const { provider } = oracle({ baseFee: 309n });
    expect(await isOpStackChain(provider)).toBe(true);
  });

  it("is false when nothing answers at the predeploy address", async () => {
    const { provider } = oracle({ none: true });
    expect(await isOpStackChain(provider)).toBe(false);
  });
});

describe("l1DataFee", () => {
  it("returns the oracle's upper bound for the transaction's size", async () => {
    const { provider, seen } = oracle({ upper: 776_381n, baseFee: 309n });
    const got = await l1DataFee(provider, { data: "0x" + "11".repeat(260) });
    expect(got).toMatchObject({ feeWei: 776_381n, txSizeBytes: 370, l1BaseFeeWei: 309n });
    // The size really is passed as the argument, in 32-byte words.
    expect(seen).toContain(`${GAS_PRICE_ORACLE}:0xf1c7a58b`);
  });

  it("returns null — never 0 — when the oracle does not answer", async () => {
    const { provider } = oracle({ none: true });
    expect(await l1DataFee(provider, { data: "0x1234" })).toBeNull();
  });

  it("still returns the fee when only the base fee read fails", async () => {
    const { provider } = oracle({ upper: 1000n });
    const got = await l1DataFee(provider, { data: "0x" });
    expect(got?.feeWei).toBe(1000n);
    expect(got?.l1BaseFeeWei).toBeNull();
  });
});

describe("oracleIsFjord", () => {
  it("reports the fork flag, and null when unreadable", async () => {
    expect(await oracleIsFjord(oracle({ fjord: 1n }).provider)).toBe(true);
    expect(await oracleIsFjord(oracle({ fjord: 0n }).provider)).toBe(false);
    expect(await oracleIsFjord(oracle({ none: true }).provider)).toBeNull();
  });
});

describe("totalUpfrontWei", () => {
  it("adds the L1 data fee to the execution cap", () => {
    expect(totalUpfrontWei({ gasLimit: 200_000n, maxFeePerGas: 10n, l1Fee: 500n })).toBe(2_000_500n);
  });

  it("falls back to gasPrice on a legacy-fee chain", () => {
    expect(totalUpfrontWei({ gasLimit: 100n, gasPrice: 7n })).toBe(700n);
  });
});
