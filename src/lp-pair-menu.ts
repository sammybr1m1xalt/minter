// ── Runtime-verified counterpart token & existing-pool menus for LP wizard ────
//
// No hardcoded "top 5 stables": candidates come from (a) the verified stable
// addresses recorded in lp-find.ts and (b) counterpart ERC-20s actually seen in
// on-chain factory getters / creation logs for the target token. Every symbol,
// decimals and pool address is read live (eth_call via Multicall3) and printed
// in full, so the operator can copy any CA and research it outside the CLI.
// Native gas is clearly labelled as auto-wrapped for V2/V3 (native is not an
// ERC-20 pool token there); V4 Infinity CL can use address(0) natively.

import chalk from "chalk";
import { Interface } from "ethers";
import type { ChainProfile } from "./chains";
import { resolveDex } from "./lp-dexes";
import { findTokenPools, VERIFIED_STABLES, type PoolCandidate } from "./lp-find";
import { mcAggregate, type CallSpec } from "./lp-multicall";
import { WRAPPED_NATIVE_TOKENS } from "./site-scanner";
import { askChoice, askText } from "./prompt";
import { swallow } from "./swallow";

export type LpPoolType = "v2" | "v3" | "v4";

const ZERO = "0x" + "0".repeat(40);
const RAW = "__RAW__";
const META = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const STABLE_SYMBOL = /usd|dai|eurc|eurs|frax|gho|lusd/i;

export interface DiscoveredPool {
  pool: string;
  pairToken: string;
  feePct: number | null;
  depthScore: number | null;
  dex: string;
  symbol: string | null;
}

export interface PairSelection {
  pairToken: string;
  feePct: number | null;
  pool: string | null;
  symbol: string | null;
}

function parseStringResult(raw: any[] | undefined): string | null {
  const v = raw?.[0];
  if (typeof v === "string") {
    if (/^0x[0-9a-f]+$/i.test(v) && v.length > 66) {
      try {
        const s = META.decodeFunctionResult("symbol", v)[0];
        return typeof s === "string" && s.trim() ? s.trim().slice(0, 16) : null;
      } catch (e) { swallow(e, "lp-pair-menu.ts:parseStringResult"); return null; }
    }
    return v.trim() ? v.trim().slice(0, 16) : null;
  }
  return null;
}

function parseDecimalsResult(raw: any[] | undefined): number | null {
  const v = raw?.[0];
  if (typeof v === "bigint" || typeof v === "number") return Number(v);
  if (typeof v === "string" && /^0x[0-9a-f]+$/i.test(v) && v.length > 66) {
    try { return Number(META.decodeFunctionResult("decimals", v)[0]); }
    catch (e) { swallow(e, "lp-pair-menu.ts:parseDecimalsResult"); return null; }
  }
  return null;
}

function wrappedNativeFor(chain: ChainProfile, poolType: LpPoolType): string {
  const dex = resolveDex({ chain: chain.key, version: poolType });
  return (dex?.wrappedNative || WRAPPED_NATIVE_TOKENS[chain.key]?.[0] || "").toLowerCase();
}

/**
 * Build the verified counterpart menu and the existing-pool menu (V2/V3 supply)
 * from live on-chain reads. Returns honest `detail` when logs are capped/failed.
 */
