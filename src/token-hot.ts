// ── On-chain fungible-token discovery (layer 1) ──────────────────────────────
//
// Read-only discovery of newly active ERC-20 tokens, using the same chunked
// eth_getLogs engine as --hot. Three signals, all observed on-chain:
//
//   1. ERC-20 Transfer(address,address,uint256) from the zero address. This
//      shares topic0 with ERC-721 Transfer, so we require EXACTLY 3 topics —
//      ERC-721 mints carry 4 (the tokenId is indexed). topic2 is the buyer.
//   2. Uniswap V2 PairCreated — token0/token1 in topics 1/2, pair in data.
//   3. Uniswap V3 PoolCreated — token0/token1/fee in topics 1/2/3, pool in data.
//
// Ranking is by distinct buyers, then pool presence, then transfer count.
// Known currencies and shared infrastructure are excluded using the exact same
// sentinels as the site scanner. Every contract field is read through one
// Multicall3 aggregate3 call fanned out to all endpoints (highest block wins);
// unreadable fields stay `unknown`, never zero or "open". This module never
// signs or broadcasts.

import { openseaChainSlug } from "./chains";
import chalk from "chalk";
import { AbiCoder, id, Interface } from "ethers";
import { CHAINS, resolveChain, type ChainProfile } from "./chains";
import { deriveBlockRange, directTargetAddresses, resolveHotChains } from "./hot-cli";
import { MULTICALL3 } from "./hot-multicall";
import { resolveRpcsForChain } from "./rpc-resolver";
import {
  isJunkAddress, CURRENCY_SENTINELS, SHARED_INFRASTRUCTURE_SENTINELS,
} from "./site-scanner";
import { getValidApiKey } from "./opensea-key";
import { scanSwapVolume } from "./lp-swap-volume";
import { planLogPages, planLogSlices, fallbackUrlsFor, fetchLogsWithRetry } from "./log-caps";
import { dexesForChain } from "./lp-dexes";
import { findTokenPools } from "./lp-find";
import { swallow } from "./swallow";
import { noStatedChain, statedChain } from "./chain-choice";
import { WINDOW_LIST, WINDOW_SECONDS } from "./windows";
import { scanProgress } from "./scan-progress";

const OPENSEA_BASE = "https://api.opensea.io";

const ZERO_TOPIC = "0x" + "0".repeat(64);
const ERC20_TRANSFER = id("Transfer(address,address,uint256)");
const PAIR_CREATED = id("PairCreated(address,address,address,uint256)");
const POOL_CREATED = id("PoolCreated(address,address,uint24,int24,address)");
// Base's native B20 standard (ERC-20 superset precompiles created via a singleton
// factory). B20Created is emitted once per createB20 with the new token in topic1
// and the variant (0=ASSET, 1=STABLECOIN) in topic2.
const B20_CREATED = id("B20Created(address,uint8,string,string,uint8,bytes)");
const B20_FACTORY = "0xb20f000000000000000000000000000000000000";
const CHUNK_BLOCKS = 2000;
const MAX_CHUNKS = 150;
const LOG_TIMEOUT_MS = Math.max(30_000, Number(process.env.RPC_TIMEOUT_MS || 8_000));
const SCREEN_TIMEOUT_MS = Math.min(10_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));


const MC = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)",
]);
const TOKEN = new Interface([
  "function token0() view returns (address)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function owner() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
]);

// Selectors whose presence in runtime bytecode is worth flagging. Presence is
// an observation, not proof of behaviour — reported as `warn:<cap>`.
export const CAPABILITY_SELECTORS: Record<string, string> = {
  mint: TOKEN.getFunction("mint")?.selector ?? "0x40c10f19",
  "owner-only-fee": id("setTaxFeePercent(uint256)").slice(0, 10),
  "liquidity-fee": id("setLiquidityFeePercent(uint256)").slice(0, 10),
  "fee-exemption": id("excludeFromFee(address)").slice(0, 10),
  blacklist: id("blacklist(address,bool)").slice(0, 10),
  pause: id("pause()").slice(0, 10),
};

export interface TokenHotArgs {
  windows: string[];
  chains: string[];
  top: number;
  rpc: string[];
  noEnrich: boolean;
  /** Keep the scan read-only: never load wallets or prompt to buy. */
  noBuy: boolean;
  wallets: string | null;
  target: string | null;
  rbf: boolean | null;
  yes: boolean;
  maxPriceImpactPct: number;
}

export function parseTokenHotArgs(argv: string[]): TokenHotArgs {
  const out: TokenHotArgs = {
    windows: ["15m"], chains: [], top: 10, rpc: [], noEnrich: false,
    noBuy: false, wallets: null, target: null, rbf: null, yes: false,
    maxPriceImpactPct: 5,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (flag: string): string => {
      const raw = argv[++i];
      if (raw === undefined || raw === "" || raw.startsWith("-")) {
        throw new Error(`${flag} requires a value.`);
      }
      return raw;
    };
    if (a === "--window") out.windows = value(a).split(",").map((s) => s.trim().toLowerCase());
    else if (a === "--chain" || a === "--chains") {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("-")) throw new Error(`${a} requires a value.`);
      const picked: string[] = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) picked.push(...argv[++i].split(","));
      const keys = picked.map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (!keys.length) throw new Error(`${a} requires at least one chain key.`);
      out.chains.push(...keys);
    } else if (a === "--top") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error(`--top must be 1..100.`);
      out.top = n;
    } else if (a === "--rpc") out.rpc.push(value(a));
    else if (a === "--no-enrich") out.noEnrich = true;
    else if (a === "--no-buy" || a === "--read-only") out.noBuy = true;
    else if (a === "--wallets" || a === "-w") out.wallets = value(a);
    else if (a === "--target") out.target = value(a);
    else if (a === "--rbf") out.rbf = true;
    else if (a === "--yes") out.yes = true;
    else if (a === "--max-price-impact") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n < 0) throw new Error("--max-price-impact must be non-negative.");
      out.maxPriceImpactPct = n;
    } else throw new Error(`Unknown --tokens-hot option: ${a}`);
  }
  for (const w of out.windows) {
    if (!(w in WINDOW_SECONDS)) throw new Error(`Unknown --window "${w}". Use ${WINDOW_LIST}.`);
  }
  return out;
}

