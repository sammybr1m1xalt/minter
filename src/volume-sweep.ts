// ── Thin-liquidity / high-volume ERC-20 sweep (read-only) ─────────────────────
//
// Answers one specific screen: which actively traded ERC-20s have liquidity
// that is NOT more than 10–20% of their market cap, with high volume across
// 5m / 1h / 4h / 24h timeframes?
//
// Candidates come from --tokens-hot's on-chain discovery (Transfer-from-zero
// + V2 PairCreated + V3 PoolCreated), or from an explicit --tokens list.
// Enrichment uses OpenSea's indexed token details, multi-window activity stats
// and liquidity pools. Every required datum is explicit; a missing market cap,
// liquidity figure or window stays `unknown`, never a fabricated zero (an
// OMITTED requested activity window is the one documented exception: OpenSea
// defines it as zero trades in that window).

import chalk from "chalk";
import { CHAINS, resolveChain } from "./chains";
import { resolveHotChains } from "./hot-cli";
import { resolveRpcsForChain } from "./rpc-resolver";
import { scanTokenChain } from "./token-hot";
import { getValidApiKey } from "./opensea-key";
import { buildOnchainSweepRow } from "./onchain-sweep";
import { swallow } from "./swallow";
import { noStatedChain, statedChain } from "./chain-choice";

const OPENSEA_BASE = "https://api.opensea.io";
const WINDOW_SECONDS: Record<string, number> = {
  "5m": 300, "15m": 900, "30m": 1800, "1h": 3600,
  "4h": 14400, "6h": 21600, "12h": 43200,
};
const VOL_WINDOWS = ["5m", "1h", "4h", "24h"] as const;
type VolWindow = typeof VOL_WINDOWS[number];
const ENRICH_CONCURRENCY = 5;

export interface VolumeSweepArgs {
  chains: string[];
  window: string;
  tokens: string[];
  top: number;
  maxLiquidityMcapPct: number;
  minVolumeMcapPct: number;
  minVolume24hUsd: number | null;
  allWindows: boolean;
  rpc: string[];
  source: "auto" | "opensea" | "onchain";
  nativeUsd: number | null;
}

export function parseVolumeSweepArgs(argv: string[]): VolumeSweepArgs {
  const out: VolumeSweepArgs = {
    chains: [], window: "15m", tokens: [], top: 15,
    maxLiquidityMcapPct: 20, minVolumeMcapPct: 10,
    minVolume24hUsd: null, allWindows: false, rpc: [],
    source: "auto", nativeUsd: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (flag: string): string => {
      const raw = argv[++i];
      if (raw === undefined || raw === "" || raw.startsWith("-")) throw new Error(`${flag} requires a value.`);
      return raw;
    };
    if (a === "--chain" || a === "--chains") {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("-")) throw new Error(`${a} requires a value.`);
      const picked: string[] = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) picked.push(...argv[++i].split(","));
      const keys = picked.map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (!keys.length) throw new Error(`${a} requires at least one chain key.`);
      out.chains.push(...keys);
    } else if (a === "--window") out.window = value(a).toLowerCase();
    else if (a === "--tokens") {
      for (const raw of value(a).split(",")) {
        const t = raw.trim().toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(t)) throw new Error(`Invalid token address in --tokens: "${raw}".`);
        out.tokens.push(t);
      }
    } else if (a === "--top") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 1 || n > 50) throw new Error("--top must be 1..50.");
      out.top = n;
    } else if (a === "--max-liquidity-mcap-pct" || a === "--max-liq-mcap") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error("--max-liquidity-mcap-pct must be 0..100.");
      out.maxLiquidityMcapPct = n;
    } else if (a === "--min-volume-mcap-pct") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n < 0) throw new Error("--min-volume-mcap-pct must be non-negative.");
      out.minVolumeMcapPct = n;
    } else if (a === "--min-volume-usd") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n < 0) throw new Error("--min-volume-usd must be non-negative.");
      out.minVolume24hUsd = n;
    } else if (a === "--all-windows") out.allWindows = true;
    else if (a === "--rpc") out.rpc.push(value(a));
    else if (a === "--source") {
      const s = value(a).toLowerCase();
      if (s !== "auto" && s !== "opensea" && s !== "onchain") {
        throw new Error("--source must be auto, opensea or onchain.");
      }
      out.source = s;
    } else if (a === "--native-usd") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n <= 0) throw new Error("--native-usd must be positive.");
      out.nativeUsd = n;
    }
    else throw new Error(`Unknown --volume-sweep option: ${a}`);
  }
  if (!(out.window in WINDOW_SECONDS)) {
    throw new Error(`Unknown --window "${out.window}". Use ${Object.keys(WINDOW_SECONDS).join(", ")}.`);
  }
  return out;
}

