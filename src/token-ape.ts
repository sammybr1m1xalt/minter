// ── Interactive hot-ERC-20 "ape" flow (`--tokens-ape` / `--tokens-hot`) ───────
//
// Like --hot, but for fungible tokens:
//   1. Scan on-chain ERC-20 activity + enrich each top candidate (on-chain swap
//      logs, Multicall3 screen, OpenSea market data).
//   2. Load wallets (encrypted wallets.json works via the wizard loader) and ask
//      which wallet(s) may sign.
//   3. Ask which numbered token(s) to ape (max 3 per run).
//   4. Print a detailed dossier for each pick: OHLCV candles, OpenSea price /
//      mcap / liquidity / multi-window volume / status, on-chain supply, owner,
//      capability flags and discovered pools.
//   5. Ask the amount to spend in THAT token's chain native gas token.
//   6. Hand off to --token-buy --dry-run first, then broadcast only after an
//      explicit confirmation — all Phase 2 + Phase 3 safety gates stay active.
//
// Read-only until the final confirmed --token-buy broadcast.

import chalk from "chalk";
import { CHAINS } from "./chains";
import { parseTargetRanks, resolveTargetPicks, noTargetLine, windowDriven } from "./hot-cli";
import { askText, askYesNo } from "./prompt";
import { getValidApiKey } from "./opensea-key";
import { scanHotTokens, type HotTokenPick } from "./token-hot";
import { fetchTokenOhlcv } from "./token-profit";
import { runTokenBuyCli } from "./token-buy";
import { promptWalletChoice } from "./wallet-pick";
import { walletStopCode } from "./wallet-gate";

const WINDOW_SECONDS: Record<string, number> = {
  "5m": 300, "15m": 900, "30m": 1800, "1h": 3600,
  "4h": 14400, "6h": 21600, "12h": 43200,
};
const MAX_PICKS = 3;
const usd = (n: number | null): string =>
  n == null ? "unknown" : `$${n.toLocaleString(undefined, { maximumFractionDigits: 4 })}`;
const pct = (n: number | null): string => n == null ? "unknown" : `${n.toFixed(2)}%`;
const pad = (s: string, n: number) => s.length >= n ? s.slice(0, n - 1) + "…" : s.padEnd(n);

export interface TokenApeArgs {
  windows: string[];
  chains: string[];
  top: number;
  rpc: string[];
  maxPriceImpactPct: number;
  noEnrich: boolean;
  wallets: string | null;
  target: string | null;
  rbf: boolean | null;
  yes: boolean;
}

export function parseTokenApeArgs(argv: string[]): TokenApeArgs {
  const out: TokenApeArgs = {
    windows: ["15m"], chains: [], top: 10, rpc: [], maxPriceImpactPct: 5,
    noEnrich: false, wallets: null, target: null, rbf: null, yes: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (flag: string): string => {
      const raw = argv[++i];
      if (raw === undefined || raw === "" || raw.startsWith("-")) throw new Error(`${flag} requires a value.`);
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
      if (!Number.isInteger(n) || n < 1 || n > 50) throw new Error("--top must be 1..50.");
      out.top = n;
    } else if (a === "--max-price-impact") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n < 0) throw new Error("--max-price-impact must be non-negative.");
      out.maxPriceImpactPct = n;
    } else if (a === "--rpc") out.rpc.push(value(a));
    else if (a === "--no-enrich") out.noEnrich = true;
    else if (a === "--wallets" || a === "-w") out.wallets = value(a);
    else if (a === "--target") out.target = value(a);
    else if (a === "--rbf") out.rbf = true;
    else if (a === "--yes") out.yes = true;
    else throw new Error(`Unknown --tokens-ape option: ${a}`);
  }
  for (const w of out.windows) {
    if (!(w in WINDOW_SECONDS)) throw new Error(`Unknown --window "${w}". Use ${Object.keys(WINDOW_SECONDS).join(", ")}.`);
  }
  return out;
}

export interface ApeOptions {
  wallets: string | null;
  target: string | null;
  rbf: boolean | null;
  yes: boolean;
  maxPriceImpactPct: number;
  chainCount: number;
}

