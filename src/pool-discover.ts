// ── Generic, runtime-verified pool discovery for token buys ───────────────────
//
// OpenSea does not support swaps on BNB, and a token's liquidity may live in a
// pool we did not hardcode (notably Flap.sh launches: bonding-curve migrations
// and Pool Launch both seed V2 pools, with V3 / Uniswap V4 / PancakeSwap
// Infinity CL also possible). This module discovers candidate pools from
// authoritative on-chain sources and PROVES each one by reading its own
// token0/token1/factory and depth, so nothing is trusted from a label alone.
//
// Sources (all read-only):
//   1. Flap Bonding Curve Portal.getTokenV8Safe(token) -> status, pool, tax
//   2. Flap Pool Launch Portal.getLaunchToken(token)   -> pool, status, dexId
//   3. Flap Direct Tax Token.mainPool()
//   4. Verified factory getters in src/lp-dexes.ts (+ live-verified Uni V3)
// Unknown / V4 singleton pools are reported honestly, never guessed.

import { Interface } from "ethers";
import { dexesForChain } from "./lp-dexes";
import { rpcCall } from "./token-hot";
import { swallow } from "./swallow";

const rpc = (url: string, method: string, params: unknown[]) =>
  rpcCall<any>(url, method, params, CALL_TIMEOUT_MS);

const ZERO = "0x0000000000000000000000000000000000000000";
const CALL_TIMEOUT_MS = Math.min(10_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));

// Verified on BNB from docs.flap.sh/en/flap/v2/developers/deployed-contract-addresses
export const FLAP_CURVE_PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";
export const FLAP_POOL_PORTAL = "0x000042108465206185A077Edc3F3fd2b49060000";
const UNI_V3_FACTORY = "0x1F98431c8aD98523631AE4a59f267346ea31F984";

const V2_FACTORY = new Interface([
  "function getPair(address tokenA, address tokenB) view returns (address pair)",
]);
const V3_FACTORY = new Interface([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)",
  "function feeAmountTickSpacing(uint24 fee) view returns (int24)",
]);
const V2_PAIR = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function factory() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);
const V3_POOL = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function factory() view returns (address)",
  "function fee() view returns (uint24)",
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
]);
const FLAP_STATE = new Interface([
  "function getTokenV8Safe(address token) view returns (uint8 status, uint256 reserve, uint256 circulatingSupply, uint256 price, uint8 tokenVersion, uint256 r, uint256 h, uint256 k, uint256 dexSupplyThresh, address quoteTokenAddress, bool nativeToQuoteSwapEnabled, bytes32 extensionID, uint256 buyTaxRate, uint256 sellTaxRate, address pool, uint256 progress, uint8 lpFeeProfile, uint8 dexId)",
]);
const FLAP_LAUNCH = new Interface([
  "function getLaunchToken(address token) view returns (uint8 kind, uint8 tokenVersion, uint8 externalVenue, uint8 dexId, uint8 quoteTokenType, address quoteTokenAddress, uint8 status, uint256 circulatingSupply, uint256 pendingRemainder, address pool, uint8 poolType, bytes venueData, uint256 totalSupply)",
]);
const TOKEN_MAIN_POOL = new Interface([
  "function mainPool() view returns (address)",
]);

export interface DiscoveredPool {
  version: "v2" | "v3";
  address: string;
  factory: string;
  quote: string;
  fee?: number;
  /** V2 quote-side reserve, or V3 active liquidity as a rough depth proxy. */
  depth: bigint;
  source: string;
  buyTaxBps: number | null;
}

export interface PoolDiscovery {
  pools: DiscoveredPool[];
  notes: string[];
  /** True when a Flap/CL singleton PoolManager was found but cannot be routed yet. */
  clDetected: boolean;
}

async function call<T>(
  urls: string[], to: string, data: string, decode: (hex: string) => T
): Promise<T | null> {
  for (const url of urls.slice(0, 4)) {
    try {
      const raw = await rpc(url, "eth_call", [{ to, data }, "latest"]);
      if (typeof raw === "string" && raw !== "0x") return decode(raw);
    } catch (e) { swallow(e, "pool-discover.ts:call"); /* next endpoint */ }
  }
  return null;
}

