// ── Auto-exit for fungible-token snipes (phase 3) ────────────────────────────
//
// Triggered only by explicit `--auto-sell` after the BUY receipt lands.
// Sells the ACTUAL amount received (read from ERC-20 Transfer logs in the buy
// receipt, never from the quote estimate), using the reverse OpenSea swap.
//
// Safety rules:
//   - exact `approve(router, amount)` only when allowance is short, confirmed
//     before the swap; the reverse quote is RE-FETCHED after approval
//   - every Phase-2 gate reruns on the reverse quote (single tx, min-out word
//     in calldata, slippage floor, simulation, gas/balance, RBF)
//   - exit profit gate: net native (received minus sell gas) must cover entry
//     cost plus --target-roi, else hold and report unless --allow-loss
//   - PENDING/TIMEOUT reports the hash and never re-sells blindly

import chalk from "chalk";
import { Interface, JsonRpcProvider, Transaction, Wallet } from "ethers";
import type { ChainProfile } from "./chains";
import { blastToAll, parseRpcEndpoints, prepareBlast, waitForReceipt } from "./rpc-blast";
import { autoGasBounded } from "./auto-gas";
import { createRbfMonitor, type RbfOptions } from "./rbf";
import { simulateTx } from "./simulate";
import { assertQuoteSafety, fetchSwapQuote } from "./token-buy";
import { swallow } from "./swallow";

const ERC20_IFACE = new Interface([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) view returns (bool)",
]);
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const RECEIPT_TIMEOUT_MS = 60_000;
const padAddr = (a: string) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");

export interface AutoSellOptions {
  token: string;
  received: bigint;
  chain: ChainProfile;
  signer: Wallet;
  urls: string[];
  provider: JsonRpcProvider;
  apiKey: string;
  slippageBps: number;
  /** Native wei spent on the buy. */
  entryCostWei: bigint;
  targetRoiPct: number;
  allowLoss: boolean;
  rbf: boolean;
}

/** Read the actual ERC-20 amount credited to our wallet by the buy receipt. */
export async function readReceivedTokenAmount(
  provider: JsonRpcProvider, txHash: string, token: string, wallet: string
): Promise<bigint | null> {
  try {
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) return null;
    const want = padAddr(wallet);
    let total = 0n;
    let found = false;
    for (const log of receipt.logs) {
      // ERC-20 Transfer has exactly 3 topics; ERC-721 has 4.
      if (log.address.toLowerCase() !== token.toLowerCase()) continue;
      if (log.topics.length !== 3 || log.topics[0].toLowerCase() !== TRANSFER_TOPIC) continue;
      if (padAddr(log.topics[2]) !== want) continue;
      total += BigInt(log.data);
      found = true;
    }
    return found ? total : null;
  } catch (e) {
    swallow(e, "token-sell.ts:readReceivedTokenAmount");
    return null;
  }
}

async function signAndSend(
  opts: AutoSellOptions, to: string, data: string, value: bigint,
  gasLimit: bigint | null, maxFee: bigint | null, tip: bigint | null, gasPrice: bigint | null
): Promise<{ receipt: { status: string } | null; hash: string }> {
  const { signer, chain, urls, provider, rbf } = opts;
  let gas = gasLimit;
  if (gas == null) {
    const est = await autoGasBounded(provider, { to, from: signer.address, data, value });
    if (!est) throw new Error("gas estimation timed out");
    gas = est.gasLimit;
    maxFee ??= est.maxFeePerGas ?? null;
    tip ??= est.maxPriorityFeePerGas ?? null;
    gasPrice ??= est.gasPrice ?? null;
  }
  const fee = await provider.getFeeData();
  maxFee ??= fee.maxFeePerGas ?? null;
  tip ??= fee.maxPriorityFeePerGas ?? null;
  gasPrice ??= fee.gasPrice ?? null;
  const maxCost = (maxFee ?? gasPrice!) * gas;
  const balance = await provider.getBalance(signer.address);
  if (balance < value + maxCost) {
    throw new Error(`insufficient ${chain.nativeSymbol} for swap + gas`);
  }
  const nonce = await provider.getTransactionCount(signer.address, "pending");
  const txReq = maxFee != null && tip != null
    ? { to, data, value, gasLimit: gas, nonce, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip, type: 2, chainId: chain.chainId }
    : { to, data, value, gasLimit: gas, nonce, gasPrice: gasPrice!, type: 0, chainId: chain.chainId };
  const raw = await signer.signTransaction(txReq);
  const prepared = prepareBlast(raw);
  const endpoints = parseRpcEndpoints(urls);
  const { txHash, responsePromise } = blastToAll(prepared, endpoints, { timeoutMs: 10_000 });
  const results = await responsePromise;
  if (!results.some((r) => r.txHash !== null || /already known|known transaction/i.test(r.error ?? ""))) {
    throw new Error(`rejected by every RPC: ${[...new Set(results.map((r) => r.error).filter(Boolean))].join("; ")}`);
  }
  const accepting = results.find((r) => r.txHash != null);
  const firstUrl = accepting ? (endpoints[accepting.index]?.url ?? urls[0]) : urls[0];
  const ordered = [firstUrl, ...urls.filter((u) => u !== firstUrl)];
  const rbfOpts: RbfOptions = { enabled: rbf };
  const monitor = rbf ? createRbfMonitor(rbfOpts, {
    walletIndex: 0, address: signer.address, wallet: signer,
    txHash, nonce, to, data, value, gasLimit: Number(gas),
    maxFeePerGas: maxFee ?? gasPrice!, maxPriorityFeePerGas: tip ?? 0n,
    chainId: chain.chainId, endpoints, rpcUrls: urls,
  }) : null;
  const receipt = await waitForReceipt(txHash, ordered, RECEIPT_TIMEOUT_MS, {
    stallAfterMs: rbfOpts.triggerMs ?? 2500,
    onStalled: monitor ? (elapsed) => monitor.onStalled(elapsed) : undefined,
  });
  return { receipt, hash: monitor?.currentHash() ?? txHash };
}

