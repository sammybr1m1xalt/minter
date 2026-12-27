// ── Per-transaction gas estimation ───────────────────────────────────────────
//
// The TS port never estimated gas: it used a static 250_000 everywhere. That
// fails in both directions and both failures are silent:
//
//   • A mint whose real cost exceeds 250k reverts on-chain with out-of-gas,
//     AFTER the tx was already broadcast — the user pays for a reverted tx.
//   • A mint whose real cost is far below 250k locks maxFeePerGas × 250k as the
//     fee cap. Unused gas is refunded, but the cap is what the wallet must be
//     able to cover: a base-fee spike between signing and inclusion can make
//     the tx unaffordable, and it never mines.
//
// Estimates per transaction and adds a 20% buffer.

import { JsonRpcProvider } from "ethers";
import { isIndeterminateRpcError } from "./simulate";
import { swallow } from "./swallow";

// ── OP-stack L1 data fee ────────────────────────────────────────────────────
//
// On an OP-stack chain (Base, Ink, Optimism, Unichain, …) the fee a transaction
// actually needs is NOT gasLimit × gasPrice: the rollup also charges an L1 data
// fee, computed by the GasPriceOracle predeploy from the size of the calldata it
// posts to L1. The tool planned, printed and balance-checked only the L2
// execution cost, so a mint on any of those chains under-reported its cost by
// the L1 component, and a wallet whose balance sat between the two numbers
// failed at broadcast with insufficient funds AFTER the mint window opened.
//
// The oracle's `getL1Fee(bytes)` wants the signed-tx RLP, which does not exist
// before signing. `getL1FeeUpperBound(uint256)` takes the transaction's size in
// bytes and returns a CEILING for that size — the safe direction: an L1 fee that
// is over-estimated is refundable, one that is under-estimated is a failed mint.

/** GasPriceOracle predeploy — the same address on every OP-stack chain. */
export const GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000F";
const SEL_GET_L1_FEE_UPPER_BOUND = "0xf1c7a58b"; // getL1FeeUpperBound(uint256)
const SEL_L1_BASE_FEE = "0x519b4bd3"; // l1BaseFee()
const SEL_IS_FJORD = "0x960e3a23"; // isFjord()

export interface L1FeeEstimate {
  /** L1 data fee ceiling in wei. */
  feeWei: bigint;
  /** Transaction size the ceiling was computed for, in bytes. */
  txSizeBytes: number;
  /** The oracle's current L1 base fee, for the report — null when unreadable. */
  l1BaseFeeWei: bigint | null;
  /** Which oracle reading produced the number. */
  source: "getL1FeeUpperBound" | "unavailable";
}

/**
 * Size of a signed legacy/EIP-1559 transaction in bytes, from its calldata.
 *
 * 4 bytes for the selector-bearing start of the request plus ~110 bytes of
 * envelope (nonce, gas, fees, to, value, chain id, v/r/s) is the standard
 * approximation; the oracle only needs it to price blob/L1 calldata, and the
 * upper bound tolerates a small error in either direction.
 */
export function estimateTxSizeBytes(data?: string): number {
  const hex = (data ?? "0x").replace(/^0x/, "");
  const callDataBytes = hex.length % 2 === 0 ? hex.length / 2 : Math.ceil(hex.length / 2);
  return 110 + callDataBytes;
}

async function ethCall(provider: JsonRpcProvider, to: string, data: string): Promise<string | null> {
  try {
    return await provider.call({ to, data });
  } catch (e) {
    swallow(e, "auto-gas.ts:ethCall");
    return null;
  }
}

/** True when the chain has an OP-stack GasPriceOracle at the predeploy address. */
export async function isOpStackChain(provider: JsonRpcProvider): Promise<boolean> {
  const raw = await ethCall(provider, GAS_PRICE_ORACLE, SEL_L1_BASE_FEE);
  return typeof raw === "string" && raw !== "0x" && raw.length >= 66;
}

