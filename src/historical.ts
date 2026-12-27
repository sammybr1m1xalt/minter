// Historical state reads.
//
// `provider.call(..., blockTag)` is not trustworthy: the Ink RPC accepted the
// tag and answered from LATEST state. pullCount() read 34,689 at a block where
// it was 0, and raw `eth_call` with the same hex tag returned 0. Everything
// derived from that — a price comparison, a verdict on why 29 transactions
// reverted — was confidently wrong.
//
// This module reads history the only way that works on such a node (raw
// eth_call with a hex block tag) and then PROVES the node honoured it, using a
// canary: a value that is known to have changed between the two blocks. If the
// canary does not move, history is unsupported and the caller is told so instead
// of being handed a plausible-looking lie.

import type { JsonRpcProvider } from "ethers";

export interface CallResult {
  ok: boolean;
  data?: string;
  /** Why the read failed, or why history is not trustworthy on this RPC. */
  reason?: string;
}

/** Raw eth_call pinned to a block, bypassing ethers' block-tag handling. */
export async function callAt(
  provider: JsonRpcProvider,
  tx: { to: string; data: string; from?: string; value?: bigint },
  blockNumber: number
): Promise<CallResult> {
  try {
    const raw = await provider.send("eth_call", [
      {
        to: tx.to,
        data: tx.data,
        ...(tx.from ? { from: tx.from } : {}),
        ...(tx.value != null ? { value: "0x" + tx.value.toString(16) } : {}),
      },
      "0x" + Math.max(0, Math.floor(blockNumber)).toString(16),
    ]);
    if (typeof raw !== "string") return { ok: false, reason: "node returned a non-string result" };
    return { ok: true, data: raw };
  } catch (e: any) {
    return { ok: false, reason: e?.shortMessage ?? e?.message ?? "eth_call failed" };
  }
}

/**
 * Does this RPC actually serve historical state?
 *
 * The canary must be a value that changed between `earlyBlock` and now — a
 * counter such as totalSupply(), pullCount(), sold. A node that ignores the tag
 * returns the same number for both, which is exactly the failure this catches.
 */
export async function historyIsReliable(
  provider: JsonRpcProvider,
  tx: { to: string; data: string },
  earlyBlock: number,
  opts: { latestBlock?: number } = {}
): Promise<{ reliable: boolean; detail: string }> {
  const early = await callAt(provider, tx, earlyBlock);
  if (!early.ok) return { reliable: false, detail: `early read failed: ${early.reason}` };
  const latest = await callAt(provider, tx, opts.latestBlock ?? (await provider.getBlockNumber()));
  if (!latest.ok) return { reliable: false, detail: `latest read failed: ${latest.reason}` };
  if (early.data === latest.data) {
    return {
      reliable: false,
      detail:
        `block ${earlyBlock} and latest returned the same value — this RPC answers ` +
        "historical eth_call from latest state, so past-state reads are unusable here",
    };
  }
  return { reliable: true, detail: "historical eth_call honoured the block tag" };
}