export interface SweepRow {
  chain: string;
  address: string;
  symbol: string | null;
  status: string | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  liquidityMcapPct: number | null;
  volumes: Record<VolWindow, number | null>;
  volumeMcapPcts: Record<VolWindow, number | null>;
  vol24hToLiq: number | null;
  /** True when a required stats/pools/details call failed (not just one field). */
  unknownData: boolean;
  /** Where this row's numbers came from. */
  source?: "opensea" | "onchain";
  /** Honest data warnings (e.g. rejected implausible OpenSea reserve). */
  warnings?: string[];
}

export interface SweepVerdict {
  ok: boolean;
  reasons: string[];
  score: number | null;
}

const num = (v: unknown): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Pure screen + ranking. Reads nothing. */
export function screenVolumeSweep(row: SweepRow, opts: {
  maxLiquidityMcapPct: number;
  minVolumeMcapPct: number;
  minVolume24hUsd: number | null;
  allWindows: boolean;
}): SweepVerdict {
  const reasons: string[] = [];
  if (row.liquidityMcapPct == null) reasons.push("liquidity/mcap unknown (missing market cap or pool reserves)");
  else if (row.liquidityMcapPct > opts.maxLiquidityMcapPct) {
    reasons.push(`liquidity is ${row.liquidityMcapPct.toFixed(2)}% of mcap (cap ${opts.maxLiquidityMcapPct}%)`);
  }
  const pcts = VOL_WINDOWS.map((w) => row.volumeMcapPcts[w]).filter((v): v is number => v != null);
  if (!pcts.length) reasons.push("volume/mcap unknown across all windows");
  else {
    const measured = opts.allWindows ? Math.min(...pcts) : Math.max(...pcts);
    const label = opts.allWindows ? "every window" : "best window";
    if (measured < opts.minVolumeMcapPct) {
      reasons.push(`${label} volume/mcap ${measured.toFixed(2)}% is below ${opts.minVolumeMcapPct}%`);
    }
  }
  if (opts.minVolume24hUsd != null) {
    const v24 = row.volumes["24h"];
    if (v24 == null) reasons.push("24h volume unknown");
    else if (v24 < opts.minVolume24hUsd) reasons.push(`24h volume $${Math.round(v24)} is below $${opts.minVolume24hUsd}`);
  }
  return {
    ok: reasons.length === 0,
    reasons,
    score: row.liquidityMcapPct == null || !pcts.length
      ? null
      : (opts.allWindows ? Math.min(...pcts) : Math.max(...pcts)) / Math.max(row.liquidityMcapPct, 0.01),
  };
}

