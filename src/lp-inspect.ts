// ── Read-only ERC-20 liquidity-pool inspector ────────────────────────────────
//
// `--lp-inspect <pool> --chain <key>` answers the questions that matter BEFORE
// providing liquidity: what version/fee tier is this pool, how deep is it, how
// much did it actually trade, what fee APR does that imply, what is the
// divergence loss vs HODL for a price move, and how much turnover is needed for
// fees to break even with that loss.
//
// Hard rules (same as the rest of the tool):
//   - read-only: never loads a wallet, never signs or broadcasts
//   - explicit chain required; every read goes through resolved RPCs
//   - one Multicall3 aggregate3 fanned out to all endpoints (highest block wins,
//     coverage + disagreement reported); missing data stays `unknown`, never 0
//   - USD prices come from OpenSea when OPENSEA_API_KEY is set, or are derived
//     from the pool's own spot price when one side is priced; derived prices are
//     labelled, and a pool-implied price on a thin pool is called out
//   - v2 / v3 only: v4 (singleton PoolManager, no ERC-20 LP token) and
//     unrecognised contracts are refused rather than guessed

import chalk from "chalk";
import { AbiCoder, id, Interface } from "ethers";
import { resolveChain, type ChainProfile } from "./chains";
import { deriveBlockRange } from "./hot-cli";
import { mcAggregate, type CallSpec } from "./lp-multicall";
import { findTokenPools } from "./lp-find";
import { resolveRpcsForChain } from "./rpc-resolver";
import { rpcCall, CAPABILITY_SELECTORS } from "./token-hot";
import { fetchTokenUsdPrice } from "./token-profit";
import {
  classifyLpRisk, feeAprPct, ilScenarios, positionFeeUsd, breakEvenTurnoverUsd,
  LP_TIER_POLICY, type LpTokenInfo,
} from "./lp-math";

const WINDOW_SECONDS: Record<string, number> = {
  "15m": 900, "1h": 3600, "4h": 14400, "24h": 86400,
};
const WINDOW_LIST = Object.keys(WINDOW_SECONDS).join(", ");
const POOL = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function totalSupply() view returns (uint256)",
]);
const TOKEN = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function owner() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
]);
const SWAP_V2 = id("Swap(address,uint256,uint256,uint256,uint256,address)");
const SWAP_V3 = id("Swap(address,address,int256,int256,uint160,uint128,int24)");
const ZERO = "0x0000000000000000000000000000000000000000";
const CHUNK_BLOCKS = 2000;
const MAX_CHUNKS = 15;
const LOG_TIMEOUT_MS = Math.max(20_000, Number(process.env.RPC_TIMEOUT_MS || 10_000));
const SCAN_TIMEOUT_MS = Math.min(10_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));

// Capability selectors worth flagging on either token or the pool itself.
// Presence in bytecode is an observation, NOT proof of behaviour. `warn:`
// selectors are rug/control surfaces that force HIGH risk; `notice:` selectors
// are common administrative patterns (e.g. USDC's proxy `upgradeTo`) and are
// reported transparently without being conflated with a malicious token.
const LP_CAPABILITIES: Record<string, string> = {
  ...CAPABILITY_SELECTORS,
  "set-fee": id("setFee(uint24)").slice(0, 10),
  "set-swap-fee": id("setSwapFee(uint256)").slice(0, 10),
  "sweep": id("sweep(address,uint256)").slice(0, 10),
  "drain": id("drain(address)").slice(0, 10),
  "max-tx": id("setMaxTxAmount(uint256)").slice(0, 10),
};
const LP_NOTICES: Record<string, string> = {
  upgrade: id("upgradeTo(address)").slice(0, 10),
};

export interface LpInspectArgs {
  target: string;
  chain: string | null;
  rpc: string[];
  window: string;
  positionUsd: number | null;
  priceMovePct: number;
  /** When target is a token CA: how many recent blocks to scan for creation logs. */
  scanBlocks: number;
  /** When target is a token CA: how many discovered pools to inspect, top depth first. */
  top: number;
}

