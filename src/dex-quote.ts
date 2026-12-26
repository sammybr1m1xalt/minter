// ── On-chain DEX swap quotes (for chains OpenSea does not support) ────────────
//
// OpenSea's /api/v2/swap/quote does not support BNB, so --token-buy on BNB
// quotes the LIVE-VERIFIED PancakeSwap V2 router from src/lp-dexes.ts instead.
// The result is the exact same SwapQuote shape as an OpenSea quote, so every
// existing gate still runs: min-out bound in calldata, slippage floor, --min-out,
// --max-price, simulatation, gas/balance checks, RBF, and the Phase 3 risk gate.
//
// Guards before any calldata is produced:
//   - router.factory() and router.WETH() must match the registry at runtime;
//   - factory.getPair(wrapped, token) and pair.getReserves() must show liquidity;
//   - router.getAmountsOut() is cross-checked against the pair's own constant-
//     product math (0.25% fee); a >2% disagreement refuses;
//   - min-out is always encoded as a 32-byte ABI word in swapExactETHForTokens.

import { Interface } from "ethers";
import type { ChainProfile } from "./chains";
import { dexesForChain, type DexDeployment } from "./lp-dexes";
import type { SwapQuote } from "./token-buy";

const ROUTER = new Interface([
  "function factory() view returns (address)",
  "function WETH() view returns (address)",
  "function getAmountsOut(uint amountIn, address[] path) view returns (uint[] amounts)",
  "function swapExactETHForTokens(uint amountOutMin, address[] path, address to, uint deadline) payable returns (uint[] amounts)",
]);
const FACTORY = new Interface([
  "function getPair(address tokenA, address tokenB) view returns (address pair)",
]);
const PAIR = new Interface([
  "function token0() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);
const ZERO = "0x0000000000000000000000000000000000000000";
const CALL_TIMEOUT_MS = Math.min(10_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));

async function ethCall<T>(
  urls: string[], to: string, data: string, decode: (hex: string) => T
): Promise<T> {
  let lastErr = "no RPC answered";
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
      const j: any = await res.json();
      if (j?.error) { lastErr = String(j.error.message ?? "RPC error"); continue; }
      if (typeof j?.result !== "string" || j.result === "0x") { lastErr = "empty eth_call result"; continue; }
      return decode(j.result);
    } catch (e: any) { lastErr = String(e?.message ?? e); }
  }
  throw new Error(lastErr);
}

/** Verified V2 router for this chain, if one is registered. */
export function dexRouterForChain(chainKey: string): DexDeployment | null {
  return dexesForChain(chainKey).find((d) => d.version === "v2" && Boolean(d.spender)) ?? null;
}

/**
 * Build a native -> ERC-20 buy quote from the chain's verified V2 router and
 * its live pair reserves. Never fabricates a price or an unverified router.
 */
export async function fetchDexBuyQuote(
  chain: ChainProfile, token: string, amountWei: bigint,
  wallet: string, slippageBps: number, urls: string[], deadlineSec = 120
): Promise<SwapQuote> {
  const dex = dexRouterForChain(chain.key);
  if (!dex?.spender || !dex.wrappedNative) {
    throw new Error(`no verified V2 DEX router for ${chain.key}`);
  }
  const router = dex.spender.toLowerCase();
  const factory = dex.factory.toLowerCase();
  const wrapped = dex.wrappedNative.toLowerCase();
  const target = token.toLowerCase();

  const [onFactory, onWrapped] = await Promise.all([
    ethCall(urls, router, ROUTER.encodeFunctionData("factory"),
      (hex) => ROUTER.decodeFunctionResult("factory", hex)[0].toLowerCase()),
    ethCall(urls, router, ROUTER.encodeFunctionData("WETH"),
      (hex) => ROUTER.decodeFunctionResult("WETH", hex)[0].toLowerCase()),
  ]);
  if (onFactory !== factory || onWrapped !== wrapped) {
    throw new Error(
      `router verification failed: factory()=${onFactory}, WETH()=${onWrapped} — refusing to quote`
    );
  }
  const pair = await ethCall(urls, factory, FACTORY.encodeFunctionData("getPair", [wrapped, target]),
    (hex) => FACTORY.decodeFunctionResult("getPair", hex)[0].toLowerCase());
  if (pair === ZERO) {
    throw new Error(`no direct ${chain.nativeSymbol}/${wrapped.slice(0, 10)}… V2 pair for ${token} — refusing`);
  }
  const [token0, reserves] = await Promise.all([
    ethCall(urls, pair, PAIR.encodeFunctionData("token0"),
      (hex) => PAIR.decodeFunctionResult("token0", hex)[0].toLowerCase()),
    ethCall(urls, pair, PAIR.encodeFunctionData("getReserves"),
      (hex) => PAIR.decodeFunctionResult("getReserves", hex)),
  ]);
  const reserve0 = BigInt(reserves[0]);
  const reserve1 = BigInt(reserves[1]);
  const reserveWrapped = token0 === wrapped ? reserve0 : reserve1;
  const reserveToken = token0 === wrapped ? reserve1 : reserve0;
  if (reserveWrapped <= 0n || reserveToken <= 0n) {
    throw new Error("V2 pair has zero reserves — refusing");
  }
  const amounts = await ethCall(urls, router,
    ROUTER.encodeFunctionData("getAmountsOut", [amountWei, [wrapped, target]]),
    (hex) => ROUTER.decodeFunctionResult("getAmountsOut", hex)[0].map((x: any) => BigInt(x)));
  const expectedOut = amounts?.[1] ?? 0n;
  if (expectedOut <= 0n) throw new Error("router quoted zero output — refusing");

  // Independent constant-product cross-check (PancakeSwap V2: 0.25% fee).
  const inWithFee = amountWei * 9975n;
  const expectedCp = inWithFee * reserveToken / (reserveWrapped * 10000n + inWithFee);
  if (expectedCp <= 0n ||
      (expectedOut > expectedCp * 102n / 100n) || (expectedOut * 102n / 100n < expectedCp)) {
    throw new Error("router quote disagrees with on-chain pair reserves by >2% — refusing");
  }
  const spotOut = amountWei * reserveToken / reserveWrapped;
  const priceImpactPct = spotOut > expectedOut
    ? Number(spotOut - expectedOut) / Number(spotOut) * 100 : 0;
  const minOut = expectedOut * BigInt(10_000 - slippageBps) / 10_000n;
  if (minOut <= 0n) throw new Error("min-out rounds to zero — refusing");

  const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineSec);
  const data = ROUTER.encodeFunctionData("swapExactETHForTokens", [
    minOut, [wrapped, target], wallet, deadline,
  ]);
  return {
    to: router,
    data,
    value: amountWei,
    gasLimit: null,
    expectedOut,
    minOut,
    priceImpact: priceImpactPct.toFixed(2),
    receivedUsd: null,
    sentUsd: null,
    costs: `${dex.dex}:0.25%`,
    refreshAfterMs: deadlineSec * 1000,
  };
}
