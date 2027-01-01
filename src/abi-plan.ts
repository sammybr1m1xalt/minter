// Build a mint transaction straight from the contract's own ABI.
//
// Why this exists: inspection and sending used two different encoders. The
// report built calldata with synthFromAbi (site ABI + operator-supplied values)
// and simulated it, then `buildGenericMintTx` re-encoded from the hardcoded
// MINT_SIGNATURES catalog — which does not contain signatures like
// buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes). So a selector could be
// inspected, simulated and reported "live", and still be unsendable, because
// `buildable` only meant "present in the catalog".
//
// Everything here takes the same path the report took: synthFromAbi → encode →
// screen → simulate → gas. One encoder, two callers.

import { Interface, JsonRpcProvider } from "ethers";
import {
  callWithBalanceOverride,
  synthFromAbi,
  type AbiMintCandidate,
} from "./abi-mint";
import { autoGasBounded } from "./auto-gas";
import {
  decodeMintRevert,
  screenMintContract,
  type GenericMintPlan,
} from "./mint-generic";
import { isIndeterminateRpcError } from "./simulate";
import { swallow } from "./swallow";

export interface AbiPlanRequest {
  contract: string;
  provider: JsonRpcProvider;
  from: string;
  candidate: AbiMintCandidate;
  amount: bigint;
  /** msg.value to send. Never invented here — see planValueFor(). */
  value: bigint;
  proof?: string[];
  signature?: string;
  explicitArgs?: Record<string, string>;
}

/** Encode the call exactly as the report did. Pure; no RPC. */
export function encodeAbiCandidate(
  candidate: AbiMintCandidate,
  ctx: {
    to: string;
    amount: bigint;
    proof?: string[];
    signature?: string;
    tokenId?: bigint;
    explicitArgs?: Record<string, string>;
  }
): { ok: true; data: string; args: any[] } | { ok: false; reason: string } {
  const synth = synthFromAbi(candidate, {
    to: ctx.to,
    amount: ctx.amount,
    tokenId: ctx.tokenId ?? 0n,
    proof: ctx.proof,
    signature: ctx.signature,
    explicitArgs: ctx.explicitArgs,
  });
  if (!synth.ok) return { ok: false, reason: synth.reason ?? "cannot build calldata" };
  try {
    const iface = new Interface([
      `function ${candidate.signature}${candidate.payable ? " payable" : ""}`,
    ]);
    return { ok: true, data: iface.encodeFunctionData(candidate.name, synth.args ?? []), args: synth.args ?? [] };
  } catch (e: any) {
    return { ok: false, reason: `encode failed: ${e?.message ?? e}` };
  }
}

/**
 * Decide msg.value for an ABI-built call.
 *
 * A payable call with no known price is refused rather than sent with zero:
 * "unknown" is not "free", and a zero-value send either reverts (wasting gas) or
 * quietly mints at a price nobody agreed to. An operator can always supply the
 * ceiling themselves (maxTotal/value in --args-json).
 */
export function planValueFor(opts: {
  payable: boolean;
  priceWei: bigint | null;
  explicitArgs?: Record<string, string> | null;
  amount: bigint;
}): { ok: true; value: bigint } | { ok: false; reason: string } {
  const explicit = opts.explicitArgs ?? {};
  for (const key of ["value", "maxTotal", "msgValue"]) {
    const hit = Object.keys(explicit).find((k) => k.toLowerCase() === key.toLowerCase());
    if (hit) {
      const raw = explicit[hit];
      try {
        const v = BigInt(raw);
        if (v < 0n) return { ok: false, reason: `${hit} is negative` };
        return { ok: true, value: v };
      } catch (e) {
        swallow(e, "abi-plan.ts:planValueFor");
        return { ok: false, reason: `${hit} is not an integer: ${raw}` };
      }
    }
  }
  if (!opts.payable) return { ok: true, value: 0n };
  if (opts.priceWei === null) {
    return {
      ok: false,
      reason:
        "price unknown for a payable call — pass the ceiling explicitly " +
        "(maxTotal in --args-json); refusing to send 0",
    };
  }
  return { ok: true, value: opts.priceWei };
}

/** Refuse when a plan spends more than the operator's ceiling. */
export function exceedsPriceCap(value: bigint, maxPriceWei: bigint | null | undefined): boolean {
  return maxPriceWei != null && value > maxPriceWei;
}

/**
 * Screen → encode → simulate → gas, in that order, and return a plan shaped like
 * every other one so the existing broadcast path can send it unchanged.
 */
export async function buildAbiPlan(req: AbiPlanRequest): Promise<GenericMintPlan | null> {
  const encoded = encodeAbiCandidate(req.candidate, {
    to: req.from,
    amount: req.amount,
    proof: req.proof,
    signature: req.signature,
    explicitArgs: req.explicitArgs,
  });

  const screen = await screenMintContract(req.contract, req.provider);
  if (screen.verdict !== "pass" && screen.verdict !== "warn") {
    return {
      to: req.contract,
      data: "0x",
      value: 0n,
      selector: "(blocked)",
      price: 0n,
      gas: { gasLimit: 0n },
      simulationReverted: false,
      screenRefused: true,
      screen,
    };
  }
  if (!encoded.ok) return null;

  const value = req.value;
  const tx = { to: req.contract, from: req.from, data: encoded.data, value };

  let simulationReverted = false;
  let simulationError: string | undefined;
  try {
    // A payable call simulated from a wallet that cannot cover it fails on FUNDS,
    // not on the contract: ethers reports "missing revert data", which the screen
    // then repeats as if the mint refused. Simulate the call with the balance the
    // sender would need — the same override probeAbiCandidate already uses — so the
    // answer is about the mint, and the real send is where funds matter.
    if (value > 0n) await callWithBalanceOverride(req.provider, tx);
    else await req.provider.call(tx);
  } catch (e: any) {
    if (isIndeterminateRpcError(e)) {
      simulationError = `simulation inconclusive: ${e?.shortMessage ?? e?.message ?? "unknown"}`;
    } else {
      simulationReverted = true;
      simulationError = decodeMintRevert(e);
    }
  }

  // Gas from a wallet that cannot cover `value` fails on FUNDS and reads as a
  // revert ("missing revert data"), which is the same trap the simulation above had.
  // Estimate with the balance the sender would need; a node that refuses overrides
  // falls back to the plain estimate.
  const estimate = async () => {
    if (value > 0n) {
      try {
        const hex = await req.provider.send("eth_estimateGas", [
          { from: tx.from, to: tx.to, data: tx.data, value: "0x" + value.toString(16) },
          "latest",
          { [tx.from.toLowerCase()]: { balance: "0x" + (10n ** 22n).toString(16) } },
        ]);
        const n = BigInt(hex);
        if (n > 0n) return { gasLimit: (n * 12n) / 10n };
      } catch (e) {
        swallow(e, "abi-plan.ts:estimate-with-override");
      }
    }
    return autoGasBounded(req.provider, tx);
  };
  const gas = simulationReverted
    ? { gasLimit: 150_000n }
    : ((await estimate()) ?? { gasLimit: 150_000n });

  return {
    to: req.contract,
    data: encoded.data,
    value,
    selector: req.candidate.signature,
    price: value,
    gas,
    simulationReverted,
    simulationError,
    screenRefused: false,
    screen,
  };
}