function printDossier(pick: HotTokenPick, rank: number): void {
  const { chain, candidate: c, enrichment: e, windowKey } = pick;
  const s = e.screen, m = e.market;
  console.log(chalk.bold.white(`\n── [${rank}] ${s.symbol ?? "unknown"} (${c.address}) · ${chain.name} (${chain.key}) ──`));
  console.log(chalk.gray(`  Contract: ${s.name ?? "unknown"} (${s.symbol ?? "unknown"}) · ${s.decimals ?? "unknown"} decimals · ${windowKey} window`));
  console.log(chalk.gray(`  On-chain: ${c.buyers.size} distinct buyers · ${c.transfers} mints/transfers · ${c.pools.size} pool(s) · ${e.onchainSwapDetail}${e.onchainSwapUsd != null ? ` ≈ ${usd(e.onchainSwapUsd)}` : ""}`));
  if (s.supply != null && s.decimals != null) {
    console.log(chalk.gray(`  Supply:   ${(Number(s.supply) / 10 ** s.decimals).toLocaleString()} · owner ${s.owner ?? "none/unknown"}`));
  }
  if (s.flags.length) console.log(chalk.yellow(`  Flags:    ${s.flags.join(", ")}`));
  if (m) {
    console.log(chalk.bold.white("  OpenSea market data"));
    console.log(chalk.gray(
      `    price ${usd(m.usdPrice)} · mcap ${usd(m.marketCapUsd)} · FDV ${usd(m.fdvUsd)} · ` +
      `holders ${m.holdersCount ?? "unknown"} · verified ${m.isVerified ?? "unknown"} · status ${m.status ?? "unknown"}`
    ));
    console.log(chalk.gray(
      `    liquidity ${usd(m.liquidityUsd)} (${pct(m.liquidityMcapPct)} of mcap) · ` +
      `24h vol ${usd(m.volume24hUsd)} (${pct(m.vol24hMcapPct)} of mcap) · 1h chg ${pct(m.priceChange1h)}`
    ));
    console.log(chalk.gray(
      `    windows: 5m ${usd(m.volumes["5m"])} · 1h ${usd(m.volumes["1h"])} · ` +
      `4h ${usd(m.volumes["4h"])} · 24h ${usd(m.volumes["24h"])} · last 1m candle ${pct(m.lastCandleDropPct)}`
    ));
  } else {
    console.log(chalk.gray("  OpenSea: unknown (no API key or no response)"));
  }
  if (c.pools.size) {
    console.log(chalk.gray(`  Pools:    ${[...c.pools].slice(0, 3).join(", ")}`));
    console.log(chalk.gray(`  Inspect:  npm start -- --lp-inspect ${[...c.pools][0]} --chain ${chain.key}`));
  }
}

async function printOhlcv(chainKey: string, token: string, apiKey: string | null): Promise<void> {
  if (!apiKey) { console.log(chalk.gray("  OHLCV: unknown (no usable OpenSea key)")); return; }
  const candles = await fetchTokenOhlcv(chainKey, token, apiKey, 30);
  if (!candles.length) { console.log(chalk.gray("  OHLCV: unknown (no candles returned)")); return; }
  const first = candles[0].open, last = candles[candles.length - 1].close;
  const change = first != null && last != null && first > 0 ? (last - first) / first * 100 : null;
  console.log(chalk.bold.white("  OHLCV (1m candles, last 30m — indexed and can lag)"));
  console.log(chalk.gray(`    candles ${candles.length} · 30m change ${pct(change)}`));
  for (const c of candles.slice(-6)) {
    const t = c.time != null ? new Date(c.time * 1000).toISOString().slice(11, 16) : "??:??";
    console.log(chalk.gray(
      `    ${t}  O ${c.open ?? "?"}  H ${c.high ?? "?"}  L ${c.low ?? "?"}  C ${c.close ?? "?"}  vol ${c.volume ?? "?"}`
    ));
  }
}

/**
 * Interactive second half shared by --tokens-hot and --tokens-ape.
 * Loads wallets, asks which wallet(s) and token rank(s) to use, prints each
 * dossier, and hands off to --token-buy --dry-run before any broadcast.
 */
