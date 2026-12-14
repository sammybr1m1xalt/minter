// Opt-in replace-by-fee ("resign-by-fee") for the post-blast receipt window.
//
// A transaction that was accepted by an endpoint can still sit in the mempool
// past its stage window. When the user opts in, we watch it during the normal
// receipt poll and, after a short stall, re-sign the SAME nonce with a higher
// tip and re-blast. Nothing is sent for a wallet whose receipt already exists,
// whose nonce was consumed by another transaction, or that cannot afford the
// replacement's upfront fee reservation.
//
// Fee policy (as chosen by the operator): the new tip is the average of the
// last ten transactions in the most recent block. A 10% floor over the current
// tip is enforced because a node rejects a replacement that is not a real
// price bump; using a lower average would accomplish nothing but burn an RPC
// round-trip. The fee cap is bumped with it.

import chalk from "chalk";
import { Wallet } from "ethers";
import { blastToAll, prepareBlast, type RpcEndpoint } from "./rpc-blast";

export interface RbfOptions {
  /** When false the module is inert and no extra RPC calls are made. */
  enabled: boolean;
  /** No receipt for this long triggers a replacement attempt. Default 2.5s. */
  triggerMs?: number;
  /** Max replacements per wallet. Default 3. */
  maxRounds?: number;
}

export interface RbfTxContext {
  walletIndex: number;
  address: string;
  wallet: Wallet;
  txHash: string;
  nonce: number;
  to: string;
  data: string;
  value: bigint;
  gasLimit: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  chainId: number;
  endpoints: RpcEndpoint[];
  rpcUrls: string[];
}

export interface RbfMonitor {
  /** Call from the receipt poll when no receipt has arrived yet. */
  onStalled(elapsedMs: number): Promise<{ txHash?: string } | void>;
  /** Hash currently being watched (the original or the latest replacement). */
  currentHash(): string;
  rounds(): number;
}

async function rpcGet<T = any>(
  urls: string[],
  method: string,
  params: any[],
  timeoutMs = 3000
): Promise<T | null> {
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json: any = await res.json();
      if (json?.result != null) return json.result as T;
    } catch {
      // Try the next endpoint.
    }
  }
  return null;
}

function hexBig(value: unknown): bigint | null {
  if (value == null) return null;
  try {
    return BigInt(value as string);
  } catch {
    return null;
  }
}

/** Average tip of the last ten transactions in the latest block. */
async function recentAverageTip(urls: string[]): Promise<bigint | null> {
  const block: any = await rpcGet(urls, "eth_getBlockByNumber", ["latest", true], 4000);
  const txs: any[] = Array.isArray(block?.transactions) ? block.transactions : [];
  const tips = txs
    .slice(-10)
    .map((t) => hexBig(t?.maxPriorityFeePerGas) ?? hexBig(t?.gasPrice) ?? 0n);
  if (tips.length === 0) return null;
  return tips.reduce((a, b) => a + b, 0n) / BigInt(tips.length);
}

export function createRbfMonitor(opts: RbfOptions, ctx: RbfTxContext): RbfMonitor {
  const triggerMs = opts.triggerMs ?? 2500;
  const maxRounds = opts.maxRounds ?? 3;
  let currentHash = ctx.txHash;
  let currentTip = ctx.maxPriorityFeePerGas;
  let currentMaxFee = ctx.maxFeePerGas;
  let rounds = 0;

  return {
    currentHash: () => currentHash,
    rounds: () => rounds,
    async onStalled(elapsedMs: number): Promise<{ txHash?: string } | void> {
      if (!opts.enabled || rounds >= maxRounds || elapsedMs < triggerMs) return;

      // A receipt, or a nonce already used by another transaction, means the
      // original is no longer replaceable. Re-signing here would either be
      // pointless or create a second transaction for the same wallet.
      const tx: any = await rpcGet(ctx.rpcUrls, "eth_getTransactionByHash", [currentHash]);
      if (tx && tx.blockNumber != null && tx.blockNumber !== "0x0") return;
      const pendingNonce = hexBig(
        await rpcGet(ctx.rpcUrls, "eth_getTransactionCount", [ctx.address, "pending"])
      );
      if (pendingNonce != null && pendingNonce > BigInt(ctx.nonce)) return;

      const avgTip = await recentAverageTip(ctx.rpcUrls);
      let newTip = avgTip ?? currentTip;
      // Nodes require a real bump. An average below our current tip cannot
      // replace it, so take the larger of the two floors.
      const floor = (currentTip * 11n) / 10n;
      if (newTip <= currentTip) newTip = floor > currentTip ? floor : currentTip + 1n;
      const newMaxFee =
        currentMaxFee * 11n / 10n > currentMaxFee ? currentMaxFee * 11n / 10n : currentMaxFee + 1n;

      // A high fee cap with a thin wallet is rejected outright by every node.
      const balance = hexBig(await rpcGet(ctx.rpcUrls, "eth_getBalance", [ctx.address, "latest"]));
      const needed = BigInt(ctx.gasLimit) * newMaxFee + ctx.value;
      if (balance != null && balance < needed) {
        console.log(
          chalk.yellow(
            `  ↻ [W${ctx.walletIndex}] RBF skipped — cannot cover ${needed} wei reservation for a higher fee.`
          )
        );
        return;
      }

      let signed: string;
      try {
        signed = await ctx.wallet.signTransaction({
          to: ctx.to,
          data: ctx.data,
          value: ctx.value,
          gasLimit: ctx.gasLimit,
          maxFeePerGas: newMaxFee,
          maxPriorityFeePerGas: newTip,
          nonce: ctx.nonce,
          chainId: ctx.chainId,
        });
      } catch (e: any) {
        console.log(chalk.yellow(`  ↻ [W${ctx.walletIndex}] RBF re-sign failed: ${e?.message ?? e}`));
        return;
      }

      const results = await blastToAll(prepareBlast(signed), ctx.endpoints, {
        firstWave: 2,
        escalateAfterMs: 350,
      }).responsePromise;
      const accepted = results.find((r) => r.txHash != null);
      if (!accepted?.txHash) {
        console.log(
          chalk.yellow(
            `  ↻ [W${ctx.walletIndex}] RBF round ${rounds + 1} rejected: ${results[0]?.error ?? "no endpoint accepted"}`
          )
        );
        return;
      }
      rounds++;
      const oldHash = currentHash;
      const oldTip = currentTip;
      currentHash = accepted.txHash;
      currentTip = newTip;
      currentMaxFee = newMaxFee;
      console.log(
        chalk.yellow(
          `  ↻ [W${ctx.walletIndex}] RBF ${rounds}/${maxRounds}: tip ${Number(oldTip) / 1e9} → ${Number(newTip) / 1e9} gwei, ` +
            `${oldHash.slice(0, 10)}… replaced by ${newHashShort(accepted.txHash)}`
        )
      );
      return { txHash: accepted.txHash };
    },
  };
}

function newHashShort(h: string): string {
  return `${h.slice(0, 10)}…`;
}