export async function buildPairMenus(opts: {
  chain: ChainProfile;
  token: string;
  urls: string[];
  mode: "create" | "supply";
  poolType: LpPoolType;
}): Promise<{
  pairChoices: Array<{ label: string; value: string; hint?: string }>;
  poolChoices: Array<{ label: string; value: DiscoveredPool; hint?: string }>;
  detail: string;
}> {
  const { chain, token, urls, poolType } = opts;
  const wrapped = wrappedNativeFor(chain, poolType);
  let found: PoolCandidate[] = [];
  let detail = "";
  try {
    const result = await findTokenPools(token, chain, urls, { scanBlocks: 10_000 });
    found = result.pools;
    detail = `${result.detail} · ${result.coverage}${result.partial ? " · PARTIAL" : ""}`;
  } catch (e: any) {
    detail = `pool discovery failed (${e?.message ?? e}) — showing verified addresses only`;
  }

  const metaMap = new Map<string, { symbol: string | null; decimals: number | null; depth: number }>();
  for (const c of found) {
    const counterpart = c.token0 === token ? c.token1 : c.token1 === token ? c.token0 : null;
    if (!counterpart || counterpart === ZERO || counterpart === token) continue;
    const prev = metaMap.get(counterpart) ?? { symbol: null, decimals: null, depth: 0 };
    if (c.depthScore != null && Number.isFinite(c.depthScore)) prev.depth += c.depthScore;
    metaMap.set(counterpart, prev);
  }
  const known = VERIFIED_STABLES[chain.key] ?? [];
  const knownRank = new Map(known.map((a, i) => [a.toLowerCase(), i]));
  const candidates = [...new Set([
    ...(wrapped ? [wrapped] : []), // read its symbol for pool menu labels
    ...known.map((a) => a.toLowerCase()),
    ...metaMap.keys(),
  ])].filter((a) => a !== token && a !== ZERO).slice(0, 24);

  if (candidates.length) {
    const specs: CallSpec[] = candidates.flatMap((addr) => [
      { key: `${addr}:symbol`, to: addr, iface: META, fn: "symbol" },
      { key: `${addr}:decimals`, to: addr, iface: META, fn: "decimals" },
    ]);
    try {
      const agg = await mcAggregate(urls, specs, 8_000);
      for (const addr of candidates) {
        const symbol = parseStringResult(agg.reads[`${addr}:symbol`]);
        const decimals = parseDecimalsResult(agg.reads[`${addr}:decimals`]);
        metaMap.set(addr, { symbol, decimals, depth: metaMap.get(addr)?.depth ?? 0 });
      }
    } catch (e) { swallow(e, "lp-pair-menu.ts:buildPairMenus");}
  }

  const stableEntries = candidates
    .map((addr) => ({
      addr,
      symbol: metaMap.get(addr)?.symbol ?? null,
      decimals: metaMap.get(addr)?.decimals ?? null,
      depth: metaMap.get(addr)?.depth ?? 0,
      known: knownRank.has(addr),
    }))
    .filter((e) => e.addr !== wrapped && e.symbol && STABLE_SYMBOL.test(e.symbol) &&
      (e.decimals == null || [6, 8, 18].includes(e.decimals)))
    .sort((a, b) =>
      (b.depth > 0 ? 1 : 0) - (a.depth > 0 ? 1 : 0) ||
      (b.known ? 1 : 0) - (a.known ? 1 : 0) ||
      b.depth - a.depth ||
      (knownRank.get(a.addr) ?? 999) - (knownRank.get(b.addr) ?? 999)
    )
    .slice(0, 5);

  const pairChoices: Array<{ label: string; value: string; hint?: string }> = [];
  if (wrapped) {
    const nativeLabel = poolType === "v4"
      ? `Native ${chain.nativeSymbol} (address(0), V4 native currency)`
      : `Native ${chain.nativeSymbol} (auto-wrapped → ${wrappedLabel(chain, wrapped)} for ${poolType.toUpperCase()})`;
    pairChoices.push({
      label: nativeLabel,
      value: poolType === "v4" ? ZERO : wrapped,
      hint: poolType === "v4" ? ZERO : wrapped,
    });
    pairChoices.push({
      label: `${wrappedLabel(chain, wrapped)} (wrapped native)`,
      value: wrapped,
      hint: wrapped,
    });
  }
  for (const e of stableEntries) {
    pairChoices.push({
      label: `${e.symbol}${e.decimals != null ? ` (${e.decimals} dec)` : ""} · ${e.addr}`,
      value: e.addr,
      hint: e.depth > 0
        ? `stable seen in pool(s) with this token · on-chain depth signal ${e.depth.toExponential(2)} (not USD)`
        : `verified stable address on ${chain.key}`,
    });
  }
  pairChoices.push({
    label: "Other — paste a raw counterpart contract address",
    value: RAW,
    hint: "0x + 40 hex",
  });

  const poolChoices: Array<{ label: string; value: DiscoveredPool; hint?: string }> = [];
  if (opts.mode === "supply" && (poolType === "v2" || poolType === "v3")) {
    // Only list pools on the DEX the CLI will resolve for this chain/version,
    // so the offered fee tier and pool are guaranteed compatible.
    const defaultDex = resolveDex({ chain: chain.key, version: poolType })?.dex;
    const pools = found
      .filter((c) => c.version === poolType && (!defaultDex || c.dex === defaultDex))
      .map((c) => {
        const pairToken = c.token0 === token ? c.token1 : c.token1 === token ? c.token0 : null;
        if (!pairToken || pairToken === ZERO || pairToken === token) return null;
        return { c, pairToken };
      })
      .filter((x): x is { c: PoolCandidate; pairToken: string } => Boolean(x))
      .sort((a, b) => (b.c.depthScore ?? -1) - (a.c.depthScore ?? -1))
      .slice(0, 8);
    for (const { c, pairToken } of pools) {
      const symbol = metaMap.get(pairToken)?.symbol ?? null;
      poolChoices.push({
        label: `${symbol ?? "unknown"} ${pairToken} · pool ${c.address}` +
          (c.feePips != null && poolType === "v3" ? ` · fee ${(c.feePips / 10_000).toFixed(2)}%` : ""),
        value: {
          pool: c.address,
          pairToken,
          feePct: poolType === "v3" && c.feePips != null ? c.feePips / 10_000 : null,
          depthScore: c.depthScore,
          dex: c.dex,
          symbol,
        },
        hint: `${c.dex} ${c.version} · depth ${c.depthScore == null ? "unknown" : c.depthScore.toExponential(2)} (not USD)`,
      });
    }
  }
  return { pairChoices, poolChoices, detail };
}

