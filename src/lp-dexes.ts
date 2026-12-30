// ── Verified DEX deployments for --lp-create ─────────────────────────────────
//
// Every address below was verified LIVE on its chain's RPC (eth_chainId +
// eth_getCode + selector / feeAmountTickSpacing / getPair / factory() checks)
// before being recorded here. Never invent a factory for a chain: where no
// verified deployment exists (arc, ink, soneium, longyu, xlayer, and the V3 position
// manager on robinhood), --lp-create refuses and requires an explicit
// --factory / --version / --npm (or --router), still verified at runtime.

import { id } from "ethers";

export type LpVersion = "v2" | "v3" | "v4";

/** Canonical pool-type tag. `--pool-type` is an alias for `--version`. */
export function parsePoolType(raw: string | null | undefined): LpVersion | null {
  const t = (raw ?? "").trim().toLowerCase();
  if (t === "v2" || t === "v3" || t === "v4") return t;
  if (t === "v4-cl" || t === "v4-infinity" || t === "infinity-cl" || t === "cl") return "v4";
  return null;
}

export function poolTypeLabel(v: LpVersion): string {
  return v === "v4" ? "v4 (Infinity CL)" : v;
}

export interface DexDeployment {
  chain: string;
  dex: string;
  version: LpVersion;
  /** V2/V3 factory; V4 singleton CL PoolManager. */
  factory: string;
  /** V3 NonfungiblePositionManager, V2 Router, or V4 CL PositionManager. */
  spender: string | null;
  /** Verified factory-enabled fee tiers (pips -> tickSpacing) where read. */
  feeTiers?: Record<number, number>;
  /** V4 CL Quoter (only where live-verified). */
  quoter?: string | null;
  /** V4 singleton Vault (only where live-verified). */
  vault?: string | null;
  wrappedNative: string;
}

export const SELECTORS = {
  createPair: id("createPair(address,address)").slice(0, 10),
  createPool: id("createPool(address,address,uint24)").slice(0, 10),
  getPair: id("getPair(address,address)").slice(0, 10),
  getPool: id("getPool(address,address,uint24)").slice(0, 10),
  feeAmountTickSpacing: id("feeAmountTickSpacing(uint24)").slice(0, 10),
  factory: id("factory()").slice(0, 10),
  initialize: id("initialize(uint160)").slice(0, 10),
  addLiquidity: id("addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256)").slice(0, 10),
  npmMint: id("mint((address,address,uint24,int24,int24,uint256,uint256,uint256,uint256,address,uint256))").slice(0, 10),
  allowance: id("allowance(address,address)").slice(0, 10),
  approve: id("approve(address,uint256)").slice(0, 10),
  pairCreated: id("PairCreated(address,address,address,uint256)"),
  poolCreated: id("PoolCreated(address,address,uint24,int24,address)"),
  // V4 / PancakeSwap Infinity CL singleton selectors (live-verified on BNB).
  initializePool: id("initializePool((address,address,address,address,uint24,bytes32),uint160)").slice(0, 10),
  modifyLiquidities: id("modifyLiquidities(bytes,uint256)").slice(0, 10),
  poolIdToPoolKey: id("poolIdToPoolKey(bytes32)").slice(0, 10),
  clPoolManager: id("clPoolManager()").slice(0, 10),
  quoterPoolManager: id("poolManager()").slice(0, 10),
  permit2: id("permit2()").slice(0, 10),
  getSlot0: id("getSlot0(bytes32)").slice(0, 10),
  getLiquidity: id("getLiquidity(bytes32)").slice(0, 10),
};

const WETH_ETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const WETH_BASE = "0x4200000000000000000000000000000000000006";
const WETH_RH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
// PancakeSwap V3 NonfungiblePositionManager — verified on ethereum/base/bnb/
// robinhood: bytecode contains mint(...), factory() = cake-v3 factory,
// WETH9() = chain's wrapped native. (0x427bF5b3… is a different 1891-byte
// proxy that reverts on both calls and does NOT expose mint.)
const CAKE_V3_NPM = "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364";