const hexNum = (h: unknown): number | null => {
  if (typeof h !== "string" || !/^0x[0-9a-f]+$/i.test(h)) return null;
  const n = Number(BigInt(h));
  return Number.isSafeInteger(n) ? n : null;
};

export async function rpcCall<T>(
  url: string, method: string, params: unknown[], timeoutMs: number
): Promise<T> {
  const raw = await fetch(
    url.startsWith("wss://") ? `https://${url.slice(5)}`
      : url.startsWith("ws://") ? `http://${url.slice(4)}` : url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    }
  );
  if (!raw.ok) throw new Error(`HTTP ${raw.status}`);
  const j: any = await raw.json();
  if (j?.error) throw new Error(j.error.message ?? "RPC error");
  if (j?.result === undefined) throw new Error("empty RPC result");
  return j.result as T;
}

// Established stablecoins mint from the zero address every few blocks (they are
// the biggest source of ERC-20 mint events on Ethereum) and are currencies, not
// newly active token launches. Excluded from discovery ranking only — a user can
// still --token-buy or --lp-inspect any of them directly. All addresses verified
// live via symbol()/name() on their chain.
const ROUTINE_MINT_CURRENCIES: ReadonlySet<string> = new Set([
  // Ethereum
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC
  "0xdac17f958d2ee523a2206206994597c13d831ec7", // USDT
  "0xdc035d45d973e3ec169d2276ddab16f1e407384f", // USDS
  "0x6b175474e89094c44da98b954eedeac495271d0f", // DAI
  "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409", // FDUSD
  // BNB Chain
  "0x55d398326f99059ff775485246999027b3197955", // USDT
  "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", // USDC
  "0xe9e7cea3dedca5984780bafc599bd69add087d56", // BUSD
  // Base
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", // USDC
]);

const addressOfTopic = (t: unknown): string | null =>
  typeof t === "string" && /^0x[0-9a-fA-F]{64}$/.test(t)
    ? `0x${t.slice(-40).toLowerCase()}` : null;

/**
 * `trusted` means the address came from a verified factory's creation log
 * (e.g. B20Factory.B20Created). Base's deterministic B20 prefix
 * `0xb200000000000000000000…` contains a 16-zero nibble run, which the
 * placeholder-address heuristic would otherwise reject for EVERY B20 token.
 */
const cleanToken = (a: string | null, trusted = false): string | null => {
  if (!a) return null;
  const lower = a.toLowerCase();
  if (!trusted && isJunkAddress(lower)) return null;
  if (CURRENCY_SENTINELS.has(lower) || ROUTINE_MINT_CURRENCIES.has(lower) ||
      SHARED_INFRASTRUCTURE_SENTINELS.has(lower)) return null;
  return lower;
};

export interface TokenCandidate {
  address: string;
  buyers: Set<string>;
  transfers: number;
  pools: Set<string>;
  firstBlock: number;
  /** Base B20 variant (0=ASSET, 1=STABLECOIN) when discovered via B20Created. */
  b20Variant?: number;
}

export interface TokenScanResult {
  ok: boolean;
  candidates: TokenCandidate[];
  detail: string;
  chunks: number;
  pageBlocks: number;
  /** "factory-only" when no RPC served unaddressed Transfer-from-zero logs. */
  scope?: string;
  /** Newly created Base B20 precompile tokens seen via B20Factory.B20Created. */
  b20Created?: Array<{ address: string; variant: number; name: string | null; symbol: string | null; decimals: number | null; block: number }>;
}

/** Scan one chain's RPCs for ERC-20 mints and newly created liquidity pools. */
interface FactoryShape {
  address: string;
  sig: string;
  topics: (string | null)[];
}

/** Verified factory addresses for address-scoped fallback scans. */
async function factoryShapesFor(
  chainKey: string, urls: string[]
): Promise<FactoryShape[]> {
  const out: FactoryShape[] = [];
  if (chainKey === "base") {
    out.push({ address: B20_FACTORY, sig: B20_CREATED, topics: [B20_CREATED, null, null] });
  }
  for (const d of dexesForChain(chainKey)) {
    out.push(d.version === "v2"
      ? { address: d.factory.toLowerCase(), sig: PAIR_CREATED, topics: [PAIR_CREATED, null, null] }
      : { address: d.factory.toLowerCase(), sig: POOL_CREATED, topics: [POOL_CREATED, null, null, null] });
  }
  const uniV3 = "0x1f98431c8ad98523631ae4a59f267346ea31f984";
  if (["ethereum", "base", "bnb", "robinhood"].includes(chainKey) && !out.some((f) => f.address === uniV3)) {
    try {
      const code = await rpcCall<string>(urls[0], "eth_getCode", [uniV3, "latest"], SCREEN_TIMEOUT_MS);
      if (typeof code === "string" && code.length > 2) {
        out.push({ address: uniV3, sig: POOL_CREATED, topics: [POOL_CREATED, null, null, null] });
      }
    } catch (e) { swallow(e, "token-hot.ts:factoryShapesFor"); /* never invent an unverified factory */ }
  }
  return out;
}