/**
 * The L1 data fee for a transaction, or null when this chain does not charge
 * one (or will not say). Never returns 0n as a stand-in for unknown: 0 is a real
 * answer on a non-OP chain and must not be confused with "could not read".
 */
export async function l1DataFee(
  provider: JsonRpcProvider,
  tx: { data?: string; to?: string }
): Promise<L1FeeEstimate | null> {
  const size = BigInt(estimateTxSizeBytes(tx.data));
  const [upperRaw, baseRaw] = await Promise.all([
    ethCall(provider, GAS_PRICE_ORACLE, SEL_GET_L1_FEE_UPPER_BOUND + size.toString(16).padStart(64, "0")),
    ethCall(provider, GAS_PRICE_ORACLE, SEL_L1_BASE_FEE),
  ]);
  if (typeof upperRaw !== "string" || upperRaw === "0x") return null;
  let feeWei: bigint;
  try {
    feeWei = BigInt(upperRaw);
  } catch (e) {
    swallow(e, "auto-gas.ts:l1DataFee:decode");
    return null;
  }
  let l1BaseFeeWei: bigint | null = null;
  if (typeof baseRaw === "string" && baseRaw !== "0x") {
    try {
      l1BaseFeeWei = BigInt(baseRaw);
    } catch (e) {
      swallow(e, "auto-gas.ts:l1DataFee:baseFee");
    }
  }
  return { feeWei, txSizeBytes: Number(size), l1BaseFeeWei, source: "getL1FeeUpperBound" };
}

/** Whether the oracle reports Fjord (informational only — affects the formula). */
export async function oracleIsFjord(provider: JsonRpcProvider): Promise<boolean | null> {
  const raw = await ethCall(provider, GAS_PRICE_ORACLE, SEL_IS_FJORD);
  if (typeof raw !== "string" || raw === "0x") return null;
  try {
    return BigInt(raw) === 1n;
  } catch (e) {
    return swallow(e, "auto-gas.ts:oracleIsFjord");
  }
}

// Fallback gas limit for signed / allowlist stages when neither OpenSea nor a
// live estimate supplies one.
//
// Higher than the 250k public-mint floor because these transactions carry a
// mintParams struct and, for merkle stages, a proof whose length varies with the
// tree. 250k is comfortable for publicMint and a genuine under-estimate for
// proof-bearing stages — which then revert on out-of-gas at T-0 with no way to
// recover. Shared by fcfs-mint.ts and wizard-helpers.ts so the floor cannot drift
// between the plan builder and the wizard's configured ceiling.
export const SIGNED_GAS_FLOOR = 400_000;

export interface AutoGasRequest {
  to: string;
  from?: string;
  data?: string;
  value?: bigint;
}

export interface AutoGasResult {
  gasLimit: bigint;
  /** Present only on chains without EIP-1559 (no maxFeePerGas). */
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  /**
   * L1 data fee ceiling on an OP-stack chain, in wei. Absent (not 0) on chains
   * that do not charge one, and on chains where the oracle could not be read.
   */
  l1Fee?: bigint;
  /** Why `l1Fee` is absent, when the chain IS OP-stack but the read failed. */
  l1FeeUnknownReason?: string;
  /** Human-readable provenance for the report. */
  l1FeeNote?: string;
}

/** What the transaction costs up front: execution cap + L1 data fee. */
export function totalUpfrontWei(gas: Pick<AutoGasResult, "gasLimit" | "gasPrice" | "maxFeePerGas" | "l1Fee">): bigint {
  const price = gas.maxFeePerGas ?? gas.gasPrice ?? 0n;
  return gas.gasLimit * price + (gas.l1Fee ?? 0n);
}

/**
 * Estimate gas for a transaction and derive a competitive fee.
 *
 * The 20% buffer matters: a mint that sits exactly
 * at the block gas limit, or one whose cost depends on storage slots that are
 * warm in eth_call but cold on-chain, reverts without it.
 *
 * Throws when the estimate fails — an estimate failure is almost always a
 * revert, and the caller should treat it as "do not send".
 */
