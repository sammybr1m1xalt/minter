// ── Shared receipt-gated transaction step for LP create / supply ───────────────
//
// Every step goes through the same gates: simulateTx -> autoGasBounded ->
// gas-ceiling vs wallet balance -> sign -> blastToAll -> waitForReceipt with
// opt-in RBF. PENDING/TIMEOUT stops the sequence with the hash; never blind-retry.

import type { JsonRpcProvider, Wallet } from "ethers";
import type { ChainProfile } from "./chains";
import { simulateTx } from "./simulate";
import { autoGasBounded } from "./auto-gas";
import { blastToAll, parseRpcEndpoints, prepareBlast, waitForReceipt } from "./rpc-blast";
import { createRbfMonitor, type RbfOptions } from "./rbf";
import { swallow } from "./swallow";

const RECEIPT_TIMEOUT_MS = 90_000;
const SEND_TIMEOUT_MS = 10_000;

export interface StepResult {
  status: "SUCCESS" | "REVERTED" | "PENDING" | "TIMEOUT";
  hash: string;
  logs: Array<{ address: string; topics: readonly string[]; data: string }>;
}

export async function sendLpStep(ctx: {
  chain: ChainProfile; urls: string[]; provider: JsonRpcProvider;
  signer: Wallet; rbf: boolean;
}, label: string, to: string, data: string, value = 0n): Promise<StepResult> {
  const { chain, urls, provider, signer, rbf } = ctx;
  const sim = await simulateTx(provider, { to, from: signer.address, data, value });
  if (!sim.ok) {
    throw new Error(`${label}: simulation ${sim.indeterminate ? "indeterminate" : "reverted"}: ${sim.reason ?? "unknown"}`);
  }
  const est = await autoGasBounded(provider, { to, from: signer.address, data, value });
  if (!est) throw new Error(`${label}: gas estimation timed out`);
  const gas = est.gasLimit;
  const fee = await provider.getFeeData();
  const maxFee = est.maxFeePerGas ?? fee.maxFeePerGas ?? null;
  const tip = est.maxPriorityFeePerGas ?? fee.maxPriorityFeePerGas ?? null;
  const gasPrice = est.gasPrice ?? fee.gasPrice ?? null;
  const ceiling = (maxFee ?? gasPrice!) * gas;
  const balance = await provider.getBalance(signer.address);
  if (balance < ceiling + value) {
    throw new Error(`${label}: insufficient ${chain.nativeSymbol} for value + gas (need ${(ceiling + value).toString()} wei ceiling)`);
  }
  const nonce = await provider.getTransactionCount(signer.address, "pending");
  const txReq = maxFee != null && tip != null
    ? { to, data, value, gasLimit: gas, nonce, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip, type: 2, chainId: chain.chainId }
    : { to, data, value, gasLimit: gas, nonce, gasPrice: gasPrice!, type: 0, chainId: chain.chainId };
  const raw = await signer.signTransaction(txReq);
  const endpoints = parseRpcEndpoints(urls);
  const { txHash, responsePromise } = blastToAll(prepareBlast(raw), endpoints, { timeoutMs: SEND_TIMEOUT_MS });
  const results = await responsePromise;
  if (!results.some((r) => r.txHash !== null || /already known|known transaction/i.test(r.error ?? ""))) {
    throw new Error(`${label}: rejected by every RPC: ${[...new Set(results.map((r) => r.error).filter(Boolean))].join("; ")}`);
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
  const hash = monitor?.currentHash() ?? txHash;
  const status = (receipt?.status ?? "TIMEOUT") as StepResult["status"];
  let logs: StepResult["logs"] = [];
  try {
    const full = await provider.getTransactionReceipt(hash);
    if (full) logs = full.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data }));
  } catch (e) { swallow(e, "lp-send.ts:status");}
  return { status: status === "SUCCESS" || status === "REVERTED" ? status : "PENDING", hash, logs };
}