function collectFactoryLogs(
  logs: any[], shapeSig: string, blockOf: (l: any) => number,
  touch: (addr: string, block: number) => TokenCandidate,
  b20Created: NonNullable<TokenScanResult["b20Created"]>
): void {
  for (const l of logs) {
    const block = blockOf(l);
    const topics: string[] = Array.isArray(l.topics) ? l.topics : [];
    if (shapeSig === B20_CREATED) {
      const token = cleanToken(addressOfTopic(topics[1]), true);
      if (!token) continue;
      const c = touch(token, block);
      const variant = Number(BigInt(topics[2] ?? "0x0"));
      if (Number.isInteger(variant) && variant >= 0) c.b20Variant = variant;
      let name: string | null = null, symbol: string | null = null, decimals: number | null = null;
      try {
        const d = AbiCoder.defaultAbiCoder().decode(["string", "string", "uint8", "bytes"], l.data ?? "0x");
        name = String(d[0]); symbol = String(d[1]); decimals = Number(d[2]);
      } catch (e) { swallow(e, "token-hot.ts:collectFactoryLogs"); /* metadata optional */ }
      b20Created.push({ address: token, variant, name, symbol, decimals, block });
      continue;
    }
    const t0 = cleanToken(addressOfTopic(topics[1]), true);
    const t1 = cleanToken(addressOfTopic(topics[2]), true);
    let pool: string | null = null;
    try {
      const decoded = shapeSig === PAIR_CREATED
        ? AbiCoder.defaultAbiCoder().decode(["address", "uint256"], l.data ?? "0x")[0]
        : AbiCoder.defaultAbiCoder().decode(["int24", "address"], l.data ?? "0x")[1];
      pool = String(decoded).toLowerCase();
    } catch (e) { swallow(e, "token-hot.ts:collectFactoryLogs"); /* pool address optional */ }
    for (const t of [t0, t1]) {
      if (!t) continue;
      const c = touch(t, block);
      if (pool) c.pools.add(pool);
    }
  }
}

/**
 * Fallback when every RPC refuses unaddressed eth_getLogs (common on BNB/Base
 * public nodes): discover tokens from verified DEX factory creation logs using
 * address-scoped queries, which those nodes DO serve. Honestly reports the
 * narrower scope (no Transfer-from-zero mint signal).
 */
async function scanFactoryOnly(
  urls: string[], from: number, to: number, chainKey: string,
  byAddr: Map<string, TokenCandidate>,
  touch: (addr: string, block: number) => TokenCandidate,
  b20Created: NonNullable<TokenScanResult["b20Created"]>
): Promise<{ ok: boolean; chunks: number; pageBlocks: number; detail: string; errors: string[] }> {
  const factories = await factoryShapesFor(chainKey, urls);
  if (!factories.length) {
    return { ok: false, chunks: 0, pageBlocks: 0, errors: [],
      detail: `no RPC served unaddressed eth_getLogs and no verified DEX factories for ${chainKey}` };
  }
  const makeCall = (address: string) => (url: string, a: number, b: number, topics: (string | null)[]) =>
    rpcCall<any[]>(url, "eth_getLogs", [{
      address,
      fromBlock: `0x${a.toString(16)}`,
      toBlock: `0x${b.toString(16)}`,
      topics,
    }], LOG_TIMEOUT_MS);

  let span = 0;
  for (const probe of [2000, 1000, 500, 100, 10]) {
    for (const url of urls) {
      try {
        await makeCall(factories[0].address)(url, Math.max(0, to - probe + 1), to, factories[0].topics);
        span = probe;
        break;
      } catch (e) { swallow(e, "token-hot.ts:makeCall"); /* next endpoint or smaller span */ }
    }
    if (span) break;
  }
  if (!span) {
    return { ok: false, chunks: 0, pageBlocks: 0, errors: [],
      detail: "no RPC served unaddressed or address-scoped factory eth_getLogs" };
  }
  const pages = Math.ceil((to - from + 1) / span);
  if (pages > MAX_CHUNKS) {
    return { ok: false, chunks: pages, pageBlocks: span, errors: [],
      detail: `factory-only window needs ${pages} pages of ${span} blocks (cap ${MAX_CHUNKS}) on ${chainKey} — use a shorter window` };
  }
  const errors: string[] = [];
  for (let start = from; start <= to; start += span) {
    const end = Math.min(to, start + span - 1);
    for (const shape of factories) {
      const { logs, error } = await fetchLogsWithRetry(urls, start, end, shape.topics, makeCall(shape.address));
      if (!logs) {
        errors.push(`blocks ${start}-${end} ${shape.address.slice(0, 10)}: ${error}`);
        continue;
      }
      collectFactoryLogs(logs, shape.sig, (l) => hexNum(l.blockNumber) ?? 0, touch, b20Created);
    }
  }
  // Address-scoped queries DO work on these nodes: recover mint-from-zero
  // buyer counts for the top discovered tokens so ranking is not buyer-blind.
  const top = [...byAddr.values()]
    .sort((a, b) => b.pools.size - a.pools.size || a.firstBlock - b.firstBlock)
    .slice(0, 12);
  let enriched = 0;
  const mintTopics = [ERC20_TRANSFER, ZERO_TOPIC, null];
  for (const c of top) {
    const callToken = (url: string, a: number, b: number, topics: (string | null)[]) =>
      rpcCall<any[]>(url, "eth_getLogs", [{
        address: c.address,
        fromBlock: `0x${a.toString(16)}`,
        toBlock: `0x${b.toString(16)}`,
        topics,
      }], LOG_TIMEOUT_MS);
    let ok = true;
    for (let start = from; start <= to; start += 500) {
      const end = Math.min(to, start + 499);
      const { logs } = await fetchLogsWithRetry(urls, start, end, mintTopics, callToken);
      if (!logs) { ok = false; break; }
      for (const l of logs) {
        const topics: string[] = Array.isArray(l.topics) ? l.topics : [];
        if (topics.length !== 3 || topics[1].toLowerCase() !== ZERO_TOPIC) continue;
        const buyer = addressOfTopic(topics[2]);
        if (!buyer) continue;
        c.buyers.add(buyer);
        c.transfers++;
      }
    }
    if (ok) enriched++;
  }
  return {
    ok: true, chunks: pages, pageBlocks: span, errors,
    detail: `factory-only (${factories.length} verified factories; no RPC served unaddressed eth_getLogs; ` +
      `address-scoped Transfer-from-zero buyers recovered for ${enriched}/${top.length} discovered token(s))` +
      (errors.length ? ` — ${errors.length} log page(s) failed` : ""),
  };
}

