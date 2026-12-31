// ── On-chain fallback for the thin-liquidity / high-volume sweep ───────────────
//
// OpenSea's indexed liquidity/volume/market-cap can be missing (notably on BNB)
// or occasionally malformed (we observed total_reserve_usd = 2.1e17 on a WETH
// pool). This module builds the same SweepRow from verified on-chain reads:
//   - candidates' pools from src/pool-discover.ts (V2/V3, proven token0/token1,
//     factory and reserves/liquidity) plus CL singleton pools where available
//   - USD conversion ONLY from a live-verified Chainlink native/USD feed, or an
//     explicit --native-usd override — never a fabricated price
//   - bounded, address-scoped Swap-log volume using src/log-caps.ts capability
//     partitioning; a window that cannot be fully covered stays `unknown`,
//     never 0
//   - market cap implied from the deepest pool's spot price × totalSupply(),
//     explicitly labelled as pool-implied (manipulable in thin pools)
//
// Read-only: never loads a wallet, never signs.

import { AbiCoder, Interface } from "ethers";
import type { ChainProfile } from "./chains";
import { deriveBlockRange } from "./hot-cli";
import {
  planLogPages, planLogSlices, fallbackUrlsFor, fetchLogsWithRetry,
} from "./log-caps";
import { discoverPools, type DiscoveredPool } from "./pool-discover";
import {
  rpcCall, CAPABILITY_SELECTORS,
} from "./token-hot";
import { SWAP_V2, SWAP_V3 } from "./lp-swap-volume";
import type { SweepRow } from "./volume-sweep";
import { swallow } from "./swallow";
import { ACTIVITY_WINDOWS, WINDOW_SECONDS as ALL_WINDOW_SECONDS } from "./windows";

// OpenSea's activity buckets and their seconds both come from src/windows.ts: the
// buckets are the API's vocabulary, and the numbers were a third copy of the same
// four values until this module stopped keeping one.
export const VOL_WINDOWS = ACTIVITY_WINDOWS;
export type VolWindow = typeof VOL_WINDOWS[number];
export const WINDOW_SECONDS = Object.fromEntries(
  ACTIVITY_WINDOWS.map((w) => [w, ALL_WINDOW_SECONDS[w]])
) as Record<VolWindow, number>;

/** Live-verified Chainlink native/USD feeds (decimals 8, latestRoundData checked). */
export const NATIVE_USD_FEEDS: Record<string, string> = {
  ethereum: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", // ETH / USD
  bnb: "0x0567F2323251f0Aab15c8dFb1967E4e8a7D42aeE",       // BNB / USD
  base: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70",      // ETH / USD
};

const FEED = new Interface([
  "function latestRoundData() view returns (uint80 roundId,int256 answer,uint256 startedAt,uint256 updatedAt,uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
]);
const TOKEN = new Interface([
  "function totalSupply() view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);
const V3_POOL = new Interface([
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)",
  "function liquidity() view returns (uint128)",
]);
const ZERO = "0x0000000000000000000000000000000000000000";
const CALL_TIMEOUT_MS = Math.min(10_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));
const MAX_PAGES_PER_WINDOW = 40;
const MAX_POOLS = 3;

export async function fetchNativeUsdPrice(
  chainKey: string, urls: string[], override?: number | null
): Promise<{ usd: number | null; source: string }> {
  if (override != null) return { usd: override, source: `--native-usd` };
  const feed = NATIVE_USD_FEEDS[chainKey];
  if (!feed) return { usd: null, source: "no verified native/USD feed" };
  for (const url of urls.slice(0, 4)) {
    try {
      const [roundRaw, decRaw] = await Promise.all([
        rpcCall<string>(url, "eth_call", [{ to: feed, data: FEED.encodeFunctionData("latestRoundData") }, "latest"], CALL_TIMEOUT_MS),
        rpcCall<string>(url, "eth_call", [{ to: feed, data: FEED.encodeFunctionData("decimals") }, "latest"], CALL_TIMEOUT_MS),
      ]);
      const round = FEED.decodeFunctionResult("latestRoundData", roundRaw);
      const dec = Number(FEED.decodeFunctionResult("decimals", decRaw)[0]);
      const answer = BigInt(round[1]);
      const updatedAt = Number(BigInt(round[3]));
      // A stale feed (> 24h old) is not a current USD anchor.
      if (answer <= 0n || updatedAt < Math.floor(Date.now() / 1000) - 86_400) continue;
      return { usd: Number(answer) / 10 ** dec, source: `Chainlink ${chainKey} native/USD` };
    } catch (e) { swallow(e, "onchain-sweep.ts:fetchNativeUsdPrice"); /* next endpoint */ }
  }
  return { usd: null, source: "native/USD feed unreadable" };
}