/** Prove a candidate address is a live V2 or V3 pool quoting `wrapped`. */
async function verifyPool(
  candidate: string, wrapped: string, token: string, source: string, buyTaxBps: number | null,
  urls: string[], seen: Set<string>, out: DiscoveredPool[]
): Promise<boolean> {
  const addr = candidate.toLowerCase();
  if (addr === ZERO || seen.has(addr)) return false;
  seen.add(addr);
  const t0 = await call(urls, addr, V2_PAIR.encodeFunctionData("token0"),
    (h) => V2_PAIR.decodeFunctionResult("token0", h)[0].toLowerCase());
  const t1 = await call(urls, addr, V2_PAIR.encodeFunctionData("token1"),
    (h) => V2_PAIR.decodeFunctionResult("token1", h)[0].toLowerCase());
  if (!t0 || !t1 || !(t0 === wrapped || t1 === wrapped) || !(t0 === token || t1 === token)) return false;
  const factory = await call(urls, addr, V2_PAIR.encodeFunctionData("factory"),
    (h) => V2_PAIR.decodeFunctionResult("factory", h)[0].toLowerCase());
  if (!factory || factory === ZERO) return false;
  const v3Fee = await call(urls, addr, V3_POOL.encodeFunctionData("fee"),
    (h) => Number(V3_POOL.decodeFunctionResult("fee", h)[0]));
  if (v3Fee != null) {
    const liq = await call(urls, addr, V3_POOL.encodeFunctionData("liquidity"),
      (h) => BigInt(V3_POOL.decodeFunctionResult("liquidity", h)[0]));
    if (liq == null || liq <= 0n) return false;
    out.push({ version: "v3", address: addr, factory, quote: wrapped, fee: v3Fee, depth: liq, source, buyTaxBps });
    return true;
  }
  const reserves = await call(urls, addr, V2_PAIR.encodeFunctionData("getReserves"),
    (h) => V2_PAIR.decodeFunctionResult("getReserves", h));
  if (!reserves) return false;
  const reserveQuote = t0 === wrapped ? BigInt(reserves[0]) : BigInt(reserves[1]);
  const reserveToken = t0 === token ? BigInt(reserves[0]) : BigInt(reserves[1]);
  if (reserveQuote <= 0n || reserveToken <= 0n) return false;
  out.push({ version: "v2", address: addr, factory, quote: wrapped, depth: reserveQuote, source, buyTaxBps });
  return true;
}

/**
 * Discover and verify native-quoted V2/V3 pools for a token CA.
 * `wrapped` is the chain's wrapped native (e.g. WBNB), from the DEX registry.
 */