/** Scan one chain's RPCs for ERC-20 mints and newly created liquidity pools. */
export async function scanTokenChain(
  urls: string[], windowSec: number, chainKey: string,
  /** Called once per page: a token scan prints nothing until it ends otherwise. */
  onProgress?: (done: number, total: number) => void
): Promise<TokenScanResult> {
  const { from, to, rate, timestampsKnown } = await deriveBlockRange(urls, windowSec);
  if (!timestampsKnown) {
    return { ok: false, candidates: [], detail: "UNKNOWN — no RPC returned usable block timestamps", chunks: 0, pageBlocks: 0 };
  }
  const callLogs = (url: string, a: number, b: number, topics: (string | null)[]) =>
    rpcCall<any[]>(url, "eth_getLogs", [{
      fromBlock: `0x${a.toString(16)}`,
      toBlock: `0x${b.toString(16)}`,
      topics,
    }], LOG_TIMEOUT_MS);
  const plan = await planLogPages({
    urls, toBlock: to,
    topics: [ERC20_TRANSFER, ZERO_TOPIC, null],
    witnessTopics: [ERC20_TRANSFER],
    call: callLogs,
    blockNumber: (url) => rpcCall<string>(url, "eth_blockNumber", [], SCREEN_TIMEOUT_MS)
      .then((h) => hexNum(h) ?? 0),
  });
  const byAddr = new Map<string, TokenCandidate>();
  const b20Created: NonNullable<TokenScanResult["b20Created"]> = [];
  const touch = (addr: string, block: number): TokenCandidate => {
    let c = byAddr.get(addr);
    if (!c) {
      c = { address: addr, buyers: new Set(), transfers: 0, pools: new Set(), firstBlock: block };
      byAddr.set(addr, c);
    }
    c.firstBlock = Math.min(c.firstBlock, block);
    return c;
  };
  if (!plan.chunkBlocks) {
    const fb = await scanFactoryOnly(urls, from, to, chainKey, byAddr, touch, b20Created);
    if (!fb.ok) return { ok: false, candidates: [], chunks: fb.chunks, pageBlocks: fb.pageBlocks, detail: fb.detail };
    const candidates = [...byAddr.values()].sort(
      (a, b) => b.buyers.size - a.buyers.size || b.pools.size - a.pools.size ||
        b.transfers - a.transfers || a.firstBlock - b.firstBlock
    );
    return {
      ok: true, candidates, chunks: fb.chunks, pageBlocks: fb.pageBlocks,
      scope: "factory-only", b20Created, detail: fb.detail,
    };
  }
  const checkLogs = (logs: any[], url: string) =>
    !(logs.length === 0 && plan.demotedUrls.includes(url));
  const slices = planLogSlices(plan, from, to, MAX_CHUNKS);
  if (!slices) {
    const bestCap = Math.max(...plan.caps.map((c) => c.maxBlocks));
    return {
      ok: false, candidates: [], chunks: 0, pageBlocks: bestCap,
      detail: `window needs more than ${MAX_CHUNKS} pages even using the fastest cap (${bestCap} blocks) at ${rate.toFixed(2)} blocks/s on ${chainKey} — refused rather than truncated; use a shorter window or an RPC with a higher eth_getLogs range (${plan.detail})`,
    };
  }
  const shapes = [
    { sig: ERC20_TRANSFER, topics: [ERC20_TRANSFER, ZERO_TOPIC, null] },
    { sig: PAIR_CREATED, topics: [PAIR_CREATED, null, null] },
    { sig: POOL_CREATED, topics: [POOL_CREATED, null, null, null] },
  ];
  const errors: string[] = [];
  // Every slice is read for each of the shapes, so the work is slices × shapes.
  let paged = 0;
  const pagesTotal = slices.length * shapes.length;
  for (const slice of slices) {
    onProgress?.(++paged, pagesTotal);
    const span = slice.to - slice.from + 1;
    const tryUrls = [slice.url, ...fallbackUrlsFor(plan, span).filter((u) => u !== slice.url)];
    for (const shape of shapes) {
      const { logs, error } = await fetchLogsWithRetry(
        tryUrls, slice.from, slice.to, shape.topics, callLogs, 400, checkLogs
      );
      if (!logs) {
        errors.push(`blocks ${slice.from}-${slice.to} ${shape.sig.slice(0, 10)}: ${error}`);
        continue;
      }
      for (const l of logs) {
        const block = hexNum(l.blockNumber) ?? 0;
        const topics: string[] = Array.isArray(l.topics) ? l.topics : [];
        if (shape.sig === ERC20_TRANSFER) {
          // ERC-721 Transfer has 4 indexed topics; ERC-20 has exactly 3.
          if (topics.length !== 3 || topics[1].toLowerCase() !== ZERO_TOPIC) continue;
          const addr = cleanToken(l.address ?? null);
          const buyer = addressOfTopic(topics[2]);
          if (!addr || !buyer) continue;
          const c = touch(addr, block);
          c.transfers++;
          c.buyers.add(buyer);
        } else {
          collectFactoryLogs([l], shape.sig, () => block, touch, []);
        }
      }
    }
  }
  const candidates = [...byAddr.values()].sort(
    (a, b) => b.buyers.size - a.buyers.size || b.pools.size - a.pools.size ||
      b.transfers - a.transfers || a.firstBlock - b.firstBlock
  );
  return {
    ok: true,
    candidates,
    chunks: slices.length,
    pageBlocks: Math.max(...slices.map((x) => x.to - x.from + 1)),
    detail: errors.length ? `${errors.length} log page(s) failed (${plan.detail})` : "ok",
  };
}

export interface TokenScreen {
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  supply: bigint | null;
  owner: string | null;
  reserves: string | null;
  liquidity: string | null;
  flags: string[];
  coverage: string;
}

interface BatchAnswer { raw: string; block: number | null; url: string }

async function postBatch(url: string, payload: unknown, timeoutMs: number): Promise<BatchAnswer | null> {
  try {
    const res = await fetch(
      url.startsWith("wss://") ? `https://${url.slice(5)}`
        : url.startsWith("ws://") ? `http://${url.slice(4)}` : url,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      }
    );
    if (!res.ok) return null;
    const body: any = await res.json();
    if (!Array.isArray(body)) return null;
    const call = body.find((r: any) => r.id === 1);
    const head = body.find((r: any) => r.id === 2);
    if (!call?.result || typeof call.result !== "string") return null;
    return { raw: call.result, block: hexNum(head?.result), url };
  } catch (e) {
    swallow(e, "token-hot.ts:postBatch");
    return null;
  }
}