/** Native-denominated depth (in 1e18 native units) from a verified pool. */
export async function poolDepthNative(
  pool: DiscoveredPool, urls: string[], token: string, wrapped: string
): Promise<{ native: number; tokenRaw: bigint; priceTokenPerNative: number | null } | null> {
  if (pool.version === "v2") {
    const raw = await rpcCall<string>(urls[0], "eth_call", [{
      to: pool.address, data: new Interface(["function getReserves() view returns (uint112,uint112,uint32)"])
        .encodeFunctionData("getReserves"),
    }, "latest"], CALL_TIMEOUT_MS).catch(() => null);
    if (!raw || raw === "0x") return null;
    const r = AbiCoder.defaultAbiCoder().decode(["uint112", "uint112", "uint32"], raw);
    const t0IsWrapped = wrapped < token; // discoverPools proves {t0,t1} == {wrapped, token}
    const reserveWrapped = BigInt(t0IsWrapped ? r[0] : r[1]);
    const reserveToken = BigInt(t0IsWrapped ? r[1] : r[0]);
    if (reserveWrapped <= 0n || reserveToken <= 0n) return null;
    return {
      native: Number(reserveWrapped) / 1e18,
      tokenRaw: reserveToken,
      priceTokenPerNative: Number(reserveToken) / Number(reserveWrapped),
    };
  }
  // V3: active virtual amounts at the current sqrtPriceX96.
  const [slotRaw, liqRaw, t0Raw] = await Promise.all([
    rpcCall<string>(urls[0], "eth_call", [{ to: pool.address, data: V3_POOL.encodeFunctionData("slot0") }, "latest"], CALL_TIMEOUT_MS).catch(() => null),
    rpcCall<string>(urls[0], "eth_call", [{ to: pool.address, data: V3_POOL.encodeFunctionData("liquidity") }, "latest"], CALL_TIMEOUT_MS).catch(() => null),
    rpcCall<string>(urls[0], "eth_call", [{ to: pool.address, data: new Interface(["function token0() view returns (address)"]).encodeFunctionData("token0") }, "latest"], CALL_TIMEOUT_MS).catch(() => null),
  ]);
  if (!slotRaw || !liqRaw || !t0Raw || slotRaw === "0x" || liqRaw === "0x") return null;
  try {
    const slot = V3_POOL.decodeFunctionResult("slot0", slotRaw);
    const sqrtP = BigInt(slot[0]);
    const L = BigInt(V3_POOL.decodeFunctionResult("liquidity", liqRaw)[0]);
    if (sqrtP <= 0n || L <= 0n) return null;
    // Full-range virtual amounts at the active sqrtPriceX96 (Q64.96):
    // amount0 = L·2^96 / sqrtP, amount1 = L·sqrtP / 2^96.
    const Q96 = 1n << 96n;
    const amount0 = L * Q96 / sqrtP;
    const amount1 = L * sqrtP / Q96;
    const wrappedIs0 = "0x" + t0Raw.slice(-40).toLowerCase() === wrapped;
    const reserveWrapped = wrappedIs0 ? amount0 : amount1;
    const reserveToken = wrappedIs0 ? amount1 : amount0;
    if (reserveWrapped <= 0n || reserveToken <= 0n) return null;
    return {
      native: Number(reserveWrapped) / 1e18,
      tokenRaw: reserveToken,
      priceTokenPerNative: Number(reserveToken) / Number(reserveWrapped),
    };
  } catch (e) { swallow(e, "onchain-sweep.ts:token0"); return null; }
}

interface WindowRange { from: number; to: number; complete: boolean; detail: string }

