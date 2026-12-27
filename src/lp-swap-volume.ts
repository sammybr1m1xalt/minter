// Bounded Swap-log volume scanner shared by --lp-inspect and --tokens-hot/--tokens-ape.
// V2 Swap(sender indexed, amount0In, amount1In, amount0Out, amount1Out, to indexed)
// has 2 indexed params -> data holds exactly 4 uint256 words.
// V3 Swap(sender indexed, recipient indexed, int256 amount0, int256 amount1, ...)
// -> data starts with two signed int256 deltas.

import { AbiCoder, id } from "ethers";
import { rpcCall } from "./token-hot";
import { swallow } from "./swallow";

export const SWAP_V2 = id("Swap(address,uint256,uint256,uint256,uint256,address)");
export const SWAP_V3 = id("Swap(address,address,int256,int256,uint160,uint128,int24)");

const CHUNK_BLOCKS = 2000;
const MAX_CHUNKS = 15;
const LOG_TIMEOUT_MS = Math.max(20_000, Number(process.env.RPC_TIMEOUT_MS || 10_000));

export interface SwapTotals {
  sum0: bigint;
  sum1: bigint;
  swaps: number;
  complete: boolean;
  detail: string;
}

export async function scanSwapVolume(
  urls: string[], pool: string, version: "v2" | "v3", from: number, to: number
): Promise<SwapTotals> {
  const chunks = Math.ceil((to - from + 1) / CHUNK_BLOCKS);
  if (chunks > MAX_CHUNKS) {
    return {
      sum0: 0n, sum1: 0n, swaps: 0, complete: false,
      detail: `window needs ${chunks} log pages (cap ${MAX_CHUNKS}) — volume unknown; use a shorter --window`,
    };
  }
  const topic = version === "v2" ? SWAP_V2 : SWAP_V3;
  const coder = AbiCoder.defaultAbiCoder();
  const types = version === "v2"
    ? ["uint256", "uint256", "uint256", "uint256"]
    : ["int256", "int256", "uint160", "uint128", "int24"];
  let sum0 = 0n, sum1 = 0n, swaps = 0, failed = 0;
  for (let start = from; start <= to; start += CHUNK_BLOCKS) {
    const end = Math.min(to, start + CHUNK_BLOCKS - 1);
    let logs: any[] | null = null;
    for (const url of urls) {
      try {
        logs = await rpcCall<any[]>(url, "eth_getLogs", [{
          address: pool,
          fromBlock: `0x${start.toString(16)}`,
          toBlock: `0x${end.toString(16)}`,
          topics: [topic],
        }], LOG_TIMEOUT_MS);
        break;
      } catch (e) { swallow(e, "lp-swap-volume.ts:scanSwapVolume"); /* next endpoint */ }
    }
    if (!logs) { failed++; continue; }
    for (const l of logs) {
      try {
        const d = coder.decode(types, l.data);
        if (version === "v2") {
          sum0 += BigInt(d[0]) + BigInt(d[2]);
          sum1 += BigInt(d[1]) + BigInt(d[3]);
        } else {
          sum0 += BigInt(d[0]) < 0n ? -BigInt(d[0]) : BigInt(d[0]);
          sum1 += BigInt(d[1]) < 0n ? -BigInt(d[1]) : BigInt(d[1]);
        }
        swaps++;
      } catch (e) { swallow(e, "lp-swap-volume.ts:scanSwapVolume"); /* ignore malformed log */ }
    }
  }
  return {
    sum0, sum1, swaps, complete: failed === 0,
    detail: failed ? `partial log scan — ${failed}/${chunks} page(s) failed` : `${swaps} swaps`,
  };
}