export async function executeTokenAutoSell(opts: AutoSellOptions): Promise<number> {
  const { token, received, chain, signer, urls, provider, apiKey, slippageBps } = opts;
  if (received <= 0n) {
    console.log(chalk.yellow("  Auto-sell skipped — no tokens were received."));
    return 0;
  }
  const fee = await provider.getFeeData();
  const gasPrice = fee.gasPrice ?? fee.maxFeePerGas ?? 1_000_000_000n;
  const sellGasEstimate = 250_000n * gasPrice;

  const getExitQuote = async () => {
    // Reverse: from = token, to = native (zero address). Single tx only;
    // allowance is handled explicitly below.
    const q = await fetchSwapQuote(
      chain, token, received, signer.address, slippageBps, apiKey, "sell"
    );
    assertQuoteSafety(q, slippageBps, null, null);
    const sim = await simulateTx(provider, {
      to: q.to, from: signer.address, data: q.data, value: q.value, gasLimit: q.gasLimit ?? undefined,
    });
    if (!sim.ok) {
      throw new Error(`reverse swap simulation ${sim.indeterminate ? "indeterminate" : "reverted"}: ${sim.reason ?? "unknown"}`);
    }
    const gas = q.gasLimit ?? sellGasEstimate;
    const maxFee = fee.maxFeePerGas ?? gasPrice;
    const gasCost = gas * maxFee;
    // Net native proceeds after sell gas must cover entry cost + target ROI.
    const required = opts.entryCostWei * BigInt(100 + Math.max(0, opts.targetRoiPct)) / 100n;
    const net = q.value - gasCost;
    return { q, gasCost, net, required };
  };

  let exit: Awaited<ReturnType<typeof getExitQuote>>;
  try {
    exit = await getExitQuote();
  } catch (e: any) {
    console.log(chalk.yellow(`  Auto-sell refused: ${e?.message ?? e} — holding ${received} base units.`));
    return 0;
  }
  if (exit.net < exit.required && !opts.allowLoss) {
    console.log(
      chalk.yellow(
        `  Auto-sell held: net ${exit.net.toString()} wei is below target ${exit.required.toString()} wei ` +
        `(use --allow-loss to sell anyway).`
      )
    );
    return 0;
  }

  // Approve only the exact amount to the quote's router, then RE-QUOTE.
  const allowRaw = await provider.call({
    to: token,
    data: ERC20_IFACE.encodeFunctionData("allowance", [signer.address, exit.q.to]),
  });
  let allowance = 0n;
  try { allowance = BigInt(ERC20_IFACE.decodeFunctionResult("allowance", allowRaw)[0]); } catch (e) { swallow(e, "token-sell.ts:getExitQuote");}
  if (allowance < received) {
    console.log(chalk.gray(`  Approving ${received} base units for router ${exit.q.to}…`));
    try {
      const approval = await signAndSend(
        opts, token, ERC20_IFACE.encodeFunctionData("approve", [exit.q.to, received]),
        0n, null, null, null, null
      );
      if (approval.receipt?.status !== "SUCCESS") {
        console.log(chalk.red(`  ✗ Approval failed or timed out (${approval.hash}) — no swap sent.`));
        return 1;
      }
    } catch (e: any) {
      console.log(chalk.yellow(`  Auto-sell approval failed: ${e?.message ?? e} — no swap sent.`));
      return 0;
    }
    try {
      exit = await getExitQuote(); // never reuse a pre-approval quote
    } catch (e: any) {
      console.log(chalk.yellow(`  Auto-sell refused after approval: ${e?.message ?? e} — holding.`));
      return 0;
    }
    if (exit.net < exit.required && !opts.allowLoss) {
      console.log(chalk.yellow(`  Auto-sell held after approval: net ${exit.net.toString()} < ${exit.required.toString()} wei.`));
      return 0;
    }
  }

  console.log(chalk.bold.white(`\nAuto-sell — ${received} base units → ${chain.nativeSymbol}`));
  console.log(chalk.gray(`  Expected: ${exit.q.expectedOut} wei · min out ${exit.q.minOut} wei · est gas ${exit.gasCost} wei`));
  try {
    const sent = await signAndSend(
      opts, exit.q.to, exit.q.data, exit.q.value, exit.q.gasLimit,
      fee.maxFeePerGas ?? null, fee.maxPriorityFeePerGas ?? null, gasPrice
    );
    if (sent.receipt?.status === "SUCCESS") console.log(chalk.green(`  ✓ Auto-sell landed: ${sent.hash}`));
    else if (sent.receipt) console.log(chalk.red(`  ✗ Auto-sell reverted: ${sent.hash}`));
    else console.log(chalk.yellow(`  ⚠ Auto-sell sent, no receipt — ${sent.hash}. Do not re-sell blindly.`));
    return sent.receipt?.status === "SUCCESS" ? 0 : 1;
  } catch (e: any) {
    console.log(chalk.yellow(`  Auto-sell failed: ${e?.message ?? e} — holding tokens, no blind retry.`));
    return 0;
  }
}