export const VERIFIED_DEXES: readonly DexDeployment[] = [
  // Ethereum — live: uni-v3 tiers 100:1, 500:10, 3000:60, 10000:200;
  // cake-v3 tiers 100:1, 500:10, 2500:50, 10000:200 (3000 NOT enabled).
  {
    chain: "ethereum", dex: "uniswap-v3", version: "v3",
    factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
    spender: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88",
    feeTiers: { 100: 1, 500: 10, 3000: 60, 10000: 200 },
    wrappedNative: WETH_ETH,
  },
  {
    chain: "ethereum", dex: "pancakeswap-v3", version: "v3",
    factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
    spender: CAKE_V3_NPM,
    feeTiers: { 100: 1, 500: 10, 2500: 50, 10000: 200 },
    wrappedNative: WETH_ETH,
  },
  {
    chain: "ethereum", dex: "uniswap-v2", version: "v2",
    factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f",
    spender: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D",
    feeTiers: { 3000: 0 },
    wrappedNative: WETH_ETH,
  },
  // Base
  {
    chain: "base", dex: "pancakeswap-v3", version: "v3",
    factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
    spender: CAKE_V3_NPM,
    feeTiers: { 100: 1, 500: 10, 2500: 50, 10000: 200 },
    wrappedNative: WETH_BASE,
  },
  {
    // Base router's factory() returns 0x8909dc15…, not 0x5C69bEe7…
    chain: "base", dex: "uniswap-v2", version: "v2",
    factory: "0x8909dc15e40173ff4699343b6eb8132c65e18ec6",
    spender: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372ad24",
    feeTiers: { 3000: 0 },
    wrappedNative: WETH_BASE,
  },
  // BNB Chain
  {
    chain: "bnb", dex: "pancakeswap-v3", version: "v3",
    factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
    spender: CAKE_V3_NPM,
    feeTiers: { 100: 1, 500: 10, 2500: 50, 10000: 200 },
    wrappedNative: WBNB,
  },
  {
    chain: "bnb", dex: "pancakeswap-v2", version: "v2",
    factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73",
    spender: "0x10ED43C718714eb63d5aA57B78B54704E256024E",
    feeTiers: { 3000: 0 },
    wrappedNative: WBNB,
  },
  // Robinhood Chain — factory, tiers and the V3 position manager all verified
  // live (factory() on the NPM matches the factory above).
  {
    chain: "robinhood", dex: "pancakeswap-v3", version: "v3",
    factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
    spender: CAKE_V3_NPM,
    feeTiers: { 100: 1, 500: 10, 2500: 50, 10000: 200 },
    wrappedNative: WETH_RH,
  },
  // PancakeSwap Infinity CL (V4-style singleton) on BNB Chain — verified live:
  // CLPoolManager.poolIdToPoolKey/getSlot0/getLiquidity, CLPositionManager
  // initializePool/modifyLiquidities/poolKeys/permit2, CLQuoter.poolManager.
  // Listed last so --lp-create's default without --dex/--version stays V3.
  {
    chain: "bnb", dex: "pancakeswap-infinity-cl", version: "v4",
    factory: "0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b",
    spender: "0x55f4c8abA71A1e923edC303eb4fEfF14608cC226",
    quoter: "0xd0737C9762912dD34c3271197E362Aa736Df0926",
    vault: "0x238a358808379702088667322f80aC48bAd5e6c4",
    wrappedNative: WBNB,
  },
];

export function dexesForChain(chain: string): readonly DexDeployment[] {
  return VERIFIED_DEXES.filter((d) => d.chain === chain);
}

export function resolveDex(opts: {
  chain: string;
  dex?: string | null;
  version?: LpVersion | null;
  factory?: string | null;
  spender?: string | null;
}): DexDeployment | null {
  if (opts.factory) {
    if (!opts.version) return null; // caller reports why
    return {
      chain: opts.chain,
      dex: opts.dex ?? `custom-${opts.version}`,
      version: opts.version,
      factory: opts.factory,
      spender: opts.spender ?? null,
      wrappedNative: "",
    };
  }
  let list = dexesForChain(opts.chain);
  if (opts.dex) list = list.filter((d) => d.dex === opts.dex);
  if (opts.version) list = list.filter((d) => d.version === opts.version);
  if (opts.spender) {
    const withSpender = list.find((d) => d.spender?.toLowerCase() === opts.spender!.toLowerCase());
    if (withSpender) return withSpender;
    return list.length ? { ...list[0], spender: opts.spender } : null;
  }
  return list[0] ?? null;
}