/** Batch all getter reads for one token into one Multicall3 eth_call. */
export async function screenToken(
  address: string, chain: ChainProfile, urls: string[], pools: string[] = []
): Promise<TokenScreen> {
  const makeCall = (fn: string, to = address) =>
    ({ target: to, allowFailure: true, callData: TOKEN.encodeFunctionData(fn) });
  const fns = ["name", "symbol", "decimals", "totalSupply", "owner"];
  const poolFns: Array<{ pool: string; fn: string }> = [];
  for (const pool of pools.slice(0, 2)) {
    poolFns.push({ pool, fn: "getReserves" }, { pool, fn: "slot0" }, { pool, fn: "liquidity" });
  }
  const calls = [
    ...fns.map((f) => makeCall(f)),
    ...poolFns.map((p) => makeCall(p.fn, p.pool)),
  ];
  const data = MC.encodeFunctionData("aggregate3", [calls]);
  const payload = [
    { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: MULTICALL3, data }, "latest"] },
    { jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] },
  ];
  const attempts = urls.map((u) => postBatch(u, payload, SCREEN_TIMEOUT_MS));
  const first = await Promise.race([
    ...attempts.map((p) => p.then((v) => v || new Promise<never>(() => {}))),
    new Promise<null>((r) => setTimeout(() => r(null), SCREEN_TIMEOUT_MS)),
  ]);
  if (!first) return emptyScreen(urls.length);
  await new Promise((r) => setTimeout(r, 400));
  const answers = (await Promise.all(attempts)).filter((a): a is BatchAnswer => a != null);
  answers.sort((a, b) => (b.block ?? -1) - (a.block ?? -1));
  let out: any[];
  try {
    out = MC.decodeFunctionResult("aggregate3", answers[0].raw)?.[0];
  } catch (e) {
    swallow(e, "token-hot.ts:answers");
    return emptyScreen(urls.length);
  }
  const read = (i: number, fn: string): any => {
    try {
      return out[i]?.success ? TOKEN.decodeFunctionResult(fn, out[i].returnData) : null;
    } catch (e) { swallow(e, "token-hot.ts:read"); return null; }
  };
  const dec = read(2, "decimals");
  const decimals = dec != null ? Number(dec[0]) : null;
  const supplyRaw = read(3, "totalSupply");
  let supply: bigint | null = null;
  try { supply = supplyRaw != null ? BigInt(supplyRaw[0]) : null; } catch (e) { swallow(e, "token-hot.ts:read");}
  const ownerRaw = read(4, "owner");
  const owner = ownerRaw?.[0] ? String(ownerRaw[0]).toLowerCase() : null;
  const nameRaw = read(0, "name");
  const symbolRaw = read(1, "symbol");
  const name = typeof nameRaw?.[0] === "string" && nameRaw[0].trim()
    ? nameRaw[0].trim().slice(0, 24) : null;
  const symbol = typeof symbolRaw?.[0] === "string" && symbolRaw[0].trim()
    ? symbolRaw[0].trim().slice(0, 12) : null;

  let reserves: string | null = null;
  let liquidity: string | null = null;
  poolFns.forEach((p, i) => {
    const r = read(5 + i, p.fn);
    if (!r) return;
    if (p.fn === "getReserves") reserves = `${r[0].toString()}/${r[1].toString()}`;
    if (p.fn === "liquidity") liquidity = r[0].toString();
  });

  const flags: string[] = [];
  if (owner && owner !== "0x0000000000000000000000000000000000000000") flags.push("warn:owner-privileges");
  if (pools.length) flags.push(`pool:${pools.length}`);
  if (reserves) flags.push("reserves:read");
  if (answers.length < urls.length) flags.push(`rpc:${answers.length}/${urls.length} answered`);
  if (new Set(answers.map((a) => a.raw)).size > 1) flags.push("rpc-disagreement");

  // Bytecode capability check — one eth_getCode per row, bounded.
  try {
    const code = await rpcCall<string>(urls[0], "eth_getCode", [address, "latest"], SCREEN_TIMEOUT_MS);
    if (typeof code === "string" && code.length > 2) {
      const lower = code.toLowerCase();
      for (const [label, sel] of Object.entries(CAPABILITY_SELECTORS)) {
        if (lower.includes(sel.slice(2))) flags.push(`warn:${label}-selector`);
      }
    }
  } catch (e) { swallow(e, "token-hot.ts:read"); /* code unreadable — never claim safety */ }

  return {
    name, symbol, decimals, supply, owner, reserves, liquidity, flags,
    coverage: `${answers.length}/${urls.length} answered`,
  };
}

export interface HotMarketRow {
  usdPrice: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  holdersCount: number | null;
  isVerified: boolean | null;
  status: string | null;
  priceChange1h: number | null;
  volume24hUsd: number | null;
  liquidityUsd: number | null;
  volumes: Record<"5m" | "1h" | "4h" | "24h", number | null>;
  liquidityMcapPct: number | null;
  vol24hMcapPct: number | null;
  lastCandleDropPct: number | null;
}

export interface HotEnrichment {
  screen: TokenScreen;
  market: HotMarketRow | null;
  /** On-chain swap count and approximate USD volume over the scan window. */
  onchainSwaps: number;
  onchainSwapUsd: number | null;
  onchainSwapDetail: string;
}

async function osGet(path: string, apiKey: string): Promise<any | null> {
  try {
    const res = await fetch(`${OPENSEA_BASE}${path}`, {
      headers: { accept: "application/json", "x-api-key": apiKey },
      signal: AbortSignal.timeout(8_000),
    });
    return res.ok ? await res.json() : null;
  } catch (e) { swallow(e, "token-hot.ts:osGet"); return null; }
}

