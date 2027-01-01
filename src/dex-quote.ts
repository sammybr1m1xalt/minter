// ── On-chain DEX swap quotes (for chains OpenSea does not support) ────────────
//
// OpenSea's /api/v2/swap/quote does not support BNB, so --token-buy quotes
// runtime-verified on-chain pools/routers instead. Supports:
//   - V2: the registry's PancakeSwap V2 router, or any router whose
//         factory()/WETH() match a DISCOVERED V2 pool at runtime;
//   - V3: PancakeSwap V3 SmartRouter + QuoterV2 (live-verified on BNB),
//         quoting a discovered native-quoted V3 pool's factory-enabled fee tier.
//
// Every quote returns the exact SwapQuote shape used by OpenSea quotes, so all
// existing gates still run: min-out bound as a 32-byte ABI word in calldata,
// slippage floor, --min-out, --max-price, simulation, gas/balance, RBF, and
// the Phase 3 --max-price-impact gate. No router or price is ever invented.

import { Interface } from "ethers";
import type { ChainProfile } from "./chains";
import { dexesForChain, type DexDeployment } from "./lp-dexes";
import type { DiscoveredPool } from "./pool-discover";
import type { SwapQuote } from "./token-buy";
import { swallow } from "./swallow";

const ROUTER_V2 = new Interface([
  "function factory() view returns (address)",
  "function WETH() view returns (address)",
  "function getAmountsOut(uint amountIn, address[] path) view returns (uint[] amounts)",
  "function swapExactETHForTokens(uint amountOutMin, address[] path, address to, uint deadline) payable returns (uint[] amounts)",
]);
const FACTORY_V2 = new Interface([
  "function getPair(address tokenA, address tokenB) view returns (address pair)",
]);
const PAIR_V2 = new Interface([
  "function token0() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);
// Live-verified on BNB from PancakeSwap's official @pancakeswap/smart-router SDK:
// SmartRouter.factory() = 0x0BFbCF9f…, WETH9() = WBNB.
//
// These are the *default* V3 wiring, not universal wiring. Uniswap deployed V3 at
// chain-specific addresses — X Layer's SwapRouter02 is 0x4f0c…, and the canonical
// 0x68b3… has no bytecode there — so any chain whose registry entry names its own
// `router`/`quoter` is quoted through those. See `v3Wiring`.
const V3_SMART_ROUTER = "0x13f4EA83D0bd40E75C8222255bc855a974568Dd4";
const V3_QUOTER_V2 = "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997";
const ROUTER_V3 = new Interface([
  "function factory() view returns (address)",
  "function WETH9() view returns (address)",
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);
const QUOTER_V3 = new Interface([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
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
 * Any verified deployment on this chain we can quote through on-chain — a V2 router, or a
 * V3 factory (whose SwapRouter02 is re-verified by `fetchV3Quote` on every call, so a
 * chain that has the factory but not the router refuses there with evidence rather than
 * here with a guess).
 *
 * The gate used to ask `dexRouterForChain`, which is V2-only, so a chain with a verified
 * V3 deployment and no V2 router — robinhood — was answered "no swap backend" and its
 * pools were never even discovered. This is the question that gate meant to ask.
 */
export function onchainQuoteBackend(chainKey: string): DexDeployment | null {
  return (
    dexesForChain(chainKey).find(
      (d) => Boolean(d.wrappedNative) && (d.version === "v3" || (d.version === "v2" && Boolean(d.spender)))
    ) ?? null
  );
}

/** The router, quoter and display name a V3 pool on this chain must be traded through. */
export interface V3Wiring {
  router: string;
  quoter: string;
  label: string;
}

/**
 * Which SwapRouter02/QuoterV2 to use for a V3 pool on this chain.
 *
 * A registry entry that names its own router wins: on X Layer Uniswap's router is at
 * 0x4f0c…9bca and the PancakeSwap router we default to is not deployed there at all, so
 * the default would fail router verification ("factory() mismatch") against a pool that is
 * perfectly tradeable. Entries that name nothing keep the PancakeSwap default, which is
 * what every other chain in the registry uses.
 */
export function v3Wiring(chainKey: string, factory: string): V3Wiring {
  const f = factory.toLowerCase();
  const dex = dexesForChain(chainKey).find(
    (d) => d.version === "v3" && d.factory.toLowerCase() === f
  );
  if (dex?.router && dex.quoter) {
    return { router: dex.router.toLowerCase(), quoter: dex.quoter.toLowerCase(), label: dex.dex };
  }
  // Lowercased like the registry branch, so callers never have to care which arm ran.
  return {
    router: V3_SMART_ROUTER.toLowerCase(),
    quoter: V3_QUOTER_V2.toLowerCase(),
    label: "pancakeswap-v3",
  };
}

/**
 * Which quote sources this run may use, in order.
 *
 * OpenSea first where the chain supports it: it routes across venues and is the only
 * source with USD figures attached. On-chain second — and *always* second rather than
 * never, because "this chain has a swap API" is not "this token has a route": a brand-new
 * token with a live verified pool used to be refused outright because OpenSea had no
 * route for it and the on-chain path was only reached when OpenSea was *unsupported*.
 */
export function quoteSources(
  osSupported: boolean,
  apiKey: string | null,
  backend: DexDeployment | null
): Array<"opensea" | "onchain"> {
  const out: Array<"opensea" | "onchain"> = [];
  if (osSupported && apiKey) out.push("opensea");
  if (backend) out.push("onchain");
  return out;
}

async function fetchV2Quote(
  router: string, factory: string, wrapped: string, pool: string | null,
  token: string, amountWei: bigint, wallet: string, slippageBps: number,
  urls: string[], deadlineSec: number, dexLabel: string
): Promise<SwapQuote> {
  const target = token.toLowerCase();
  const w = wrapped.toLowerCase();
  const [onFactory, onWrapped] = await Promise.all([
    ethCall(urls, router, ROUTER_V2.encodeFunctionData("factory"),
      (hex) => ROUTER_V2.decodeFunctionResult("factory", hex)[0].toLowerCase()),
    ethCall(urls, router, ROUTER_V2.encodeFunctionData("WETH"),
      (hex) => ROUTER_V2.decodeFunctionResult("WETH", hex)[0].toLowerCase()),
  ]);
  if (onFactory !== factory.toLowerCase() || onWrapped !== w) {
    throw new Error(
      `router verification failed: factory()=${onFactory}, WETH()=${onWrapped} — refusing to quote`
    );
  }
  const pair = pool ?? await ethCall(urls, factory, FACTORY_V2.encodeFunctionData("getPair", [w, target]),
    (hex) => FACTORY_V2.decodeFunctionResult("getPair", hex)[0].toLowerCase());
  if (pair === ZERO) throw new Error(`no direct native/${w.slice(0, 10)}… V2 pair for ${token} — refusing`);
  const [token0, reserves] = await Promise.all([
    ethCall(urls, pair, PAIR_V2.encodeFunctionData("token0"),
      (hex) => PAIR_V2.decodeFunctionResult("token0", hex)[0].toLowerCase()),
    ethCall(urls, pair, PAIR_V2.encodeFunctionData("getReserves"),
      (hex) => PAIR_V2.decodeFunctionResult("getReserves", hex)),
  ]);
  const reserveWrapped = token0 === w ? BigInt(reserves[0]) : BigInt(reserves[1]);
  const reserveToken = token0 === w ? BigInt(reserves[1]) : BigInt(reserves[0]);
  if (reserveWrapped <= 0n || reserveToken <= 0n) throw new Error("V2 pair has zero reserves — refusing");

  const amounts = await ethCall(urls, router,
    ROUTER_V2.encodeFunctionData("getAmountsOut", [amountWei, [w, target]]),
    (hex) => ROUTER_V2.decodeFunctionResult("getAmountsOut", hex)[0].map((x: any) => BigInt(x)));
  const expectedOut = amounts?.[1] ?? 0n;
  if (expectedOut <= 0n) throw new Error("router quoted zero output — refusing");

  // Independent constant-product cross-check (PancakeSwap V2: 0.25% fee) unless
  // the token declares a buy tax (a tax reduces output by more than 2%).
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
  const data = ROUTER_V2.encodeFunctionData("swapExactETHForTokens", [
    minOut, [w, target], wallet, deadline,
  ]);
  return {
    to: router.toLowerCase(),
    data,
    value: amountWei,
    gasLimit: null,
    expectedOut,
    minOut,
    priceImpact: priceImpactPct.toFixed(2),
    receivedUsd: null,
    sentUsd: null,
    costs: `${dexLabel}:0.25%`,
    refreshAfterMs: deadlineSec * 1000,
  };
}

async function fetchV3Quote(
  pool: DiscoveredPool, token: string, amountWei: bigint,
  wallet: string, slippageBps: number, urls: string[], deadlineSec: number,
  wiring: V3Wiring
): Promise<SwapQuote> {
  const router = wiring.router;
  const quoter = wiring.quoter;
  const fee = pool.fee;
  if (!fee) throw new Error("V3 pool has no confirmed fee tier — refusing");
  const w = pool.quote.toLowerCase();
  const target = token.toLowerCase();
  const [onFactory, onWrapped] = await Promise.all([
    ethCall(urls, router, ROUTER_V3.encodeFunctionData("factory"),
      (hex) => ROUTER_V3.decodeFunctionResult("factory", hex)[0].toLowerCase()),
    ethCall(urls, router, ROUTER_V3.encodeFunctionData("WETH9"),
      (hex) => ROUTER_V3.decodeFunctionResult("WETH9", hex)[0].toLowerCase()),
  ]);
  if (onFactory !== pool.factory.toLowerCase() || onWrapped !== w) {
    throw new Error(
      `V3 router verification failed: factory()=${onFactory}, WETH9()=${onWrapped} — refusing`
    );
  }
  const quoteExact = (amountIn: bigint): Promise<bigint> => ethCall(urls, quoter,
    QUOTER_V3.encodeFunctionData("quoteExactInputSingle", [{
      tokenIn: w, tokenOut: target, amountIn, fee, sqrtPriceLimitX96: 0n,
    }]),
    (hex) => BigInt(QUOTER_V3.decodeFunctionResult("quoteExactInputSingle", hex)[0]));

  const expectedOut = await quoteExact(amountWei);
  if (expectedOut <= 0n) throw new Error("V3 quoter returned zero output — refusing");
  // Independent spot estimate: scale a 1/1000-sized live quote instead of
  // hand-deriving sqrtPriceX96/decimals math.
  let priceImpact: string | null = null;
  const tinyIn = amountWei / 1000n;
  if (tinyIn > 0n) {
    try {
      const spotOut = await quoteExact(tinyIn) * 1000n;
      if (spotOut > expectedOut) priceImpact = (Number(spotOut - expectedOut) / Number(spotOut) * 100).toFixed(2);
    } catch (e) { swallow(e, "dex-quote.ts:quoteExact"); /* price impact stays unknown */ }
  }
  const minOut = expectedOut * BigInt(10_000 - slippageBps) / 10_000n;
  if (minOut <= 0n) throw new Error("min-out rounds to zero — refusing");
  const data = ROUTER_V3.encodeFunctionData("exactInputSingle", [{
    tokenIn: w, tokenOut: target, fee,
    recipient: wallet, amountIn: amountWei,
    amountOutMinimum: minOut, sqrtPriceLimitX96: 0n,
  }]);
  return {
    to: router.toLowerCase(),
    data,
    value: amountWei,
    gasLimit: null,
    expectedOut,
    minOut,
    priceImpact,
    receivedUsd: null,
    sentUsd: null,
    costs: `${wiring.label}:${(fee / 10000).toFixed(2)}%`,
    refreshAfterMs: deadlineSec * 1000,
  };
}

/**
 * Build a native -> ERC-20 buy quote from a runtime-verified pool.
 * With no `discovered` pool, keeps the original registry-only V2 behaviour.
 */
export async function fetchDexBuyQuote(
  chain: ChainProfile, token: string, amountWei: bigint,
  wallet: string, slippageBps: number, urls: string[],
  discovered?: DiscoveredPool | null, deadlineSec = 120
): Promise<SwapQuote> {
  if (discovered?.version === "v3") {
    return fetchV3Quote(
      discovered, token, amountWei, wallet, slippageBps, urls, deadlineSec,
      v3Wiring(chain.key, discovered.factory)
    );
  }
  const dex = dexRouterForChain(chain.key);
  if (!dex?.spender || !dex.wrappedNative) {
    throw new Error(`no verified V2 DEX router for ${chain.key}`);
  }
  return fetchV2Quote(
    dex.spender.toLowerCase(), dex.factory.toLowerCase(), dex.wrappedNative.toLowerCase(),
    discovered?.address ?? null, token, amountWei, wallet, slippageBps, urls, deadlineSec, dex.dex
  );
}