export function parseLpInspectArgs(argv: string[]): LpInspectArgs {
  const out: LpInspectArgs = {
    target: "", chain: null, rpc: [], window: "1h", positionUsd: null, priceMovePct: 20,
    scanBlocks: 50_000, top: 3,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (flag: string): string => {
      const raw = argv[++i];
      if (raw === undefined || raw === "" || raw.startsWith("-")) {
        throw new Error(`${flag} requires a value.`);
      }
      return raw;
    };
    if (a === "--chain") out.chain = value(a);
    else if (a === "--rpc") out.rpc.push(value(a));
    else if (a === "--window") out.window = value(a).toLowerCase();
    else if (a === "--scan-blocks") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 1000 || n > 2_000_000) {
        throw new Error("--scan-blocks must be 1000..2000000.");
      }
      out.scanBlocks = n;
    } else if (a === "--top") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 1 || n > 10) throw new Error("--top must be 1..10.");
      out.top = n;
    }
    else if (a === "--position-usd") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n <= 0) throw new Error("--position-usd must be positive.");
      out.positionUsd = n;
    } else if (a === "--price-move") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n < 0 || n >= 100) {
        throw new Error("--price-move must be in [0, 100) percent.");
      }
      out.priceMovePct = n;
    } else if (a.startsWith("-") && a.length > 1) {
      throw new Error(`Unknown --lp-inspect option: ${a}`);
    } else positional.push(a);
  }
  if (positional.length >= 3 && positional[1].toLowerCase() === "on") {
    out.chain ??= positional[2];
    positional.splice(1, 2);
  }
  out.target = positional[0] ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(out.target)) {
    throw new Error("--lp-inspect requires a pool or ERC-20 contract address (0x + 40 hex).");
  }
  if (!(out.window in WINDOW_SECONDS)) {
    throw new Error(`Unknown --window "${out.window}". Use ${WINDOW_LIST}.`);
  }
  out.chain ??= process.env.CHAIN?.trim().toLowerCase() || null;
  if (!out.chain) {
    throw new Error("--lp-inspect requires an explicit --chain <key> (or \"<address> on <chain>\"); never guessed.");
  }
  return out;
}

async function capabilityFlags(code: string, owner: string | null): Promise<string[]> {
  const flags: string[] = [];
  if (owner && owner.toLowerCase() !== ZERO) flags.push("notice:owner-privileges");
  const lower = code.toLowerCase();
  for (const [label, sel] of Object.entries(LP_CAPABILITIES)) {
    if (lower.includes(sel.slice(2))) flags.push(`warn:${label}-selector`);
  }
  for (const [label, sel] of Object.entries(LP_NOTICES)) {
    if (lower.includes(sel.slice(2))) flags.push(`notice:${label}-selector`);
  }
  return flags;
}

interface SwapTotals {
  sum0: bigint;
  sum1: bigint;
  swaps: number;
  complete: boolean;
  detail: string;
}

async function scanSwapVolume(
  urls: string[], pool: string, version: "v2" | "v3", from: number, to: number
): Promise<SwapTotals> {
  const chunks = Math.ceil((to - from + 1) / CHUNK_BLOCKS);
  if (chunks > MAX_CHUNKS) {
    return {
      sum0: 0n, sum1: 0n, swaps: 0, complete: false,
      detail: `window needs ${chunks} log pages (cap ${MAX_CHUNKS}) — volume unknown; use a shorter --window`,
    };
  }
  const topic = version === "v2" ? SWAP_V2 : SWAP_V3;
  const coder = AbiCoder.defaultAbiCoder();
  // V2 Swap(sender indexed, amount0In, amount1In, amount0Out, amount1Out, to indexed)
  // has 2 indexed params, so data holds exactly 4 uint256 words (no trailing address).
  const types = version === "v2"
    ? ["uint256", "uint256", "uint256", "uint256"]
    : ["int256", "int256", "uint160", "uint128", "int24"];
  let sum0 = 0n, sum1 = 0n, swaps = 0, failed = 0;
  for (let start = from; start <= to; start += CHUNK_BLOCKS) {
    const end = Math.min(to, start + CHUNK_BLOCKS - 1);
    let logs: any[] | null = null;
    for (const url of urls) {
      try {
        logs = await rpcCall<any[]>(url, "eth_getLogs", [{
          address: pool,
          fromBlock: `0x${start.toString(16)}`,
          toBlock: `0x${end.toString(16)}`,
          topics: [topic],
        }], LOG_TIMEOUT_MS);
        break;
      } catch { /* next endpoint */ }
    }
    if (!logs) { failed++; continue; }
    for (const l of logs) {
      try {
        const d = coder.decode(types, l.data);
        if (version === "v2") {
          // amount0In, amount1In, amount0Out, amount1Out, to
          sum0 += BigInt(d[0]) + BigInt(d[2]);
          sum1 += BigInt(d[1]) + BigInt(d[3]);
        } else {
          // amount0, amount1, sqrtPriceX96, liquidity, tick (signed deltas)
          sum0 += BigInt(d[0]) < 0n ? -BigInt(d[0]) : BigInt(d[0]);
          sum1 += BigInt(d[1]) < 0n ? -BigInt(d[1]) : BigInt(d[1]);
        }
        swaps++;
      } catch { /* ignore malformed log */ }
    }
  }
  return {
    sum0, sum1, swaps, complete: failed === 0,
    detail: failed ? `partial log scan — ${failed}/${chunks} page(s) failed` : `${swaps} swaps`,
  };
}