export async function autoGas(
  provider: JsonRpcProvider,
  txRequest: AutoGasRequest
): Promise<AutoGasResult> {
  // Fee data and the gas estimate are independent reads, so they run together.
  // They used to be sequential — two round trips inside the T-0 critical path,
  // which is exactly what a snipe cannot afford.
  const [feeData, rawGasLimit, l1] = await Promise.all([
    provider.getFeeData(),
    provider.estimateGas(txRequest).catch((e: any) => {
      // A network or timeout failure says nothing about the transaction — it is
      // "could not tell", not "revert". Wrapping it as "likely revert" made the
      // caller treat a dead RPC as do-not-send evidence and drop every wallet.
      if (isIndeterminateRpcError(e)) throw e;
      // Wrapped here so the rejection Promise.all reports is the estimate
      // failure, not whatever getFeeData happened to reject with.
      throw new Error(
        `gas estimate failed (likely revert): ${e?.shortMessage ?? e?.message ?? "unknown"}`
      );
    }),
    // The L1 data fee is read in parallel and never fails the estimate: on an
    // OP-stack chain it is part of the real cost, and on any other chain the
    // oracle simply does not answer (null, not 0).
    l1DataFee(provider, txRequest).catch((e: any) => swallow(e, "auto-gas.ts:autoGas:l1")),
  ]);
  const gasLimit = rawGasLimit * 120n / 100n;
  const l1Fields: Pick<AutoGasResult, "l1Fee" | "l1FeeNote"> = l1
    ? {
        l1Fee: l1.feeWei,
        l1FeeNote:
          `L1 data fee ceiling for a ${l1.txSizeBytes}-byte tx ` +
          `(GasPriceOracle.getL1FeeUpperBound${l1.l1BaseFeeWei != null ? `, l1BaseFee ${l1.l1BaseFeeWei} wei` : ""})`,
      }
    : {};

  // Legacy-fee chains (no maxFeePerGas): use gasPrice.
  if (feeData.maxFeePerGas == null) {
    const gasPrice = feeData.gasPrice ?? 1_000_000_000n;
    return { gasLimit, gasPrice, ...l1Fields };
  }

  const priorityFee = feeData.maxPriorityFeePerGas
    ? (feeData.maxPriorityFeePerGas * 110n) / 100n
    : 1_500_000_000n;
  // `feeData.maxFeePerGas` is already the node's EIP-1559 suggestion — ethers
  // derives it as roughly 2× the base fee plus the tip. Doubling it again asked
  // the wallet to cover ~4× the base fee, which is the "unaffordable, never
  // mines" failure this module's own header describes. One more tip on top of
  // the node's suggestion is a snipe premium without the balance blow-up.
  const maxFee = feeData.maxFeePerGas + priorityFee;
  return { gasLimit, maxPriorityFeePerGas: priorityFee, maxFeePerGas: maxFee, ...l1Fields };
}

/**
 * Estimate gas with a bounded timeout.
 *
 * Same reasoning as simulateTx: a client library retries a dead endpoint with
 * exponential backoff and no ceiling, so an unreachable RPC would otherwise
 * turn this into an unbounded hang. Returns null ONLY when the estimate could
 * not be obtained in time; a failed estimate (almost always a revert) is
 * rethrown so the caller refuses to send.
 */
export async function autoGasBounded(
  provider: JsonRpcProvider,
  txRequest: AutoGasRequest,
  timeoutMs = 8_000
): Promise<AutoGasResult | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      autoGas(provider, txRequest),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`gas estimation timeout after ${timeoutMs}ms`)),
          timeoutMs
        );
      }),
    ]);
  } catch (e: any) {
    // A timeout or a network failure means "could not tell" — the caller may
    // fall back to a default. Anything else is a failed estimate, which is
    // almost always a revert; the caller must treat that as "do not send", not
    // as an inconclusive result. Swallowing both let a guaranteed revert
    // through to the broadcast path, so the two are told apart here.
    if (isIndeterminateRpcError(e)) return null;
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