async function readSwapVolumeNative(
  urls: string[], pool: DiscoveredPool, wrappedIs0: boolean, range: WindowRange
): Promise<{ native: number; swaps: number; complete: boolean; detail: string }> {
  const topic = pool.version === "v2" ? SWAP_V2 : SWAP_V3;
  const coder = AbiCoder.defaultAbiCoder();
  const types = pool.version === "v2"
    ? ["uint256", "uint256", "uint256", "uint256"]
    : ["int256", "int256", "uint160", "uint128", "int24"];
  const call = (url: string, from: number, to: number, topics: (string | null)[]) =>
    rpcCall<any[]>(url, "eth_getLogs", [{
      address: pool.address,
      fromBlock: `0x${from.toString(16)}`,
      toBlock: `0x${to.toString(16)}`,
      topics,
    }], CALL_TIMEOUT_MS);
  let plan;
  try {
    plan = await planLogPages({
      urls, toBlock: range.to, topics: [topic], witnessTopics: [topic],
      call,
      blockNumber: (u) => rpcCall<string>(u, "eth_blockNumber", [], CALL_TIMEOUT_MS).then((h) => Number(BigInt(h))),
      hardCap: 2000, smallSpan: 10,
    });
  } catch (e: any) {
    return { native: 0, swaps: 0, complete: false, detail: `log probe failed: ${e?.message ?? e}` };
  }
  const slices = planLogSlices(plan, range.from, range.to, MAX_PAGES_PER_WINDOW);
  if (!slices) {
    return { native: 0, swaps: 0, complete: false, detail: `window exceeds ${MAX_PAGES_PER_WINDOW} bounded pages` };
  }
  let quoteSum = 0n, swaps = 0;
  for (const s of slices) {
    const span = s.to - s.from + 1;
    const retries = [s.url, ...fallbackUrlsFor(plan, span).filter((u) => u !== s.url)];
    const res = await fetchLogsWithRetry(retries, s.from, s.to, [topic], call);
    if (!res.logs) {
      return { native: 0, swaps: 0, complete: false, detail: `log page failed: ${res.error ?? "unknown"}` };
    }
    for (const l of res.logs) {
      try {
        const d = coder.decode(types, l.data);
        if (pool.version === "v2") {
          // V2 Swap data: amount0In, amount1In, amount0Out, amount1Out.
          quoteSum += wrappedIs0 ? BigInt(d[0]) + BigInt(d[2]) : BigInt(d[1]) + BigInt(d[3]);
        } else {
          // V3 Swap data starts with signed int256 delta0, delta1.
          const a = BigInt(wrappedIs0 ? d[0] : d[1]);
          quoteSum += a < 0n ? -a : a;
        }
        swaps++;
      } catch (e) { swallow(e, "onchain-sweep.ts:call"); /* ignore malformed log */ }
    }
  }
  // Both sides of every swap are counted; halve to approximate one-sided volume.
  const native = Number(quoteSum) / 2 / 1e18;
  return { native, swaps, complete: true, detail: `${swaps} pool swap(s)` };
}

export interface OnchainSweepExtras {
  source: "onchain";
  warnings: string[];
  nativeVolumes: Record<VolWindow, number | null>;
  liquidityNative: number | null;
  nativeUsd: number | null;
  nativeUsdSource: string;
  impliedTokenUsd: number | null;
}