/** One OpenSea pass: details, multi-window activity, liquidity pools and OHLCV. */
export async function fetchHotMarketRow(
  chainKey: string, token: string, apiKey: string
): Promise<HotMarketRow> {
  const base = `/api/v2/chain/${encodeURIComponent(openseaChainSlug(chainKey))}/token/${encodeURIComponent(token)}`;
  const start = new Date(Date.now() - 15 * 60_000).toISOString();
  const [details, stats, pools, ohlcv] = await Promise.all([
    osGet(base, apiKey),
    osGet(`${base}/activity/stats?windows=5m,1h,4h,24h`, apiKey),
    osGet(`${base}/liquidity-pools`, apiKey),
    osGet(`${base}/ohlcv?start_time=${encodeURIComponent(start)}&bucket_size=1m`, apiKey),
  ]);
  const st = details?.stats ?? {};
  const reserves = Array.isArray(pools?.pools)
    ? pools.pools.map((p: any) => Number(p?.total_reserve_usd)).filter((n: number) => Number.isFinite(n))
    : [];
  const liquidityUsd = reserves.length ? Math.max(...reserves) : null;
  const marketCapUsd = Number.isFinite(Number(st.market_cap_usd)) ? Number(st.market_cap_usd) : null;
  const volumes = {} as HotMarketRow["volumes"];
  for (const w of ["5m", "1h", "4h", "24h"] as const) {
    // OpenSea docs: an omitted requested window means zero trades in that window.
    volumes[w] = stats?.windows ? (Number(stats.windows[w]?.volume_usd) || 0) : null;
  }
  const candles = Array.isArray(ohlcv?.candles) ? ohlcv.candles : [];
  const last = candles[candles.length - 1];
  const o = Number(last?.open), c = Number(last?.close);
  return {
    usdPrice: Number.isFinite(Number(details?.usd_price)) ? Number(details.usd_price) : null,
    marketCapUsd,
    fdvUsd: Number.isFinite(Number(st.fdv_usd)) ? Number(st.fdv_usd) : null,
    holdersCount: details?.holders_count != null ? Number(details.holders_count) : null,
    isVerified: typeof details?.is_verified === "boolean" ? details.is_verified : null,
    status: typeof details?.status === "string" ? details.status : null,
    priceChange1h: Number.isFinite(Number(st.price_change_1h)) ? Number(st.price_change_1h) : null,
    volume24hUsd: Number.isFinite(Number(st.volume_24h)) ? Number(st.volume_24h) : null,
    liquidityUsd,
    volumes,
    liquidityMcapPct: liquidityUsd != null && marketCapUsd != null && marketCapUsd > 0
      ? liquidityUsd / marketCapUsd * 100 : null,
    vol24hMcapPct: volumes["24h"] != null && marketCapUsd != null && marketCapUsd > 0
      ? volumes["24h"] / marketCapUsd * 100 : null,
    lastCandleDropPct: Number.isFinite(o) && o > 0 && Number.isFinite(c) ? (c - o) / o * 100 : null,
  };
}

/** Rich per-token report: on-chain screen + swap logs + OpenSea market data. */
export async function enrichHotToken(
  candidate: TokenCandidate, chain: ChainProfile, urls: string[],
  windowSec: number, apiKey: string | null
): Promise<HotEnrichment> {
  const screen = await screenToken(candidate.address, chain, urls, [...candidate.pools]);
  const market = apiKey ? await fetchHotMarketRow(chain.key, candidate.address, apiKey) : null;
  let onchainSwaps = 0, onchainSwapUsd: number | null = null;
  let onchainSwapDetail = "no pool Swap logs read";
  try {
    const range = await deriveBlockRange(urls, windowSec);
    let rawTokenSum = 0n, totalSwaps = 0, pages = 0;
    for (const pool of [...candidate.pools].slice(0, 2)) {
      const reserves = await rpcCall<any>(urls[0], "eth_call", [{
        to: pool, data: TOKEN.encodeFunctionData("getReserves"),
      }, "latest"], SCREEN_TIMEOUT_MS).catch(() => null);
      const slot0 = await rpcCall<any>(urls[0], "eth_call", [{
        to: pool, data: TOKEN.encodeFunctionData("slot0"),
      }, "latest"], SCREEN_TIMEOUT_MS).catch(() => null);
      const version: "v2" | "v3" | null =
        typeof reserves === "string" && reserves.length > 2 ? "v2"
          : typeof slot0 === "string" && slot0.length > 2 ? "v3" : null;
      if (!version) continue;
      const t0Raw = await rpcCall<string>(urls[0], "eth_call", [{
        to: pool, data: TOKEN.encodeFunctionData("token0"),
      }, "latest"], SCREEN_TIMEOUT_MS).catch(() => null);
      let isToken0 = false;
      try { isToken0 = "0x" + t0Raw!.slice(-40).toLowerCase() === candidate.address; } catch (e) { swallow(e, "token-hot.ts:enrichHotToken");}
      const vol = await scanSwapVolume(urls, pool, version, range.from, range.to);
      rawTokenSum += isToken0 ? vol.sum0 : vol.sum1;
      totalSwaps += vol.swaps;
      if (!vol.complete) pages++;
    }
    onchainSwaps = totalSwaps;
    onchainSwapDetail = `${totalSwaps} pool swap(s)${pages ? " (partial)" : ""}`;
    if (market?.usdPrice != null && screen.decimals != null) {
      // Two-sided token sums halved to approximate one-sided USD volume.
      onchainSwapUsd = Number(rawTokenSum) / 10 ** screen.decimals * market.usdPrice / 2;
    }
  } catch (e) { swallow(e, "token-hot.ts:enrichHotToken"); /* on-chain swap detail stays unknown */ }
  return { screen, market, onchainSwaps, onchainSwapUsd, onchainSwapDetail };
}

function emptyScreen(urls: number): TokenScreen {
  return {
    name: null, symbol: null, decimals: null, supply: null, owner: null,
    reserves: null, liquidity: null, flags: [`rpc:0/${urls} answered`], coverage: `0/${urls} answered`,
  };
}

function pad(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n);
}

export interface HotTokenPick {
  chain: ChainProfile;
  urls: string[];
  candidate: TokenCandidate;
  enrichment: HotEnrichment;
  windowKey: string;
}