export async function discoverPools(
  token: string, chainKey: string, wrapped: string, urls: string[],
  onProgress?: (msg: string) => void
): Promise<PoolDiscovery> {
  const lower = token.toLowerCase();
  const w = wrapped.toLowerCase();
  const seen = new Set<string>();
  const pools: DiscoveredPool[] = [];
  const notes: string[] = [];
  let clDetected = false;
  let buyTaxBps: number | null = null;

  // 1. Flap Portals (BNB only — verified contract addresses).
  if (chainKey === "bnb") {
    const state = await call(urls, FLAP_CURVE_PORTAL,
      FLAP_STATE.encodeFunctionData("getTokenV8Safe", [lower]),
      (h) => FLAP_STATE.decodeFunctionResult("getTokenV8Safe", h));
    if (state) {
      const [status, , , , tokenVersion, , , , , quoteAddr, , , bTax, sTax, pool] = state;
      if (Number(status) !== 0) {
        buyTaxBps = Math.max(Number(bTax), Number(sTax));
        notes.push(`Flap bonding-curve state: status ${status}, version ${tokenVersion}, buy/sell tax ${bTax}/${sTax} bps`);
        if (Number(status) === 4 && pool && pool !== ZERO) {
          const ok = await verifyPool(pool, w, lower, "flap-bonding-curve", buyTaxBps, urls, seen, pools);
          if (!ok) { clDetected = true; notes.push(`Flap migrated pool ${pool} is not a native-quoted V2/V3 pool (likely V4 / Infinity CL — not routable yet)`); }
        } else if (Number(status) === 1) {
          notes.push("Flap token is still on its bonding curve (not migrated to a DEX pool yet)");
        }
      }
    }
    const launch = await call(urls, FLAP_POOL_PORTAL,
      FLAP_LAUNCH.encodeFunctionData("getLaunchToken", [lower]),
      (h) => FLAP_LAUNCH.decodeFunctionResult("getLaunchToken", h));
    if (launch) {
      const [kind, , , dexId, , quoteAddr, status, , , pool, poolType] = launch;
      notes.push(`Flap Pool Launch: kind ${kind}, dexId ${dexId}, status ${status}, poolType ${poolType}`);
      if (pool && pool !== ZERO) {
        const ok = await verifyPool(pool, w, lower, "flap-pool-launch", buyTaxBps, urls, seen, pools);
        if (!ok) clDetected = true;
      }
    }
    const mainPool = await call(urls, lower, TOKEN_MAIN_POOL.encodeFunctionData("mainPool"),
      (h) => TOKEN_MAIN_POOL.decodeFunctionResult("mainPool", h)[0]);
    if (mainPool) await verifyPool(mainPool, w, lower, "token.mainPool", buyTaxBps, urls, seen, pools);
  }

  // 2. Verified factory getters from the DEX registry.
  for (const dex of dexesForChain(chainKey)) {
    const factory = dex.factory.toLowerCase();
    const wrappedDex = dex.wrappedNative?.toLowerCase() ?? w;
    if (wrappedDex !== w) continue;
    if (dex.version === "v2") {
      const pair = await call(urls, factory, V2_FACTORY.encodeFunctionData("getPair", [w, lower]),
        (h) => V2_FACTORY.decodeFunctionResult("getPair", h)[0]);
      if (pair) await verifyPool(pair, w, lower, `${dex.dex}-factory`, buyTaxBps, urls, seen, pools);
    } else if (dex.version === "v3" && dex.feeTiers) {
      const tiers = Object.keys(dex.feeTiers).map(Number).sort((a, b) => a - b);
      const found = await Promise.all(tiers.map(async (fee) => {
        const p = await call(urls, factory, V3_FACTORY.encodeFunctionData("getPool", [w, lower, fee]),
          (h) => V3_FACTORY.decodeFunctionResult("getPool", h)[0]);
        return p ? { fee, p } : null;
      }));
      for (const f of found.filter(Boolean) as Array<{ fee: number; p: string }>) {
        const ok = await verifyPool(f.p, w, lower, `${dex.dex}-factory`, buyTaxBps, urls, seen, pools);
        if (ok) {
          const last = pools[pools.length - 1];
          if (last.address === f.p.toLowerCase()) last.fee = f.fee;
        }
      }
    }
  }

  // 3. Live-verified Uni V3 factory where deployed (additional V3 tiers).
  if (["ethereum", "base", "bnb", "robinhood"].includes(chainKey)) {
    const code = await call(urls, UNI_V3_FACTORY, V3_FACTORY.encodeFunctionData("feeAmountTickSpacing", [500]),
      (h) => V3_FACTORY.decodeFunctionResult("feeAmountTickSpacing", h)[0]);
    if (code != null) {
      for (const fee of [100, 500, 3000, 10000]) {
        const spacing = await call(urls, UNI_V3_FACTORY,
          V3_FACTORY.encodeFunctionData("feeAmountTickSpacing", [fee]),
          (h) => Number(V3_FACTORY.decodeFunctionResult("feeAmountTickSpacing", h)[0]));
        if (!spacing) continue;
        const p = await call(urls, UNI_V3_FACTORY, V3_FACTORY.encodeFunctionData("getPool", [w, lower, fee]),
          (h) => V3_FACTORY.decodeFunctionResult("getPool", h)[0]);
        if (p) {
          const ok = await verifyPool(p, w, lower, "uniswap-v3-factory", buyTaxBps, urls, seen, pools);
          if (ok) {
            const last = pools[pools.length - 1];
            if (last.address === p.toLowerCase()) last.fee = fee;
          }
        }
      }
    }
  }

  pools.sort((a, b) => (b.depth > a.depth ? 1 : b.depth < a.depth ? -1 : 0));
  for (const p of pools.slice(0, 5)) {
    onProgress?.(`  Pool: ${p.version.toUpperCase()} ${p.address}${p.fee ? ` (${(p.fee / 10000).toFixed(2)}%)` : ""} · ${p.source}`);
  }
  return { pools, notes, clDetected };
}