export async function buildOnchainSweepRow(
  chain: ChainProfile, address: string, urls: string[],
  nativeUsdOverride?: number | null
): Promise<SweepRow & OnchainSweepExtras> {
  const warnings: string[] = [];
  const emptyVolumes = {} as Record<VolWindow, number | null>;
  const emptyPcts = {} as Record<VolWindow, number | null>;
  const emptyNative = {} as Record<VolWindow, number | null>;
  for (const w of VOL_WINDOWS) { emptyVolumes[w] = null; emptyPcts[w] = null; emptyNative[w] = null; }
  const base: SweepRow & OnchainSweepExtras = {
    chain: chain.key, address, symbol: null, status: null,
    marketCapUsd: null, liquidityUsd: null, liquidityMcapPct: null,
    volumes: emptyVolumes, volumeMcapPcts: emptyPcts, vol24hToLiq: null,
    unknownData: true, source: "onchain", warnings,
    nativeVolumes: emptyNative, liquidityNative: null,
    nativeUsd: null, nativeUsdSource: "", impliedTokenUsd: null,
  };
  if (!urls.length) { warnings.push("no RPC configured"); return base; }

  const wrapped = (await import("./lp-dexes")).dexesForChain(chain.key)
    .find((d) => d.wrappedNative)?.wrappedNative?.toLowerCase() ?? "";
  if (!wrapped) { warnings.push("no verified wrapped-native address for chain"); return base; }

  const [supplyRaw, decRaw, symRaw] = await Promise.all([
    rpcCall<string>(urls[0], "eth_call", [{ to: address, data: TOKEN.encodeFunctionData("totalSupply") }, "latest"], CALL_TIMEOUT_MS).catch(() => null),
    rpcCall<string>(urls[0], "eth_call", [{ to: address, data: TOKEN.encodeFunctionData("decimals") }, "latest"], CALL_TIMEOUT_MS).catch(() => null),
    rpcCall<string>(urls[0], "eth_call", [{ to: address, data: TOKEN.encodeFunctionData("symbol") }, "latest"], CALL_TIMEOUT_MS).catch(() => null),
  ]);
  let supply = 0n, decimals = 18;
  try { if (supplyRaw && supplyRaw !== "0x") supply = BigInt(supplyRaw); } catch (e) { swallow(e, "onchain-sweep.ts:wrapped");}
  try { if (decRaw && decRaw !== "0x") decimals = Number(TOKEN.decodeFunctionResult("decimals", decRaw)[0]); } catch (e) { swallow(e, "onchain-sweep.ts:wrapped");}
  try { if (symRaw && symRaw !== "0x") base.symbol = String(TOKEN.decodeFunctionResult("symbol", symRaw)[0]).slice(0, 12); } catch (e) { swallow(e, "onchain-sweep.ts:wrapped");}

  const native = await fetchNativeUsdPrice(chain.key, urls, nativeUsdOverride);
  base.nativeUsd = native.usd;
  base.nativeUsdSource = native.source;
  if (native.usd == null) warnings.push("USD anchor unknown — showing native-unit figures, USD fields stay unknown");

  // Capability flags as an on-chain substitute for OpenSea status.
  const code = await rpcCall<string>(urls[0], "eth_getCode", [address, "latest"], CALL_TIMEOUT_MS).catch(() => "0x");
  const flags = Object.entries(CAPABILITY_SELECTORS)
    .filter(([, sel]) => code.toLowerCase().includes(sel.slice(2)))
    .map(([name]) => `warn:${name}-selector`);
  if (flags.length) { warnings.push(...flags); base.status = "ONCHAIN_WARN"; }
  else base.status = "ONCHAIN";

  const discovery = await discoverPools(address, chain.key, wrapped, urls).catch(() => null);
  // Compare V2 reserves and V3 virtual liquidity on the same native-unit scale,
  // then inspect the deepest pools (not the first two from discovery order).
  const allPools = (discovery?.pools ?? []).slice(0, 8);
  if (!allPools.length) { warnings.push("no verified native-quoted V2/V3 pool found"); return base; }
  const measured = await Promise.all(allPools.map(async (p) => ({
    pool: p, depth: await poolDepthNative(p, urls, address, wrapped),
  })));
  const ranked = measured.filter((m) => m.depth != null)
    .sort((a, b) => b.depth!.native - a.depth!.native);
  if (!ranked.length) { warnings.push("could not read pool reserves/liquidity"); return base; }
  const pools = ranked.slice(0, MAX_POOLS).map((m) => m.pool);
  const best = ranked[0].depth!;
  base.liquidityNative = best.native;
  if (native.usd != null) base.liquidityUsd = best.native * native.usd;
  const impliedPrice = best.native > 0 && best.tokenRaw > 0n
    ? (best.native * native.usd!) / (Number(best.tokenRaw) / 10 ** decimals) : null;
  base.impliedTokenUsd = native.usd != null ? impliedPrice : null;
  if (supply > 0n && impliedPrice != null) {
    base.marketCapUsd = impliedPrice * Number(supply) / 10 ** decimals;
    if (base.marketCapUsd > 0) base.liquidityMcapPct = (base.liquidityUsd! / base.marketCapUsd) * 100;
  }
  warnings.push(`price & mcap implied from ${pools[0].version} pool spot (thin pools are manipulable)`);

  // Bounded, capability-partitioned Swap-log volume per requested window.
  const ranges = new Map<VolWindow, WindowRange>();
  for (const w of VOL_WINDOWS) {
    try {
      const d = await deriveBlockRange(urls, WINDOW_SECONDS[w]);
      ranges.set(w, {
        from: d.from, to: d.to, complete: d.timestampsKnown,
        detail: d.timestampsKnown ? `${d.to - d.from + 1} block(s)` : "timestamps unreadable",
      });
    } catch (e: any) {
      ranges.set(w, { from: 0, to: 0, complete: false, detail: e?.message ?? "head unknown" });
    }
  }
  const wrappedIs0 = wrapped < address;
  for (const w of VOL_WINDOWS) {
    const range = ranges.get(w)!;
    if (!range.complete) { warnings.push(`${w}: unknown (${range.detail})`); continue; }
    let totalNative = 0, swaps = 0, complete = true, detail = "";
    for (const p of pools) {
      const v = await readSwapVolumeNative(urls, p, wrappedIs0, range);
      if (!v.complete) { complete = false; detail = v.detail; break; }
      totalNative += v.native;
      swaps += v.swaps;
    }
    if (!complete) { warnings.push(`${w}: unknown (${detail})`); continue; }
    base.nativeVolumes[w] = totalNative;
    if (native.usd != null) base.volumes[w] = totalNative * native.usd;
    if (native.usd != null && base.marketCapUsd != null && base.marketCapUsd > 0) {
      base.volumeMcapPcts[w] = (base.volumes[w]! / base.marketCapUsd) * 100;
    }
  }
  if (base.liquidityUsd != null && base.liquidityUsd > 0 && base.volumes["24h"] != null) {
    base.vol24hToLiq = base.volumes["24h"]! / base.liquidityUsd;
  }
  base.unknownData = base.liquidityMcapPct == null && !VOL_WINDOWS.some((w) => base.volumeMcapPcts[w] != null);
  return base;
}
