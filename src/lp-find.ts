// ── Find liquidity pools for a token CA (on-chain, no API key) ────────────────
//
// Two complementary on-chain signals, both against live-verified factories
// from src/lp-dexes.ts:
//   1. Deterministic factory getters: getPair(token, quote) for V2 and
//      getPool(token, quote, fee) for V3, batched in ONE Multicall3 call over
//      wrapped-native + known stable quote tokens x enabled fee tiers.
//   2. Bounded PairCreated / PoolCreated eth_getLogs filtered by the token
//      CA in topic1 OR topic2 — finds pools paired with ANY token, including
//      ones no quote list would have guessed. Window-capped and reported as
//      `partial` when truncated; never presented as a complete history.
//
// A non-zero getter result or creation log is cryptographic on-chain proof of
// a pool. Quote addresses are merely probes, never fabricated pools.

import { AbiCoder, Interface } from "ethers";
import type { ChainProfile } from "./chains";
import { VERIFIED_DEXES, SELECTORS, type DexDeployment } from "./lp-dexes";
import { mcAggregate, hexNum, type CallSpec } from "./lp-multicall";
import { rpcCall } from "./token-hot";
import { WRAPPED_NATIVE_TOKENS } from "./site-scanner";
import { swallow } from "./swallow";

const ZERO = "0x" + "0".repeat(40);
const CHUNK_BLOCKS = 2000;
const MAX_LOG_CHUNKS = 25;
const CALL_TIMEOUT_MS = Math.min(10_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));
const LOG_TIMEOUT_MS = Math.max(20_000, Number(process.env.RPC_TIMEOUT_MS || 10_000));

