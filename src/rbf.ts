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
import { formatNative, resolveChain } from "./chains";
import { swallow } from "./swallow";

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
    } catch (e) {
      swallow(e, "rbf.ts:rpcGet");
      // Try the next endpoint.
    }
  }
  return null;
}

function hexBig(value: unknown): bigint | null {
  if (value == null) return null;
  try {
    return BigInt(value as string);
  } catch (e) {
    swallow(e, "rbf.ts:hexBig");
    return null;
  }
}

/** Live fee inputs: last-ten tip average and the chain's current base fee. */
async function feeContext(urls: string[]): Promise<{ avgTip: bigint | null; baseFee: bigint | null }> {
  const block: any = await rpcGet(urls, "eth_getBlockByNumber", ["latest", true], 4000);
  const txs: any[] = Array.isArray(block?.transactions) ? block.transactions : [];
  const tips = txs
    .slice(-10)
    .map((t) => hexBig(t?.maxPriorityFeePerGas) ?? hexBig(t?.gasPrice) ?? 0n);
  let baseFee = hexBig(block?.baseFeePerGas);
  // Legacy chains have no baseFeePerGas; gasPrice is the best live proxy.
  if (baseFee == null) baseFee = hexBig(await rpcGet(urls, "eth_gasPrice", []));
  return {
    avgTip: tips.length > 0 ? tips.reduce((a, b) => a + b, 0n) / BigInt(tips.length) : null,
    baseFee,
  };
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

      const { avgTip, baseFee } = await feeContext(ctx.rpcUrls);
      let newTip = avgTip ?? currentTip;
      // Nodes require a real bump. An average below our current tip cannot
      // replace it, so take the larger of the two floors.
      // The 10% floor applies to EVERY replacement, including the common case
      // where the network average is above our old tip but still below the bump.
      const bumped = (currentTip * 11n) / 10n;
      const floor = bumped > currentTip ? bumped : currentTip + 1n;
      if (newTip < floor) newTip = floor;
      // The fee cap must cover the CURRENT base fee plus the new tip, not just
      // beat the old cap. 2× base fee leaves the same headroom the gas prompt
      // uses; the 10% cap bump is still required for replacement acceptance.
      const capBump =
        (currentMaxFee * 11n) / 10n > currentMaxFee
          ? (currentMaxFee * 11n) / 10n
          : currentMaxFee + 1n;
      const baseNeed = baseFee != null ? baseFee * 2n + newTip : 0n;
      const newMaxFee = capBump > baseNeed ? capBump : baseNeed;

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
      const oldMaxFee = currentMaxFee;
      currentHash = accepted.txHash;
      currentTip = newTip;
      currentMaxFee = newMaxFee;
      const unit = resolveChain(ctx.chainId)?.nativeSymbol ?? "ETH";
      console.log(
        chalk.yellow(
          `  ↻ [W${ctx.walletIndex}] RBF ${rounds}/${maxRounds}: tip ${formatNative(oldTip, ctx.chainId)} → ${formatNative(newTip, ctx.chainId)} ${unit}, ` +
            `cap ${formatNative(oldMaxFee, ctx.chainId)} → ${formatNative(newMaxFee, ctx.chainId)} ` +
            `(base ${baseFee != null ? formatNative(baseFee, ctx.chainId) : "?"}), ` +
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