async function getJson(path: string, apiKey: string, timeoutMs = 8_000): Promise<any | null> {
  try {
    const res = await fetch(`${OPENSEA_BASE}${path}`, {
      headers: { accept: "application/json", "x-api-key": apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    swallow(e, "volume-sweep.ts:getJson");
    return null;
  }
}

export async function fetchSweepRow(
  chain: string, address: string, apiKey: string
): Promise<SweepRow> {
  const base = `/api/v2/chain/${encodeURIComponent(chain)}/token/${encodeURIComponent(address)}`;
  const [details, stats, pools] = await Promise.all([
    getJson(base, apiKey),
    getJson(`${base}/activity/stats?windows=${VOL_WINDOWS.join(",")}`, apiKey),
    getJson(`${base}/liquidity-pools`, apiKey),
  ]);
  const volumes = {} as Record<VolWindow, number | null>;
  const volumeMcapPcts = {} as Record<VolWindow, number | null>;
  const warnings: string[] = [];
  const marketCapUsd = num(details?.stats?.market_cap_usd);
  const reserves: (number | null)[] = Array.isArray(pools?.pools)
    ? (pools.pools as any[]).map((p) => num(p?.total_reserve_usd))
    : [];
  // OpenSea occasionally returns raw token units in `total_reserve_usd`
  // (observed 2.1e17 for a WETH pool). Reject implausible values as unknown
  // rather than letting one bad pool poison the max() and the ranking.
  const plausible = reserves.filter((n): n is number =>
    n != null && n > 0 && n < 1e15 && (marketCapUsd == null || marketCapUsd <= 0 || n < marketCapUsd * 1000));
  if (reserves.length && plausible.length < reserves.length) {
    warnings.push(`ignored ${reserves.length - plausible.length} implausible OpenSea reserve figure(s)`);
  }
  const liquidityUsd = plausible.length ? Math.max(...plausible) : null;
  const liquidityMcapPct = liquidityUsd != null && marketCapUsd != null && marketCapUsd > 0
    ? liquidityUsd / marketCapUsd * 100 : null;
  for (const w of VOL_WINDOWS) {
    // OpenSea docs: an omitted requested window means zero trades in that window.
    const v = stats?.windows ? (num(stats.windows[w]?.volume_usd) ?? 0) : null;
    volumes[w] = v;
    volumeMcapPcts[w] = v != null && marketCapUsd != null && marketCapUsd > 0
      ? v / marketCapUsd * 100 : null;
  }
  return {
    chain, address,
    symbol: typeof details?.symbol === "string" ? details.symbol.slice(0, 12) : null,
    status: typeof details?.status === "string" ? details.status : null,
    marketCapUsd,
    liquidityUsd,
    liquidityMcapPct,
    volumes,
    volumeMcapPcts,
    vol24hToLiq: volumes["24h"] != null && liquidityUsd != null && liquidityUsd > 0
      ? volumes["24h"] / liquidityUsd : null,
    unknownData: !details || !stats || !pools || (reserves.length > 0 && liquidityUsd == null),
    source: "opensea",
    warnings,
  };
}

const usd = (n: number | null): string =>
  n == null ? "unknown" : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M`
    : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n.toFixed(0)}`;
const p = (n: number | null): string => n == null ? "unknown" : `${n.toFixed(1)}%`;
const pad = (s: string, n: number) => s.length >= n ? s.slice(0, n - 1) + "…" : s.padEnd(n);

export async function runVolumeSweepCli(
  args: string[], onResult?: (hits: Array<{ row: SweepRow; verdict: SweepVerdict }>) => void
): Promise<number> {
  let opts: VolumeSweepArgs;
  try {
    opts = parseVolumeSweepArgs(args);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`));
    return 2;
  }
  // A sweep reads volume on one named chain; it does not pick one for you.
  const chainKeys = opts.chains.length ? opts.chains : [statedChain(null).key].filter(Boolean) as string[];
  if (!chainKeys.length) {
    console.error(chalk.red(`\n❌ ${noStatedChain("--volume-sweep")}\n`));
    return 2;
  }
  const { chains: resolved, unknown } = resolveHotChains(chainKeys);
  if (unknown) {
    console.error(chalk.red(`❌ Unknown chain "${unknown}". Known: ${CHAINS.map((c) => c.key).join(", ")}\n`));
    return 2;
  }
  let apiKey = "";
  if (opts.source !== "onchain") {
    const keyResult = await getValidApiKey({ timeoutMs: 8_000, wallets: 1 });
    apiKey = keyResult?.api_key ?? process.env.OPENSEA_API_KEY?.trim() ?? "";
    if (!apiKey && opts.source === "opensea") {
      console.error(chalk.red("\n❌ No usable OpenSea API key — use --source auto or --source onchain for the on-chain fallback. Nothing was sent.\n"));
      return 2;
    }
    if (!apiKey) console.log(chalk.yellow("  No OpenSea key — falling back to bounded on-chain reads."));
  }

  const rows: SweepRow[] = [];
  for (const chain of resolved) {
    const urls = resolveRpcsForChain(chain.key, opts.rpc).urls;
    let candidates = opts.tokens;
    if (!candidates.length) {
      if (!urls.length) {
        console.log(chalk.yellow(`\n${chain.key}: UNKNOWN — no RPC configured.`));
        continue;
      }
      try {
        const scan = await scanTokenChain(urls, WINDOW_SECONDS[opts.window], chain.key);
        if (!scan.ok) {
          console.log(chalk.yellow(`\n${chain.key}: UNKNOWN — ${scan.detail}`));
          continue;
        }
        candidates = scan.candidates.slice(0, opts.top).map((c) => c.address);
        console.log(chalk.gray(`  ${chain.key}: ${scan.candidates.length} on-chain ERC-20 candidate(s) in ${opts.window}; enriching top ${candidates.length}`));
      } catch (e: any) {
        console.log(chalk.yellow(`\n${chain.key}: UNKNOWN — ${e?.message ?? e}`));
        continue;
      }
    } else if (resolveChain(chain.key) && candidates.length) {
      console.log(chalk.gray(`  ${chain.key}: enriching ${candidates.length} explicit token(s)`));
    }

    const enriched: SweepRow[] = new Array(candidates.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(ENRICH_CONCURRENCY, candidates.length) }, async () => {
      while (cursor < candidates.length) {
        const i = cursor++;
        const addr = candidates[i];
        if (opts.source === "onchain" || (opts.source === "auto" && !apiKey)) {
          enriched[i] = await buildOnchainSweepRow(chain, addr, urls, opts.nativeUsd);
          continue;
        }
        const osRow = await fetchSweepRow(chain.key, addr, apiKey);
        if (opts.source === "opensea" || !osRow.unknownData) {
          enriched[i] = osRow;
          continue;
        }
        // auto: OpenSea was missing or returned implausible reserves — fall back
        // to bounded on-chain reads rather than dropping the token or guessing.
        const chainRow = await buildOnchainSweepRow(chain, addr, urls, opts.nativeUsd);
        chainRow.warnings = [...(osRow.warnings ?? []), ...chainRow.warnings];
        enriched[i] = chainRow;
      }
    }));
    rows.push(...enriched);
  }

  if (!rows.length) {
    console.log(chalk.yellow("\n  No candidates could be enriched — nothing to rank. Nothing was sent.\n"));
    return 1;
  }
  const verdicts = rows.map((row) => ({
    row, v: screenVolumeSweep(row, opts),
  }));
  verdicts.sort((a, b) => (b.v.score ?? -1) - (a.v.score ?? -1));
  const hits = verdicts.filter((e) => e.v.ok);
  onResult?.(hits.map((e) => ({ row: e.row, verdict: e.v })));

  console.log(chalk.bold.white(
    `\nThin-liquidity / high-volume sweep — liquidity <= ${opts.maxLiquidityMcapPct}% of mcap, ` +
    `${opts.allWindows ? "every" : "any"} window volume/mcap >= ${opts.minVolumeMcapPct}% ` +
    `[source: ${opts.source}]`
  ));
  console.log(chalk.gray(
    `  ${hits.length} of ${rows.length} token(s) passed · ` +
    `${rows.filter((r) => r.unknownData).length} had partial/unknown market data`
  ));
  console.log(chalk.gray(
    "  " + pad("#", 3) + pad("token", 10) + pad("contract (full CA)", 43) +
    pad("mcap", 11) + pad("liq", 10) +
    pad("liq/mcap", 10) + pad("vol5m", 9) + pad("vol1h", 9) + pad("vol4h", 9) +
    pad("vol24h", 9) + "vol24h/liq  status"
  ));
  verdicts.forEach((e, i) => {
    const r = e.row;
    const line = "  " + pad(String(i + 1), 3) +
      pad(r.symbol ?? "unknown", 10) + r.address.padEnd(43) +
      pad(usd(r.marketCapUsd), 11) + pad(usd(r.liquidityUsd), 10) +
      pad(p(r.liquidityMcapPct), 10) +
      pad(usd(r.volumes["5m"]), 9) + pad(usd(r.volumes["1h"]), 9) +
      pad(usd(r.volumes["4h"]), 9) + pad(usd(r.volumes["24h"]), 9) +
      pad(r.vol24hToLiq == null ? "unknown" : `${r.vol24hToLiq.toFixed(1)}×`, 11) +
      pad(r.source === "onchain" ? "chain" : "OS", 6) +
      (e.v.ok ? chalk.green("PASS") : chalk.gray("skip")) +
      (r.status ? chalk.gray(` ${r.status}`) : "");
    console.log(line);
  });
  if (hits.length) {
    console.log(chalk.bold.white("\nTop matches (ranked by volume/mcap ÷ liquidity/mcap)"));
    for (const { row, v } of hits.slice(0, 10)) {
      console.log(chalk.green(`  ${row.address} (${row.symbol ?? "unknown"} on ${row.chain})`) +
        chalk.gray(` · liq ${p(row.liquidityMcapPct)} of mcap · 24h vol ${usd(row.volumes["24h"])}` +
          ` (${p(row.volumeMcapPcts["24h"])} of mcap) · score ${v.score?.toFixed(1)} · ${row.source === "onchain" ? "on-chain" : "OpenSea"}`));
    }
  }
  const warned = verdicts.filter((e) => e.row.warnings?.length && (e.v.ok || e === verdicts[0]));
  for (const { row } of warned.slice(0, 3)) {
    console.log(chalk.yellow(`  ${row.address} notes: ${[...new Set(row.warnings!)].slice(0, 3).join("; ")}`));
  }
  // Every discovered CA is printed in full (copyable) — never truncated — so
  // the operator can research any candidate outside this screen.
  console.log(chalk.bold.white("\nDiscovered contract addresses (full CAs, copyable)"));
  for (const [i, { row, v }] of verdicts.entries()) {
    console.log(chalk.gray(
      `  ${String(i + 1).padStart(2)}) ${row.address} · ${row.symbol ?? "unknown"} on ${row.chain} · ` +
      `${v.ok ? chalk.green("PASS") : "skip"} · ${row.source === "onchain" ? "on-chain" : "OpenSea"}` +
      (row.status ? ` · ${row.status}` : "")
    ));
  }
  if (!onResult) console.log(chalk.gray("\n  Read-only — no wallet loaded, nothing signed."));
  console.log(chalk.gray("  Screen only: thin liquidity + high turnover means high price impact, sandwiching and rug risk,"));
  console.log(chalk.gray("  and OpenSea's indexed volume/mcap/liquidity can lag. Inspect with --lp-inspect before any trade.\n"));
  return 0;
}