const FACTORY = new Interface([
  "function getPair(address,address) view returns (address)",
  "function getPool(address,address,uint24) view returns (address)",
]);
const POOL = new Interface([
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);

// Probe candidates only. Their validity is proven on-chain by getPair/getPool
// returning a non-zero pool address; no pool is ever assumed to exist.
export const VERIFIED_STABLES: Readonly<Record<string, readonly string[]>> = {
  ethereum: [
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC
    "0xdac17f958d2ee523a2206206994597c13d831ec7", // USDT
    "0x6b175474e89094c44da98b954eedeac495271d0f", // DAI
  ],
  base: [
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", // USDC
  ],
  bnb: [
    "0x55d398326f99059ff775485246999027b3197955", // USDT
    "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", // USDC
    "0xe9e7cea3dedca5984780bafc599bd69add087d56", // BUSD
  ],
};

export interface PoolCandidate {
  address: string;
  version: "v2" | "v3";
  dex: string;
  feePips: number | null;
  sources: string[];
  /** On-chain depth ordering signal (V2 reserve0*reserve1, V3 active liquidity). Not USD. */
  depthScore: number | null;
  /** Pool's ERC-20 sides, read on-chain when available. */
  token0?: string;
  token1?: string;
}

export interface FindPoolsResult {
  pools: PoolCandidate[];
  coverage: string;
  partial: boolean;
  detail: string;
  probes: number;
  scannedBlocks: number;
}

const padWord = (addr: string) => "0x" + addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
/** Accept both a decoded 20-byte address and a raw 32-byte ABI word. */
const wordAddr = (word: unknown): string | null => {
  if (typeof word !== "string") return null;
  if (/^0x[0-9a-f]{40}$/i.test(word)) return word.toLowerCase();
  if (/^0x[0-9a-f]{64}$/i.test(word)) return "0x" + word.slice(-40).toLowerCase();
  return null;
};

function quoteTokensFor(chain: ChainProfile): string[] {
  const wrapped = WRAPPED_NATIVE_TOKENS[chain.key]?.map((a) => a.toLowerCase()) ?? [];
  return [...new Set([...wrapped, ...(VERIFIED_STABLES[chain.key] ?? [])])];
}

function dexesFor(chainKey: string): DexDeployment[] {
  const seen = new Set<string>();
  return VERIFIED_DEXES.filter((d) => {
    const k = `${d.factory}:${d.version}`;
    // V4 / Infinity CL uses a singleton PoolManager with no getPair/getPool
    // and no ERC-20 LP token; handled by src/lp-v4.ts instead.
    if (d.chain !== chainKey || d.version === "v4" || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Deterministic factory getter probes in one Multicall3 call. */
async function probeFactoryGetters(
  token: string, chain: ChainProfile, urls: string[], dexes: DexDeployment[]
): Promise<{ found: Map<string, PoolCandidate>; specs: CallSpec[]; coverage: string }> {
  const quotes = quoteTokensFor(chain);
  const specs: CallSpec[] = [];
  const meta = new Map<string, { dex: string; version: "v2" | "v3"; feePips: number | null }>();
  for (const d of dexes) {
    const version = d.version as "v2" | "v3";
    const fees = d.version === "v3" ? Object.keys(d.feeTiers ?? {}).map(Number).filter((n) => (d.feeTiers?.[n] ?? 0) > 0) : [0];
    for (const quote of quotes) {
      if (quote === token) continue;
      for (const fee of fees) {
        const key = `${d.factory}:${quote}:${fee}`;
        const isV3 = d.version === "v3";
        const fn = isV3 ? "getPool" : "getPair";
        const args = isV3 ? [token, quote, fee] : [token, quote];
        specs.push({ key, to: d.factory, iface: FACTORY, fn, args });
        meta.set(key, { dex: d.dex, version, feePips: isV3 ? fee : 3000 });
      }
    }
  }
  const agg = await mcAggregate(urls, specs, CALL_TIMEOUT_MS);
  const found = new Map<string, PoolCandidate>();
  for (const [key, out] of Object.entries(agg.reads)) {
    const addr = wordAddr(out[0]);
    if (!addr || addr === ZERO) continue;
    const m = meta.get(key)!;
    const existing = found.get(addr);
    if (existing) { if (!existing.sources.includes("factory-getter")) existing.sources.push("factory-getter"); }
    else found.set(addr, {
      address: addr, version: m.version, dex: m.dex, feePips: m.feePips,
      sources: ["factory-getter"], depthScore: null,
    });
  }
  return { found, specs, coverage: agg.coverage };
}

/** Bounded PairCreated / PoolCreated log scan with the token in topic1 or topic2. */
async function probeFactoryLogs(
  token: string, urls: string[], dexes: DexDeployment[], scanBlocks: number
): Promise<{ found: Map<string, PoolCandidate>; partial: boolean; scannedBlocks: number; detail: string }> {
  const found = new Map<string, PoolCandidate>();
  const word = padWord(token);
  const factories = [...new Map(dexes.map((d) => [`${d.factory}:${d.version}`, d])).values()];
  let head: number;
  try {
    head = hexNum(await rpcCall<string>(urls[0], "eth_blockNumber", [], CALL_TIMEOUT_MS)) ?? -1;
  } catch (e) {
    swallow(e, "lp-find.ts:probeFactoryLogs");
    return { found, partial: true, scannedBlocks: 0, detail: "eth_blockNumber unreadable — creation logs skipped" };
  }
  if (head < 0) return { found, partial: true, scannedBlocks: 0, detail: "eth_blockNumber unreadable" };
  const wanted = Math.min(scanBlocks, MAX_LOG_CHUNKS * CHUNK_BLOCKS);
  const from = Math.max(0, head - wanted + 1);
  const chunks = Math.ceil((head - from + 1) / CHUNK_BLOCKS);
  const coder = AbiCoder.defaultAbiCoder();
  let failed = 0;
  let scanned = 0;
  for (let start = from; start <= head; start += CHUNK_BLOCKS) {
    const end = Math.min(head, start + CHUNK_BLOCKS - 1);
    const batch = factories.flatMap((d) => {
      const topic = d.version === "v3" ? SELECTORS.poolCreated : SELECTORS.pairCreated;
      return [
        { jsonrpc: "2.0", id: factories.indexOf(d) * 4 + (d.version === "v3" ? 2 : 0),
          method: "eth_getLogs", params: [{ address: d.factory, fromBlock: `0x${start.toString(16)}`,
            toBlock: `0x${end.toString(16)}`, topics: [topic, word] }] },
        { jsonrpc: "2.0", id: factories.indexOf(d) * 4 + (d.version === "v3" ? 3 : 1),
          method: "eth_getLogs", params: [{ address: d.factory, fromBlock: `0x${start.toString(16)}`,
            toBlock: `0x${end.toString(16)}`, topics: [topic, null, word] }] },
      ];
    });
    let replies: any[] | null = null;
    for (const url of urls.slice(0, 4)) {
      try {
        const res = await fetch(
          url.startsWith("wss://") ? `https://${url.slice(5)}`
            : url.startsWith("ws://") ? `http://${url.slice(4)}` : url,
          { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify(batch), signal: AbortSignal.timeout(LOG_TIMEOUT_MS) }
        );
        if (res.ok) {
          const j: any = await res.json();
          if (Array.isArray(j)) { replies = j; break; }
        }
      } catch (e) { swallow(e, "lp-find.ts:probeFactoryLogs");}
    }
    if (!replies) { failed++; continue; }
    scanned += end - start + 1;
    for (const r of replies) {
      if (!Array.isArray(r.result)) continue;
      // Use log.address to identify the factory (topic0 alone cannot tell which
      // of the two filters produced this log).
      for (const l of r.result) {
        const dep = factories.find((d) => d.factory.toLowerCase() === String(l.address ?? "").toLowerCase());
        if (!dep) continue;
        try {
          const dec = dep.version === "v3"
            ? coder.decode(["int24", "address"], l.data)
            : coder.decode(["address", "uint256"], l.data);
          const addr = String(dep.version === "v3" ? dec[1] : dec[0]).toLowerCase();
          if (!/^0x[0-9a-f]{40}$/.test(addr) || addr === ZERO) continue;
          const feePips = dep.version === "v3"
            ? Number(BigInt(l.topics[3] ?? "0x0")) : 3000;
          const existing = found.get(addr);
          if (existing) { if (!existing.sources.includes("factory-log")) existing.sources.push("factory-log"); }
          else found.set(addr, {
            address: addr, version: dep.version as "v2" | "v3", dex: dep.dex, feePips,
            sources: ["factory-log"], depthScore: null,
          });
        } catch (e) { swallow(e, "lp-find.ts:probeFactoryLogs");}
      }
    }
  }
  const partial = failed > 0 || scanBlocks > MAX_LOG_CHUNKS * CHUNK_BLOCKS;
  return {
    found, partial, scannedBlocks: scanned,
    detail: `scanned ${scanned} block(s) (${chunks} pages${failed ? `, ${failed} failed` : ""})` +
      (scanBlocks > MAX_LOG_CHUNKS * CHUNK_BLOCKS ? " — requested window exceeded cap, partial" : ""),
  };
}

/** Rank discovered pools by on-chain depth signal (not USD). */
async function rankByDepth(
  found: Map<string, PoolCandidate>, urls: string[]
): Promise<string> {
  const specs: CallSpec[] = [];
  for (const c of found.values()) {
    specs.push({ key: `${c.address}:reserves`, to: c.address, iface: POOL, fn: "getReserves" });
    specs.push({ key: `${c.address}:liquidity`, to: c.address, iface: POOL, fn: "liquidity" });
    specs.push({ key: `${c.address}:token0`, to: c.address, iface: POOL, fn: "token0" });
    specs.push({ key: `${c.address}:token1`, to: c.address, iface: POOL, fn: "token1" });
  }
  const agg = await mcAggregate(urls, specs, CALL_TIMEOUT_MS);
  for (const c of found.values()) {
    for (const side of ["token0", "token1"] as const) {
      const raw = agg.reads[`${c.address}:${side}`]?.[0];
      const addr = typeof raw === "string" ? wordAddr(raw) : null;
      if (addr && addr !== ZERO) c[side] = addr;
    }
    const r = agg.reads[`${c.address}:reserves`];
    const l = agg.reads[`${c.address}:liquidity`];
    if (c.version === "v2" && r) {
      try { c.depthScore = Number(BigInt(r[0]) * BigInt(r[1])); } catch (e) { swallow(e, "lp-find.ts:rankByDepth");}
    } else if (l) {
      try { c.depthScore = Number(BigInt(l[0])); } catch (e) { swallow(e, "lp-find.ts:rankByDepth");}
    }
  }
  return agg.coverage;
}

export async function findTokenPools(
  token: string, chain: ChainProfile, urls: string[], opts: { scanBlocks?: number } = {}
): Promise<FindPoolsResult> {
  const dexes = dexesFor(chain.key);
  if (!dexes.length || !urls.length) {
    return { pools: [], coverage: `0/${urls.length} answered`, partial: true,
      detail: `no verified DEX factories recorded for ${chain.key} — pass --lp-inspect <pool> directly`,
      probes: 0, scannedBlocks: 0 };
  }
  const getter = await probeFactoryGetters(token, chain, urls, dexes);
  const logs = await probeFactoryLogs(token, urls, dexes, opts.scanBlocks ?? 50_000);
  const merged = new Map<string, PoolCandidate>(getter.found);
  for (const [addr, c] of logs.found) {
    const existing = merged.get(addr);
    if (existing) {
      for (const s of c.sources) if (!existing.sources.includes(s)) existing.sources.push(s);
    } else merged.set(addr, c);
  }
  const depthCoverage = merged.size ? await rankByDepth(merged, urls) : "0 answered";
  const pools = [...merged.values()].sort((a, b) => (b.depthScore ?? -1) - (a.depthScore ?? -1));
  return {
    pools,
    coverage: `getters ${getter.coverage}; depth ${depthCoverage}; ${logs.detail}`,
    partial: logs.partial || getter.coverage.startsWith("0/"),
    detail: `${getter.specs.length} getter probes across ${dexes.length} factory/dex deployment(s)`,
    probes: getter.specs.length,
    scannedBlocks: logs.scannedBlocks,
  };
}