export interface HotTokenScan {
  picks: HotTokenPick[];
  resolved: ChainProfile[];
  apiKey: string | null;
  badChain: string | null;
  /** Set when no chain was stated at all: the scan cannot start, and says why. */
  noChain?: string | null;
}

/**
 * Run the enriched on-chain discovery and print the ranked table.
 * Shared by --tokens-hot, --tokens-ape and --tokens-ape's wizard entry so the
 * scan happens once and the interactive buy flow starts from these exact rows.
 */
export async function scanHotTokens(opts: {
  windows: string[]; chains: string[]; top: number; rpc: string[]; noEnrich: boolean;
  /** `--target`: a named address is answered without a scan (see below). */
  target?: string | null;
}): Promise<HotTokenScan> {
  // Read the logs of a chain that was named, never of a chain we picked for you.
  const chainKeys = opts.chains.length ? opts.chains : [statedChain(null).key].filter(Boolean) as string[];
  if (!chainKeys.length) return { picks: [], resolved: [], apiKey: null, badChain: null, noChain: noStatedChain("--tokens-hot") };
  const { chains: resolved, unknown } = resolveHotChains(chainKeys);
  if (unknown) return { picks: [], resolved: [], apiKey: null, badChain: unknown };
  const apiKey = opts.noEnrich ? null : (await getValidApiKey({ timeoutMs: 8_000, wallets: 1 }))?.api_key ?? null;
  if (!apiKey && !opts.noEnrich) {
    console.log(chalk.gray("  No usable OpenSea key — reporting on-chain fields only (--no-enrich to skip the check)."));
  }
  const picks: HotTokenPick[] = [];

  // ── A named token is not a ranking ───────────────────────────────────────
  // The same defect `--hot` had (docs/tui-flow.md §9): `--target 0x…` fell through
  // the scan and then looked the address up in the table it had just built, so
  // ticking a token in the window re-ran the window and a token that had drifted out
  // of it was refused. A token is cheaper to answer without a scan than a contract:
  // its pools can be discovered directly (the same discovery `--lp-inspect` and
  // `--lp-fund` use), and the dossier takes its pool set from there.
  //
  // What a scan knows and this does not: distinct buyers and on-chain volume only a
  // Transfer scan can count. Those read `unknown`, which is the truth for a token
  // nobody scanned — not a zero.
  const named = directTargetAddresses(opts.target ?? null);
  if (named) {
    const window = opts.windows[0] ?? "15m";
    const windowSec = WINDOW_SECONDS[window] ?? WINDOW_SECONDS["15m"];
    const which = named.length === 1 ? "the named token" : `${named.length} named tokens`;
    for (const chain of resolved) {
      const urls = resolveRpcsForChain(chain.key, opts.rpc).urls;
      if (!urls.length) {
        console.log(chalk.yellow(`\n${chain.key}: UNKNOWN — no RPC configured.`));
        continue;
      }
      console.log(chalk.gray(`\n  ${chain.key} — probing ${which} directly (no scan: --target named it)`));
      for (const address of named) {
        // `findTokenPools` is the discovery a token address deserves: the same one
        // `--lp-inspect <ca>` uses, which asks every verified factory's
        // getPair/getPool *and* reads its creation logs. `discoverPools` (the LPs' own
        // path) found nothing for a base token that `findTokenPools` answers with one
        // v2 pair, so this is not a cosmetic choice.
        const found = await findTokenPools(address, chain, urls);
        const pools = new Set(found.pools.map((pool) => pool.address.toLowerCase()));
        const candidate: TokenCandidate = {
          address,
          buyers: new Set<string>(),
          transfers: 0,
          pools,
          firstBlock: 0,
        };
        const enrichment = await enrichHotToken(candidate, chain, urls, windowSec, apiKey);
        // Name and symbol come from the contract, not from OpenSea: the screen reads
        // them even when no key is configured, and a token with neither says so.
        const { screen, market } = enrichment;
        console.log(
          `  ${address}  ${screen.symbol ?? "unknown"} ${screen.name ?? ""}` +
            ` · ${pools.size} pool${pools.size === 1 ? "" : "s"} found` +
            (market?.usdPrice != null ? ` · price $${market.usdPrice}` : " · price unknown")
        );
        if (!pools.size) {
          // "No pool" is a claim this run cannot make: say what the factories answered
          // and let the dossier's unknowns stand.
          console.log(
            chalk.gray(`     no pool from the verified factories — ${found.detail}`)
          );
        }
        picks.push({ chain, urls, candidate, enrichment, windowKey: window });
      }
    }
    return { picks, resolved, apiKey, badChain: null };
  }

  for (const window of opts.windows) {
    for (const chain of resolved) {
      const urls = resolveRpcsForChain(chain.key, opts.rpc).urls;
      if (!urls.length) {
        console.log(chalk.yellow(`\n${chain.key} / ${window}: UNKNOWN — no RPC configured.`));
        continue;
      }
      let result: TokenScanResult;
      try {
        const progress = scanProgress(`${chain.key} / ${window} (tokens)`);
        try {
          result = await scanTokenChain(urls, WINDOW_SECONDS[window], chain.key, progress.tick);
        } finally {
          progress.done();
        }
      } catch (e: any) {
        console.log(chalk.yellow(`\n${chain.key} / ${window}: UNKNOWN — ${e?.message ?? e}`));
        continue;
      }
      if (!result.ok) {
        console.log(chalk.yellow(`\n${chain.key} / ${window}: UNKNOWN — ${result.detail}`));
        continue;
      }
      if (!result.candidates.length) {
        console.log(chalk.yellow(
          `\n${chain.key} / ${window}: no ERC-20 activity found (scan ok, ` +
          `${result.chunks} pages × ${result.pageBlocks} blocks).`
        ));
        continue;
      }
      if (result.scope === "factory-only") {
        console.log(chalk.yellow(`\n${chain.key} / ${window}: ${result.detail}`));
      } else if (result.detail !== "ok") {
        console.log(chalk.yellow(`\n${chain.key} / ${window}: partial scan — ${result.detail}`));
      }
      console.log(chalk.bold.white(
        `\n${chain.key} — ${window} — top ${opts.top} by ` +
        `${result.scope === "factory-only" && result.candidates.every((c) => c.buyers.size === 0) ? "fresh pools" : "distinct buyers"} ` +
        chalk.gray(`(${result.chunks} × ${result.pageBlocks}-block pages)`)
      ));
      console.log(
        chalk.gray(
          "  #  contract (full CA)                        sym    name                  buyers  xfers  decimals  flags"
        )
      );
      const chosen = result.candidates.slice(0, opts.top);
      const enriched: HotEnrichment[] = new Array(chosen.length);
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(4, chosen.length) }, async () => {
        while (cursor < chosen.length) {
          const idx = cursor++;
          enriched[idx] = await enrichHotToken(chosen[idx], chain, urls, WINDOW_SECONDS[window], apiKey);
        }
      }));
      const offset = picks.length;
      for (const [i, e] of enriched.entries()) {
        const c = chosen[i], s = e.screen, m = e.market;
        const supply = s.supply != null && s.decimals != null
          ? `${(Number(s.supply) / 10 ** s.decimals).toFixed(0)}` : "unknown";
        console.log(
          `  ${String(offset + i + 1).padStart(2)} ${c.address.padEnd(42)} ${pad(s.symbol ?? "unknown", 6)} ` +
          `${pad(s.name ?? "unknown", 20)} ${String(c.buyers.size).padEnd(6)} ` +
          `${String(c.transfers).padEnd(6)} ${pad(s.decimals != null ? String(s.decimals) : "unknown", 8)} ` +
          `${[...s.flags, ...(c.b20Variant != null ? [`B20-${c.b20Variant === 0 ? "ASSET" : c.b20Variant === 1 ? "STABLECOIN" : c.b20Variant}`] : [])].join(", ")}`
        );
        const parts = [
          `supply ${supply}`,
          `reserves ${s.reserves ?? "unknown"}`,
          `liquidity ${s.liquidity ?? "unknown"}`,
          `onchain ${e.onchainSwapDetail}${e.onchainSwapUsd != null ? ` ≈ $${e.onchainSwapUsd.toFixed(0)}` : ""}`,
        ];
        if (m) {
          parts.push(
            `price ${m.usdPrice != null ? `$${m.usdPrice}` : "unknown"}`,
            `mcap ${m.marketCapUsd != null ? `$${Math.round(m.marketCapUsd).toLocaleString()}` : "unknown"}`,
            `vol24h ${m.volume24hUsd != null ? `$${Math.round(m.volume24hUsd).toLocaleString()}` : "unknown"}`,
            `liq/mcap ${m.liquidityMcapPct != null ? `${m.liquidityMcapPct.toFixed(1)}%` : "unknown"}`,
            `1h ${m.priceChange1h != null ? `${m.priceChange1h.toFixed(2)}%` : "unknown"}`,
            `status ${m.status ?? "unknown"}`
          );
        }
        console.log(chalk.gray(`     ${parts.join(" · ")}`));
        picks.push({ chain, urls, candidate: c, enrichment: e, windowKey: window });
      }
      if (result.b20Created?.length) {
        const b20 = result.b20Created.slice(0, opts.top);
        console.log(chalk.bold.white(`\n${chain.key} — B20 creations (${result.b20Created.length} via B20Factory, ${window})`));
        console.log(chalk.gray("  #  contract (full CA)                        sym    name                  variant      dec  block"));
        for (const [i, b] of b20.entries()) {
          console.log(
            `  ${String(i + 1).padStart(2)} ${b.address.padEnd(42)} ${pad(b.symbol ?? "unknown", 6)} ` +
            `${pad(b.name ?? "unknown", 20)} ${pad(b.variant === 0 ? "ASSET" : b.variant === 1 ? "STABLECOIN" : String(b.variant), 11)} ` +
            `${pad(b.decimals != null ? String(b.decimals) : "unknown", 4)} ${b.block}`
          );
        }
        console.log(chalk.gray("  B20 is Base's native ERC-20-compatible precompile standard — inspect with --classify <ca> --chain base."));
      }
      console.log(chalk.gray("  flags are observations, not safety verdicts — verify liquidity and contract code before buying."));
    }
  }
  return { picks, resolved, apiKey, badChain: null };
}