const usd = (n: number | null): string =>
  n == null ? "unknown" : `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
const pct = (n: number | null, digits = 2): string =>
  n == null ? "unknown" : `${n.toFixed(digits)}%`;
const compact = (n: number | null, digits = 6): string =>
  n == null ? "unknown" : Number(n.toPrecision(digits)).toString();

interface PoolProbe {
  version: "v2" | "v3" | null;
  first: Awaited<ReturnType<typeof mcAggregate>>;
}

async function probePoolVersion(pool: string, urls: string[]): Promise<PoolProbe> {
  const poolSpecs: CallSpec[] = [
    { key: "token0", to: pool, iface: POOL, fn: "token0" },
    { key: "token1", to: pool, iface: POOL, fn: "token1" },
    { key: "fee", to: pool, iface: POOL, fn: "fee" },
    { key: "getReserves", to: pool, iface: POOL, fn: "getReserves" },
    { key: "slot0", to: pool, iface: POOL, fn: "slot0" },
    { key: "liquidity", to: pool, iface: POOL, fn: "liquidity" },
    { key: "totalSupply", to: pool, iface: POOL, fn: "totalSupply" },
  ];
  const first = await mcAggregate(urls, poolSpecs, SCAN_TIMEOUT_MS);
  const addr = (key: string): string | null => {
    const v = first.reads[key]?.[0];
    return typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : null;
  };
  const t0 = addr("token0"), t1 = addr("token1");
  const hasReserves = !!first.reads.getReserves;
  const hasSlot0 = !!first.reads.slot0 && !!first.reads.fee && !!first.reads.liquidity;
  const version: "v2" | "v3" | null =
    t0 && t1 && t0 !== t1 && t0 !== ZERO && t1 !== ZERO
      ? (hasSlot0 && !hasReserves ? "v3" : hasReserves && !hasSlot0 ? "v2" : null)
      : null;
  return { version, first };
}

/** Full read-only report for one known pool; returns 0 on success. */
async function inspectPool(
  pool: string, opts: LpInspectArgs, chain: ChainProfile, urls: string[],
  preProbe?: PoolProbe, headerNote?: string
): Promise<number> {
  console.log(chalk.gray(`  Pool: ${pool}  ·  window ${opts.window}  ·  read-only${headerNote ? `  ·  ${headerNote}` : ""}`));
  const { version, first } = preProbe ?? await probePoolVersion(pool, urls);
  const addr = (key: string): string | null => {
    const v = first.reads[key]?.[0];
    return typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : null;
  };
  const t0 = addr("token0"), t1 = addr("token1");
  if (!version) {
    console.log(chalk.red(`  ✗ UNKNOWN — pool version not recognised (v4 / non-pool / unreadable).`));
    console.log(chalk.gray(`    RPC: ${first.coverage}${first.disagreement ? " · rpc-disagreement" : ""}`));
    console.log(chalk.gray("    Only v2 (getReserves) and v3 (slot0/fee/liquidity) pools are supported; nothing was signed.\n"));
    return 2;
  }
  const feePips = version === "v3" ? Number(first.reads.fee?.[0]) : null;
  const feePct = feePips != null ? feePips / 10_000 : 0.30; // v2 classic = 0.30%
  console.log(chalk.gray(`  Version:  Uniswap ${version === "v2" ? "V2-style" : "V3-style"}${version === "v3" ? ` · fee ${feePips} pips (${feePct}%)` : ` · fee ${feePct}% (v2 assumed)`}`));

  const second = await mcAggregate(urls, [
    ...[t0!, t1!].flatMap((t) => [
      { key: `${t}:symbol`, to: t, iface: TOKEN, fn: "symbol" },
      { key: `${t}:decimals`, to: t, iface: TOKEN, fn: "decimals" },
      { key: `${t}:owner`, to: t, iface: TOKEN, fn: "owner" },
      { key: `${t}:balanceOf`, to: t, iface: TOKEN, fn: "balanceOf", args: [pool] },
    ]),
  ], SCAN_TIMEOUT_MS);
  const coverage = `${first.coverage}; meta ${second.coverage}${first.disagreement || second.disagreement ? " · rpc-disagreement" : ""}`;
  const meta = (t: string, fn: string): any => second.reads[`${t}:${fn}`]?.[0] ?? null;
  const dec = (t: string): number | null => {
    const d = meta(t, "decimals");
    return d == null ? null : Number(d);
  };
  const sym = (t: string): string | null => {
    const s = meta(t, "symbol");
    return typeof s === "string" && s.trim() ? s.trim().slice(0, 16) : null;
  };
  const d0 = dec(t0!), d1 = dec(t1!);
  const s0 = sym(t0!), s1 = sym(t1!);
  const bal0 = (() => { try { return BigInt(meta(t0!, "balanceOf") ?? 0); } catch { return null; } })();
  const bal1 = (() => { try { return BigInt(meta(t1!, "balanceOf") ?? 0); } catch { return null; } })();
  const res = first.reads.getReserves;
  const raw0 = version === "v2" && res ? BigInt(res[0]) : bal0;
  const raw1 = version === "v2" && res ? BigInt(res[1]) : bal1;
  const amt0 = d0 != null && raw0 != null ? Number(raw0) / 10 ** d0 : null;
  const amt1 = d1 != null && raw1 != null ? Number(raw1) / 10 ** d1 : null;

  // Prices: OpenSea first, then pool-implied spot when exactly one side is priced.
  const apiKey = process.env.OPENSEA_API_KEY?.trim() || "";
  let p0: number | null = apiKey ? await fetchTokenUsdPrice(chain.key, t0!, apiKey) : null;
  let p1: number | null = apiKey ? await fetchTokenUsdPrice(chain.key, t1!, apiKey) : null;
  const spotRaw = first.reads.slot0?.[0];
  let spot1Per0: number | null = null;
  if (version === "v2" && amt0 && amt0 > 0 && amt1 != null) spot1Per0 = amt1 / amt0;
  if (version === "v3" && spotRaw != null) {
    try {
      const s = Number(BigInt(spotRaw)) / 2 ** 96;
      if (s > 0 && d0 != null && d1 != null) spot1Per0 = s * s * 10 ** (d0 - d1);
    } catch { /* spot unknown */ }
  }
  const notes: string[] = [];
  if (apiKey && p0 == null && p1 == null) notes.push("OpenSea returned no USD prices for either token");
  if (!apiKey) notes.push("set OPENSEA_API_KEY to read USD prices, TVL, volume and fee APR");
  if (version === "v2") notes.push("v2 fee tier assumed 0.30% — verify the actual pool fee before providing liquidity");
  const implied = (known: number | null, other: number | null): number | null =>
    known != null && other == null && spot1Per0 != null && spot1Per0 > 0
      // spot1Per0 = USD price ratio when units are aligned; p1 = p0 / spot, p0 = p1 * spot
      ? (known === p0 ? known / spot1Per0 : known * spot1Per0) : null;
  if (p0 != null && p1 == null) {
    const derived = implied(p0, p1);
    if (derived != null) { p1 = derived; notes.push(`${s1 ?? "token1"} price implied from pool spot (manipulable in thin pools)`); }
  } else if (p1 != null && p0 == null) {
    const derived = implied(p1, p0);
    if (derived != null) { p0 = derived; notes.push(`${s0 ?? "token0"} price implied from pool spot (manipulable in thin pools)`); }
  }
  const t0Info: LpTokenInfo = { address: t0!, symbol: s0, usdPrice: p0 };
  const t1Info: LpTokenInfo = { address: t1!, symbol: s1, usdPrice: p1 };
  const tvlUsd = p0 != null && p1 != null && amt0 != null && amt1 != null
    ? amt0 * p0 + amt1 * p1 : null;

  console.log(`  Token0:   ${s0 ?? "unknown"} (${t0}) · price ${usd(p0)}`);
  console.log(`  Token1:   ${s1 ?? "unknown"} (${t1}) · price ${usd(p1)}`);
  if (spot1Per0 != null) {
    console.log(chalk.gray(`  Spot:     1 ${s0 ?? "token0"} = ${compact(spot1Per0)} ${s1 ?? "token1"} (pool ${version} state)`));
  }
  console.log(`  TVL:      ${usd(tvlUsd)}${amt0 != null && amt1 != null ? chalk.gray(`  (${compact(amt0)} ${s0 ?? "t0"} / ${compact(amt1)} ${s1 ?? "t1"})`) : ""}`);

  // Swap-log volume over the requested window.
  const windowSec = WINDOW_SECONDS[opts.window];
  let swapDetail = "block range unreadable";
  let volumeUsd: number | null = null;
  try {
    const range = await deriveBlockRange(urls, windowSec);
    const swaps = await scanSwapVolume(urls, pool, version, range.from, range.to);
    swapDetail = swaps.detail;
    if (swaps.complete && p0 != null && p1 != null && d0 != null && d1 != null) {
      // Both sides of each swap counted, halved to approximate one-sided USD volume.
      volumeUsd = ((Number(swaps.sum0) / 10 ** d0) * p0 + (Number(swaps.sum1) / 10 ** d1) * p1) / 2;
    }
  } catch (e: any) {
    swapDetail = e?.message ?? String(e);
  }
  const windowDays = windowSec / 86400;
  const apr = feeAprPct(volumeUsd, tvlUsd, feePct, windowDays);
  console.log(`  Volume (${opts.window}): ${usd(volumeUsd)}${chalk.gray(`  (${swapDetail}; two-sided halved)`)}`);
  console.log(`  Fee APR:  ${pct(apr, 2)} annualised from ${opts.window} window`);
  if (apr != null) console.log(chalk.gray("            trailing window annualisation is noisy and excludes IL and gas"));

  // Capability flags on both tokens + the pool contract.
  const flags = new Set<string>();
  for (const addrToCheck of [t0!, t1!, pool]) {
    try {
      const code = await rpcCall<string>(urls[0], "eth_getCode", [addrToCheck, "latest"], SCAN_TIMEOUT_MS);
      const owner = addrToCheck === pool ? null : (meta(addrToCheck, "owner") as string | null);
      for (const f of await capabilityFlags(typeof code === "string" ? code : "", owner)) flags.add(f);
    } catch { notes.push(`bytecode unreadable for ${addrToCheck.slice(0, 10)}… — safety unknown`); }
  }
  const risk = classifyLpRisk({
    tvlUsd, volumeUsd, feePct, windowDays, token0: t0Info, token1: t1Info,
    flags: [...flags],
  });
  const tierColor = risk.tier === "low" ? chalk.green
    : risk.tier === "medium" ? chalk.yellow
      : chalk.red;
  console.log(`  Risk:     ${tierColor(risk.tier.toUpperCase())} — ${LP_TIER_POLICY[risk.tier]}`);
  for (const r of risk.reasons) console.log(chalk.gray(`            · ${r}`));

  // Full-range position scenario: IL vs break-even turnover.
  const il = ilScenarios(opts.priceMovePct);
  const ilWorstUsd = opts.positionUsd == null || il.worstIlPct == null
    ? null : opts.positionUsd * Math.abs(il.worstIlPct) / 100;
  const feeUsd = opts.positionUsd != null
    ? positionFeeUsd(opts.positionUsd, volumeUsd, tvlUsd, feePct) : null;
  const breakEven = breakEvenTurnoverUsd(tvlUsd, feePct, il.worstIlPct);
  if (opts.positionUsd != null || opts.priceMovePct !== 20) {
    console.log(chalk.bold.white("\nFull-range scenario"));
    console.log(`  Position: $${opts.positionUsd?.toFixed(2) ?? "unknown"} · price move ${opts.priceMovePct}% up (${pct(il.ilUpPct)}) / ${pct(-opts.priceMovePct / (1 + opts.priceMovePct / 100))} down (${pct(il.ilDownPct)})`);
    console.log(`  Divergence loss vs HODL: ${pct(il.worstIlPct)} (${usd(ilWorstUsd)} on position)`);
    console.log(`  Fee income over ${opts.window}: ${usd(feeUsd)} · break-even pool turnover: ${usd(breakEven)}${breakEven != null && tvlUsd ? ` (${(breakEven / tvlUsd).toFixed(2)}× TVL)` : ""}`);
  }

  console.log(chalk.gray(`\n  RPC: ${coverage}`));
  if (flags.size) {
    const warns = [...flags].filter((f) => f.startsWith("warn:"));
    const notices = [...flags].filter((f) => f.startsWith("notice:"));
    if (warns.length) console.log(chalk.yellow(`  Flags: ${warns.join(", ")}`));
    if (notices.length) console.log(chalk.gray(`  Notices: ${notices.join(", ")}`));
  }
  if (notes.length) for (const n of notes) console.log(chalk.gray(`  Note: ${n}`));
  console.log(chalk.gray("  Read-only — no wallet loaded, nothing signed or sent."));
  console.log(chalk.gray("  LP beats HODL only in choppy, high-volume markets; in a trend HODL wins, in a dump cash wins."));
  console.log(chalk.gray("  Figures are a full-range baseline; concentrated v3 ranges earn more in-range but suffer larger IL and stop earning outside their ticks.\n"));
  return 0;
}

export async function runLpInspectCli(args: string[]): Promise<number> {
  let opts: LpInspectArgs;
  try {
    opts = parseLpInspectArgs(args);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`));
    return 2;
  }
  const chain: ChainProfile | undefined = resolveChain(opts.chain);
  if (!chain) {
    console.error(chalk.red(`❌ Unknown chain "${opts.chain}".\n`));
    return 2;
  }
  const urls = resolveRpcsForChain(chain.key, opts.rpc).urls;
  if (!urls.length) {
    console.error(chalk.red(`❌ No RPC endpoints for ${chain.key}.\n`));
    return 2;
  }
  const target = opts.target.toLowerCase();
  console.log(chalk.bold.white(`\nLP inspect — ${chain.name} (${chain.key})`));

  // 1. Direct pool address: unchanged behaviour.
  const probe = await probePoolVersion(target, urls);
  if (probe.version) return inspectPool(target, opts, chain, urls, probe);

  // 2. Token CA: discover its v2/v3 pools on-chain, then inspect the deepest.
  console.log(chalk.gray(`  ${target} is not a recognised v2/v3 pool — discovering pools for this token CA…`));
  const found = await findTokenPools(target, chain, urls, { scanBlocks: opts.scanBlocks });
  if (!found.pools.length) {
    console.log(chalk.yellow(`\n  UNKNOWN — no v2/v3 pools found for token ${target} on ${chain.key}.`));
    console.log(chalk.gray(`    ${found.detail} · ${found.coverage}${found.partial ? " · partial" : ""}`));
    console.log(chalk.gray(`    To seed the first pool: npm start -- --lp-create ${target} --chain ${chain.key} … --dry-run\n`));
    return 1;
  }
  console.log(chalk.bold.white(`\n  Found ${found.pools.length} pool(s) on-chain for ${target}`));
  console.log(chalk.gray(`    ${found.detail} · ${found.coverage}${found.partial ? " · PARTIAL (window capped or failed pages)" : ""}`));
  for (const [i, c] of found.pools.entries()) {
    console.log(chalk.gray(
      `    ${i + 1}) ${c.address} · ${c.dex} v${c.version} · ` +
      `fee ${c.feePips == null ? "unknown" : `${c.feePips / 10_000}%`} · ` +
      `${c.sources.join("+")} · depth ${c.depthScore == null ? "unknown" : c.depthScore.toExponential(2)}`
    ));
  }
  const picked = found.pools.slice(0, opts.top);
  let code = 0;
  for (const [i, c] of picked.entries()) {
    console.log(chalk.bold.white(`\n[${i + 1}/${picked.length}] ${c.dex} (${c.version})`));
    const r = await inspectPool(c.address, opts, chain, urls, undefined,
      `token CA ${target.slice(0, 10)}… · ${c.sources.join("+")}`);
    if (r !== 0) code = r;
  }
  if (found.pools.length > picked.length) {
    console.log(chalk.gray(
      `\n  ${found.pools.length - picked.length} more pool(s) not inspected; ` +
      `raise --top (max 10) or run --lp-inspect <pool> --chain ${chain.key}.\n`
    ));
  }
  return code;
}