function wrappedLabel(chain: ChainProfile, wrapped: string): string {
  const sym = chain.nativeSymbol === "BNB" ? "WBNB" : `W${chain.nativeSymbol}`;
  return `${sym} (${wrapped})`;
}

/** Ask for the pair via discovered pools (supply) and/or the verified token menu. */
export async function promptPairSelection(opts: {
  chain: ChainProfile;
  token: string;
  urls: string[];
  mode: "create" | "supply";
  poolType: LpPoolType;
}): Promise<PairSelection> {
  const menus = await buildPairMenus(opts);
  console.log(chalk.gray(`  Pair discovery: ${menus.detail}`));

  if (menus.poolChoices.length) {
    const picked = await askChoice(
      `Existing ${opts.poolType.toUpperCase()} pools for this token (choose one to supply, or pick a counterpart token)`,
      [...menus.poolChoices, { label: "None of these — choose a counterpart token", value: null }],
      0
    );
    if (picked) {
      return {
        pairToken: picked.pairToken,
        feePct: picked.feePct,
        pool: picked.pool,
        symbol: picked.symbol,
      };
    }
  }

  const choice = await askChoice(
    opts.poolType === "v4" && opts.mode === "create"
      ? `Which currency1 token pairs with native ${opts.chain.nativeSymbol} in the V4 pool?`
      : "Which token do you want to supply/pair with?",
    menus.pairChoices,
    0
  );
  if (choice !== RAW) {
    return { pairToken: choice, feePct: null, pool: null, symbol: null };
  }
  for (;;) {
    const raw = (await askText("Counterpart ERC-20 contract address (0x + 40 hex)", "")).trim().toLowerCase();
    if (/^0x[0-9a-fA-F]{40}$/.test(raw)) {
      return { pairToken: raw, feePct: null, pool: null, symbol: null };
    }
    console.log(chalk.red("  ✗ Enter a full 0x address (40 hex characters)."));
  }
}