/**
 * --tokens-hot: discover hot ERC-20s, then (like --hot for NFTs) load wallets,
 * ask which target(s) to ape, show the dossier, ask the amount in each token's
 * chain gas token, dry-run and buy. --no-buy or a non-interactive run without
 * --target stays read-only.
 */
export async function runTokenHotCli(args: string[]): Promise<number> {
  const opts = parseTokenHotArgs(args);
  const scan = await scanHotTokens(opts);
  if (scan.noChain) {
    console.error(chalk.red(`\n❌ ${scan.noChain}\n`));
    return 2;
  }
  if (scan.badChain) {
    console.error(chalk.red(`❌ Unknown chain "${scan.badChain}". Known: ${CHAINS.map((c) => c.key).join(", ")}`));
    return 2;
  }
  if (!scan.picks.length) {
    console.log(chalk.yellow("\n  No ERC-20 candidates found. Nothing was sent.\n"));
    return 1;
  }
  if (opts.noBuy) {
    console.log(chalk.gray("\n  Read-only (--no-buy) — no wallet loaded, nothing was signed.\n"));
    return 0;
  }
  if (!process.stdin.isTTY && !opts.target) {
    console.log(chalk.gray("\n  Non-interactive with no --target: read-only scan; nothing was signed. " +
      "Use --target <rank> or run interactively to pick a token and buy.\n"));
    return 0;
  }
  const { runTokenApePicks } = await import("./token-ape");
  return runTokenApePicks(scan.picks, scan.apiKey, {
    wallets: opts.wallets,
    target: opts.target,
    rbf: opts.rbf,
    yes: opts.yes,
    maxPriceImpactPct: opts.maxPriceImpactPct,
    chainCount: scan.resolved.length,
  });
}