export async function runTokenApePicks(
  picks: HotTokenPick[], apiKey: string | null, opts: ApeOptions
): Promise<number> {
  if (!picks.length) {
    console.log(chalk.yellow("\n  No candidates to ape. Nothing was sent.\n"));
    return 1;
  }
  console.log(chalk.gray(
    `\n  ${picks.length} candidate(s) across ${opts.chainCount} chain(s). ` +
    "Read-only so far — nothing signed."
  ));
  let ranks: number[];
  // `picks` carries the addresses, so a window can name what it ticked instead of
  // a position that moves with the next scan (see resolveTargetPicks).
  const addresses = picks.map((p) => p.candidate?.address ?? "").filter(Boolean);
  if (opts.target) {
    try { ranks = resolveTargetPicks(opts.target, addresses, "--target"); }
    catch (e: any) { console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`)); return 2; }
  } else if (process.stdin.isTTY) {
    const spec = (await askText(
      "Which rank(s) do you want to ape? in order, e.g. 3,1,2 (blank = none)", ""
    )).trim();
    if (!spec) { console.log(chalk.gray("  No selection — nothing was sent.\n")); return 0; }
    try { ranks = parseTargetRanks(spec, picks.length, "rank"); }
    catch (e: any) { console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`)); return 2; }
  } else {
    const cue = noTargetLine(picks.length, windowDriven(), "token(s)");
    if (cue.refusal) {
      console.error(chalk.red("\n❌ No TTY: pass --target <rank> or --no-buy for read-only. Nothing was sent.\n"));
      return 2;
    }
    // A window has the menu on screen: this run ranked what was asked and stopped
    // where the pick happens, which is a success, not a refusal.
    console.log(chalk.gray(`\n${cue.line}\n`));
    return 0;
  }
  if (ranks.length > MAX_PICKS) {
    console.error(chalk.red(`\n❌ At most ${MAX_PICKS} tokens per ape run (got ${ranks.length}).\n`));
    return 2;
  }
  const walletChoice = await promptWalletChoice(opts.wallets);
  if (!walletChoice) return walletStopCode();
  if (walletChoice.wallets.length > 1) {
    console.log(chalk.gray(`  ${walletChoice.wallets.length} wallet(s) selected — assigned round-robin to picks.`));
  }
  const rbf = opts.rbf ?? (process.stdin.isTTY ? await askYesNo("Enable replace-by-fee on each swap?", false) : false);

  for (const [i, rank] of ranks.entries()) {
    const pick = picks[rank - 1];
    const { chain, candidate: c, enrichment: e } = pick;
    const wallet = walletChoice.wallets[i % walletChoice.wallets.length];
    const walletSpec = String(walletChoice.all.indexOf(wallet) + 1);
    printDossier(pick, rank);
    console.log(chalk.gray(`  Sending wallet: ${wallet.address}`));
    await printOhlcv(chain.key, c.address, apiKey);

    const status = e.market?.status?.toUpperCase();
    const warns = e.screen.flags.filter((f) => f.startsWith("warn:"));
    if (status && ["WARNING", "SPAM", "LOW_LIQUIDITY"].includes(status)) {
      console.log(chalk.red(`  ✗ REFUSED — OpenSea token status is ${status}; no buy prepared.\n`));
      continue;
    }
    if (warns.length) {
      console.log(chalk.red(`  ✗ REFUSED — dangerous capability selectors: ${warns.join(", ")}; no buy prepared.\n`));
      continue;
    }
    const raw = (await askText(`Amount to ape in ${chain.nativeSymbol} (on ${chain.key})`, "")).trim();
    if (!/^\d+(\.\d+)?$/.test(raw) || Number(raw) <= 0) {
      console.log(chalk.red("  ✗ Invalid amount — skipped."));
      continue;
    }
    const dryArgs = [c.address, "--amount", raw, "--chain", chain.key, "--rpc", pick.urls[0],
      "--wallets", walletSpec,
      "--max-price-impact", String(opts.maxPriceImpactPct), ...(rbf ? ["--rbf"] : [])];
    console.log(chalk.bold.white(`\n  Dry-run swap: ${raw} ${chain.nativeSymbol} → ${c.address} (${chain.key}) from ${wallet.address}`));
    const dry = await runTokenBuyCli([...dryArgs, "--dry-run"]);
    if (dry !== 0) { console.log(chalk.yellow(`  ✗ Gates refused the buy (exit ${dry}) — nothing was sent.\n`)); continue; }
    if (!opts.yes && !(await askYesNo("Dry run passed — broadcast the swap?", false))) {
      console.log(chalk.gray("  Declined — nothing was sent.\n"));
      continue;
    }
    const code = await runTokenBuyCli([...dryArgs, "--yes"]);
    console.log(chalk.gray(`  Swap finished (exit ${code}).\n`));
  }
  console.log(chalk.gray("  OHLCV and OpenSea market data are indexed and can lag; P&L comes from the live quote totals."));
  console.log(chalk.gray("  Thin-liquidity / fresh ERC-20s carry high price impact, sandwiching and rug risk.\n"));
  return 0;
}

export async function runTokenApeCli(args: string[]): Promise<number> {
  let opts: TokenApeArgs;
  try { opts = parseTokenApeArgs(args); }
  catch (e: any) { console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`)); return 2; }
  const scan = await scanHotTokens(opts);
  if (scan.badChain) {
    console.error(chalk.red(`❌ Unknown chain "${scan.badChain}". Known: ${CHAINS.map((c) => c.key).join(", ")}\n`));
    return 2;
  }
  if (!scan.picks.length) {
    console.log(chalk.yellow("\n  No candidates to ape. Nothing was sent.\n"));
    return 1;
  }
  return runTokenApePicks(scan.picks, scan.apiKey, {
    wallets: opts.wallets,
    target: opts.target,
    rbf: opts.rbf,
    yes: opts.yes,
    maxPriceImpactPct: opts.maxPriceImpactPct,
    chainCount: scan.resolved.length,
  });
}
