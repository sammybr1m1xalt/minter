// ── Fungible-token snipe via OpenSea swap quotes (layer 2) ───────────────────
//
// `--token-buy <token> --amount <eth> --chain <key>` executes a native -> ERC-20
// swap. Two quote sources, tried in order and both held to the same gates:
//
//   1. OpenSea's swap quote — where /api/v2/chains says the chain supports swaps.
//   2. Verified on-chain pools (V2 router, or a V3 pool through SwapRouter02 with
//      QuoterV2, each re-verified on the call) — used when OpenSea is unsupported OR
//      when it has no route for this token. V4 / Infinity CL is refused by name:
//      routing it needs a verified PoolKey and Universal Router, which this tool does
//      not guess.
//
// Nothing is trusted blindly:
//
//   - requires supports_swaps for the selected chain from /api/v2/chains
//   - requires single_transaction_only and one EVM transaction
//   - requires a provider-reported min_to_quantity, checks it against our own
//     slippage floor AND verifies the 32-byte word appears in the calldata
//   - enforces --min-out and --max-price (price protection)
//   - simulates the exact calldata with eth_call before signing
//   - checks native balance for value + gas, then signs, blasts and polls the
//     receipt with the shared RBF monitor
//
// No min-out in calldata, no simulation, or unknown chain support = refusal.
// PENDING/TIMEOUT is reported as sent with its hash so callers never double-send.

import chalk from "chalk";
import { formatEther, JsonRpcProvider, parseEther, Transaction, Wallet } from "ethers";
import { openseaChainSlug, resolveChain, type ChainProfile } from "./chains";
import {
  blastToAll, parseRpcEndpoints, prepareBlast, waitForReceipt,
} from "./rpc-blast";
import { autoGasBounded } from "./auto-gas";
import { assertPriceProtection, parsePriceSpec } from "./price-protection";
import { createRbfMonitor, type RbfOptions } from "./rbf";
import { resolveRpcsForChain } from "./rpc-resolver";
import { simulateTx } from "./simulate";
import { getValidApiKey } from "./opensea-key";
import { promptWalletChoice } from "./wallet-pick";
import { fetchDexBuyQuote, onchainQuoteBackend, quoteSources } from "./dex-quote";
import type { DexDeployment } from "./lp-dexes";
import { discoverPools } from "./pool-discover";
import { askYesNo } from "./prompt";
import { swallow } from "./swallow";
import { walletStopCode } from "./wallet-gate";
import { rpcProvider } from "./rpc-provider";

const OPENSEA_BASE = "https://api.opensea.io";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const RECEIPT_TIMEOUT_MS = 60_000;

export interface TokenBuyArgs {
  token: string;
  chain: string;
  amountEth: string;
  slippageBps: number;
  minOut: string | null;
  maxPrice: string | null;
  yes: boolean;
  rbf: boolean;
  dryRun: boolean;
  rpc: string[];
  wallets: string | null;
  // Phase 3: pre-buy profit / risk gate
  minProfitUsd: number | null;
  minRoiPct: number | null;
  maxPriceImpactPct: number | null;
  minLiquidityUsd: number | null;
  minVolumeUsd: number | null;
  requireVerified: boolean;
  maxCandleDropPct: number | null;
  /** Wait for a usable pool, then fire — no mcap condition. */
  wait: boolean;
  /** Fire when OpenSea's market cap rises to this many USD (5% lag tolerance). */
  mcapUsd: number | null;
  // Phase 3: explicit opt-in auto-exit
  autoSell: boolean;
  targetRoiPct: number;
  allowLoss: boolean;
}

export function parseTokenBuyArgs(argv: string[]): TokenBuyArgs {
  const out: TokenBuyArgs = {
    token: "", chain: "", amountEth: "", slippageBps: 50,
    minOut: null, maxPrice: null, yes: false, rbf: false,
    dryRun: false, rpc: [], wallets: null,
    minProfitUsd: null, minRoiPct: null, maxPriceImpactPct: null,
    minLiquidityUsd: null, minVolumeUsd: null, requireVerified: false,
    maxCandleDropPct: null, autoSell: false, targetRoiPct: 0, allowLoss: false,
    wait: false, mcapUsd: null,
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
    if (/^0x[0-9a-fA-F]{40}$/.test(a)) out.token = a.toLowerCase();
    else if (a === "--token" || a === "--address") {
      const raw = value(a);
      if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) throw new Error(`${a} needs a 40-hex contract address.`);
      out.token = raw.toLowerCase();
    } else if (a === "--chain") out.chain = value(a).trim().toLowerCase();
    else if (a === "--amount") out.amountEth = value(a);
    else if (a === "--slippage-bps") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 0 || n > 5000) throw new Error("--slippage-bps must be 0..5000.");
      out.slippageBps = n;
    } else if (a === "--min-out") {
      const raw = value(a);
      if (!/^\d+$/.test(raw)) throw new Error("--min-out must be a whole integer in token base units.");
      out.minOut = raw;
    } else if (a === "--max-price") out.maxPrice = value(a);
    else if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--wait") out.wait = true;
    else if (a === "--mcap") {
      const n = Number(value(a).replace(/[$,_]/g, ""));
      if (!Number.isFinite(n) || n <= 0) throw new Error(`--mcap must be a positive USD amount`);
      out.mcapUsd = n;
    }
    else if (a === "--rbf") out.rbf = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--rpc") out.rpc.push(value(a));
    else if (a === "--wallets" || a === "-w") out.wallets = value(a);
    else if (a === "--min-profit-usd" || a === "--min-roi" ||
             a === "--max-price-impact" || a === "--min-liquidity-usd" ||
             a === "--min-volume-usd" || a === "--max-candle-drop" ||
             a === "--target-roi") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n < 0) throw new Error(`${a} must be a non-negative number.`);
      if (a === "--min-profit-usd") out.minProfitUsd = n;
      else if (a === "--min-roi") out.minRoiPct = n;
      else if (a === "--max-price-impact") out.maxPriceImpactPct = n;
      else if (a === "--min-liquidity-usd") out.minLiquidityUsd = n;
      else if (a === "--min-volume-usd") out.minVolumeUsd = n;
      else if (a === "--max-candle-drop") out.maxCandleDropPct = n;
      else out.targetRoiPct = n;
    } else if (a === "--require-verified") out.requireVerified = true;
    else if (a === "--auto-sell") out.autoSell = true;
    else if (a === "--allow-loss") out.allowLoss = true;
    else throw new Error(`Unknown --token-buy option: ${a}`);
  }
  if (!out.token) throw new Error("--token-buy needs the ERC-20 contract address.");
  if (!out.chain) throw new Error("--token-buy requires an explicit --chain (never guessed).");
  if (!out.amountEth) throw new Error("--token-buy requires --amount <native ETH>. ");
  return out;
}

let chainSupportCache: Map<string, boolean> | null = null;

export async function swapSupported(chainKey: string, apiKey: string): Promise<boolean> {
  if (!chainSupportCache) {
    const res = await fetch(`${OPENSEA_BASE}/api/v2/chains`, {
      headers: { accept: "application/json", "x-api-key": apiKey },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`could not read /api/v2/chains (HTTP ${res.status})`);
    const j: any = await res.json();
    chainSupportCache = new Map<string, boolean>();
    for (const c of j?.chains ?? []) {
      if (typeof c?.chain === "string") chainSupportCache.set(c.chain.toLowerCase(), c.supports_swaps === true);
    }
  }
  // The cache is keyed by OpenSea's own slugs (`bsc`), so the lookup has to be too:
  // asking for "bnb" here always said "no swaps on this chain".
  return chainSupportCache.get(openseaChainSlug(chainKey)) === true;
}

export interface SwapQuote {
  to: string;
  data: string;
  value: bigint;
  gasLimit: bigint | null;
  expectedOut: bigint;
  minOut: bigint;
  priceImpact: string | null;
  /** `quote.total_cost_usd` — USD value of tokens received. */
  receivedUsd: number | null;
  /** `quote.total_price_usd` — USD value of tokens sent. */
  sentUsd: number | null;
  costs: string;
  refreshAfterMs: number | null;
}

const finiteNum = (v: unknown): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Every provider-reported bound is checked independently before signing. */
export function assertQuoteSafety(
  quote: SwapQuote,
  slippageBps: number,
  minOutOperator: string | null,
  maxPriceWei: bigint | null
): void {
  const slippageFloor = quote.expectedOut * BigInt(10_000 - slippageBps) / 10_000n;
  if (quote.minOut < slippageFloor) {
    throw new Error(
      `quote min-out (${quote.minOut}) is below our ${slippageBps}bps floor (${slippageFloor}) — refusing`
    );
  }
  if (minOutOperator != null && quote.minOut < BigInt(minOutOperator)) {
    throw new Error(`quote min-out (${quote.minOut}) is below --min-out (${minOutOperator}) — refusing`);
  }
  // A router must bind the minimum output in calldata. The standard ABI word
  // for amountOutMinimum is the 32-byte big-endian min_to_quantity. Refusing
  // when we cannot find it avoids signing an unbounded swap.
  if (!quote.data.toLowerCase().includes(pad32(quote.minOut))) {
    throw new Error("could not verify the quoted minimum output in the swap calldata — refusing");
  }
  if (maxPriceWei != null) {
    assertPriceProtection({ actualPriceWei: quote.value, maxPriceWei, context: "token buy" });
  }
}

export async function fetchSwapQuote(
  chain: ChainProfile, token: string, amountBase: bigint,
  wallet: string, slippageBps: number, apiKey: string,
  direction: "buy" | "sell" = "buy"
): Promise<SwapQuote> {
  const fromAddress = direction === "buy" ? ZERO_ADDRESS : token;
  const toAddress = direction === "buy" ? token : ZERO_ADDRESS;
  // The quote endpoint names the chain the same way the token endpoints do, so it needs
  // the same slug: `from_chain=bnb` is answered "Unrecognized chain: bnb. … bsc …".
  const slug = openseaChainSlug(chain.key);
  const q = new URLSearchParams({
    from_chain: slug,
    from_address: fromAddress,
    to_chain: slug,
    to_address: toAddress,
    quantity: amountBase.toString(),
    address: wallet,
    slippage_bps: String(slippageBps),
    single_transaction_only: "true",
  });
  const res = await fetch(`${OPENSEA_BASE}/api/v2/swap/quote?${q}`, {
    headers: { accept: "application/json", "x-api-key": apiKey },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body: any = await res.json().catch(() => null);
    const msg = body?.errors?.join("; ") ?? body?.detail ?? `HTTP ${res.status}`;
    throw new Error(`swap quote refused: ${String(msg).slice(0, 200)}`);
  }
  const j: any = await res.json();
  const txs = j?.transactions;
  if (!Array.isArray(txs) || txs.length !== 1) {
    throw new Error(
      `expected exactly one single-transaction swap, got ${Array.isArray(txs) ? txs.length : "none"} — refusing`
    );
  }
  const tx = txs[0];
  if (!tx?.to || !/^0x[0-9a-fA-F]{40}$/.test(String(tx.to)) ||
      typeof tx.data !== "string" || !/^0x[0-9a-fA-F]+$/i.test(tx.data)) {
    throw new Error("swap quote returned no executable EVM transaction — refusing");
  }
  let value = 0n;
  try {
    value = tx.value_hex ? BigInt(tx.value_hex) : BigInt(tx.value ?? "0");
  } catch (e) {
    swallow(e, "token-buy.ts:fetchSwapQuote");
    throw new Error("swap quote returned an unparseable native value — refusing");
  }
  let gasLimit: bigint | null = null;
  try { if (tx.gas_limit != null) gasLimit = BigInt(tx.gas_limit); } catch (e) { swallow(e, "token-buy.ts:fetchSwapQuote");}

  const routes = j?.quote?.routes;
  if (!Array.isArray(routes) || !routes.length) {
    throw new Error("swap quote returned no routes — refusing");
  }
  const last = routes[routes.length - 1];
  if (String(last?.to_address ?? "").toLowerCase() !== toAddress) {
    throw new Error(`final swap route does not end at the requested output (${toAddress}) — refusing`);
  }
  let expectedOut: bigint, minOut: bigint;
  try {
    expectedOut = BigInt(String(last?.to_quantity ?? ""));
    minOut = BigInt(String(last?.min_to_quantity ?? ""));
  } catch (e) {
    swallow(e, "token-buy.ts:fetchSwapQuote");
    throw new Error("swap quote did not report expected and minimum output — refusing");
  }
  const costs = Array.isArray(j?.quote?.costs)
    ? j.quote.costs.map((c: any) => `${c.type}:${c.usd}USD`).join(", ") : "unknown";
  return {
    to: String(tx.to).toLowerCase(),
    data: tx.data,
    value,
    gasLimit,
    expectedOut,
    minOut,
    priceImpact: j?.quote?.price_impact?.percent ?? null,
    receivedUsd: finiteNum(j?.quote?.total_cost_usd),
    sentUsd: finiteNum(j?.quote?.total_price_usd),
    costs,
    refreshAfterMs: j?.quote?.refresh_after_ms ?? null,
  };
}

function pad32(n: bigint): string {
  return n.toString(16).padStart(64, "0").toLowerCase();
}

export async function runTokenBuyCli(args: string[]): Promise<number> {
  const opts = parseTokenBuyArgs(args);
  const chain = resolveChain(opts.chain);
  if (!chain) {
    console.error(chalk.red(`❌ Unknown chain "${opts.chain}".`));
    return 2;
  }
  let amountWei: bigint;
  try { amountWei = parseEther(opts.amountEth); } catch (e) {
    swallow(e, "token-buy.ts:runTokenBuyCli");
    console.error(chalk.red(`❌ Invalid --amount "${opts.amountEth}".`));
    return 2;
  }
  if (amountWei <= 0n) {
    console.error(chalk.red("❌ --amount must be positive."));
    return 2;
  }
  let maxPriceWei: bigint | null = null;
  if (opts.maxPrice) {
    const parsed = parsePriceSpec(opts.maxPrice, 1);
    if (!parsed) {
      console.error(chalk.red(`❌ Invalid --max-price "${opts.maxPrice}".`));
      return 2;
    }
    maxPriceWei = parsed.maxPriceWei;
  }

  // Prefer OpenSea's swap quote when the chain supports it; otherwise fall
  // back to the live-verified on-chain V2 router (BNB) so the same safety
  // gates still apply. Chains with neither are refused, never guessed.
  // "Is there an on-chain backend?" is V3 *or* V2 — the gate used to ask for a V2 router
  // specifically, which hid robinhood's verified PancakeSwap V3 entirely.
  const dex = onchainQuoteBackend(chain.key);
  const keyResult = await getValidApiKey({ timeoutMs: 8000, wallets: 1 });
  const apiKey: string | null = keyResult?.api_key ?? null;
  let osSupported = false;
  if (apiKey) {
    try { osSupported = await swapSupported(chain.key, apiKey); }
    catch (e: any) { console.log(chalk.yellow(`  OpenSea chain check unavailable: ${e?.message ?? e}`)); }
  }
  if (!quoteSources(osSupported, apiKey, dex).length) {
    console.error(
      chalk.red(
        `\n❌ No swap backend for ${chain.name} (${chain.key}): ` +
        `OpenSea swaps are unsupported (or no key) and no verified DEX deployment is ` +
        `registered — nothing was sent.\n`
      )
    );
    return 2;
  }
  if (!osSupported && dex) {
    console.log(
      chalk.gray(
        `  OpenSea swaps are not supported on ${chain.key} — quoting verified ${dex.dex} ` +
        `(${dex.version}) pools on-chain.`
      )
    );
  }

  const choice = await promptWalletChoice(opts.wallets);
  if (!choice) return walletStopCode();
  const wallet = choice.wallets[0];
  const signer = new Wallet(wallet.privateKey);
  const urls = resolveRpcsForChain(chain.key, opts.rpc).urls;
  if (!urls.length) {
    console.error(chalk.red("\n❌ No RPC configured — nothing was sent.\n"));
    return 2;
  }
  const provider = rpcProvider(urls[0], chain.chainId, { staticNetwork: true });
  const setup: BuySetup = {
    chain, opts, amountWei, maxPriceWei, dex, apiKey, osSupported, signer,
    walletAddress: wallet.address, urls, provider,
  };

  // ── one shot, or wait for a condition ────────────────────────────────────
  // `--wait` fires the instant a usable pool exists; `--mcap` adds a market-cap
  // trigger on top. Both go through `executeBuy` below, so a snipe cannot take a
  // path the one-shot buy does not: same quote, same safety gates, same simulation.
  if (opts.wait || opts.mcapUsd != null) {
    const { runTokenSnipe } = await import("./token-snipe");
    return runTokenSnipe(setup, { wait: opts.wait, mcapUsd: opts.mcapUsd }, {
      // Asked once, before the loop: the buy itself must not stop to ask at the
      // moment it fires — that is the whole point of a snipe.
      askBefore: async () =>
        opts.yes || !!(process.stdin.isTTY && (await askYesNo("Snipe: buy automatically when the condition is met?", false))),
    });
  }

  return executeBuy(setup, async () =>
    !!(process.stdin.isTTY && (await askYesNo("Sign and send this swap?", false)))
  );
}

/**
 * Everything a buy needs once the chain, the wallet and the backends are known.
 *
 * Split out so the snipe loop hands `executeBuy` the same object the one-shot buy
 * does: one set of gates, reached two ways (§17).
 */
export interface BuySetup {
  chain: ChainProfile;
  opts: TokenBuyArgs;
  amountWei: bigint;
  maxPriceWei: bigint | null;
  dex: DexDeployment | null;
  apiKey: string | null;
  osSupported: boolean;
  signer: Wallet;
  /** The address the quote is made for and the wallet that signs. */
  walletAddress: string;
  urls: string[];
  provider: JsonRpcProvider;
}

/**
 * Quote, gate, simulate, price the gas, then sign and broadcast — the only path that
 * spends anything on a token buy.
 *
 * `confirm` is the deliberate act: the CLI asks the operator, the snipe answers for
 * itself because the operator already said yes to the wait.
 */
export async function executeBuy(setup: BuySetup, confirm: () => Promise<boolean>): Promise<number> {
  const { chain, opts, amountWei, maxPriceWei, dex, apiKey, osSupported, signer, walletAddress, urls, provider } = setup;
  const fail = (msg: string): number => {
    console.error(chalk.red(`\n❌ ${msg}\n  Nothing was sent.\n`));
    provider.destroy();
    return 2;
  };

  let quote: SwapQuote | null = null;
  const sources = quoteSources(osSupported, apiKey, dex);
  const tried: string[] = [];

  for (const source of sources) {
    if (source === "opensea") {
      try {
        quote = await fetchSwapQuote(chain, opts.token, amountWei, walletAddress, opts.slippageBps, apiKey!);
        break;
      } catch (e: any) {
        // A supported chain with no route for *this token* is the common case for a
        // token minted an hour ago, and it used to be the end of the run even when a
        // verified pool was sitting right there. Say it, then try the pool.
        const why = e?.message ?? String(e);
        tried.push(`OpenSea: ${why}`);
        console.log(chalk.yellow(`  OpenSea could not quote this token — ${why}`));
        if (sources.includes("onchain")) console.log(chalk.gray("  Trying the verified on-chain pools."));
        continue;
      }
    }

    // Runtime-verified pool discovery (Flap portals, token.mainPool, verified
    // V2/V3 factories) so tokens outside the static registry can still be
    // quoted safely. Never guesses a router or a pool.
    if (!dex?.wrappedNative) continue;
    let discovery = null;
    try {
      discovery = await discoverPools(opts.token, chain.key, dex.wrappedNative, urls, console.log);
      for (const n of discovery.notes) console.log(chalk.gray(`  ${n}`));
    } catch (e: any) {
      console.log(chalk.yellow(`  Pool discovery unavailable: ${e?.message ?? e}`));
    }
    if (discovery?.clDetected && !discovery.pools.length) {
      return fail(
        "only a V4 / Infinity CL singleton pool was found — direct native→token routing needs a " +
        "verified PoolKey and Universal Router, which this tool does not guess"
      );
    }
    const candidates = discovery?.pools.length ? discovery.pools : [null];
    for (const pool of candidates) {
      try {
        quote = await fetchDexBuyQuote(
          chain, opts.token, amountWei, walletAddress, opts.slippageBps, urls, pool
        );
        break;
      } catch (e: any) {
        tried.push(`${pool ? `${pool.version.toUpperCase()} ${pool.address}` : "registry V2"}: ${e?.message ?? e}`);
      }
    }
  }

  if (!quote) return fail(`no verified pool produced a safe quote (${tried.join(" | ")})`);

  // ── Independent safety gates — never trust a provider-reported min-out ───
  try {
    assertQuoteSafety(quote, opts.slippageBps, opts.minOut, maxPriceWei);
  } catch (e: any) {
    return fail(e?.message ?? String(e));
  }

  // ── Phase 3: pre-buy profit / risk gate (pure, never fabricates data) ───
  const profitOpts = {
    minProfitUsd: opts.minProfitUsd,
    minRoiPct: opts.minRoiPct,
    maxPriceImpactPct: opts.maxPriceImpactPct,
    minLiquidityUsd: opts.minLiquidityUsd,
    minVolumeUsd: opts.minVolumeUsd,
    requireVerified: opts.requireVerified,
    maxCandleDropPct: opts.maxCandleDropPct,
  };
  const hasProfitGate = Object.values(profitOpts).some((v) => v != null && v !== false);
  if (hasProfitGate || opts.autoSell) {
    if (!apiKey) return fail("OpenSea API key is required for profit/risk gates and --auto-sell — nothing was sent");
    const { fetchTokenMarketData, assertTokenProfit } = await import("./token-profit");
    const market = await fetchTokenMarketData(chain.key, opts.token, apiKey);
    const verdict = assertTokenProfit(
      {
        receivedUsd: quote.receivedUsd,
        sentUsd: quote.sentUsd,
        priceImpactPct: quote.priceImpact != null ? Number(quote.priceImpact) : null,
      },
      market,
      profitOpts
    );
    console.log(
      chalk.gray(
        `  Market: ${market.symbol ?? "unknown"} · status ${market.status ?? "unknown"} · ` +
        `liquidity $${market.liquidityUsd ?? "unknown"} · 1h vol $${market.volume1hUsd} · ` +
        `expected profit $${verdict.expectedProfitUsd?.toFixed(2) ?? "unknown"}`
      )
    );
    if (!verdict.ok) return fail(`profit/risk gate refused: ${verdict.reasons.join("; ")}`);
  }

  const sim = await simulateTx(provider, {
    to: quote.to, from: signer.address, data: quote.data, value: quote.value,
    gasLimit: quote.gasLimit ?? undefined,
  });
  if (!sim.ok) {
    return fail(`swap simulation ${sim.indeterminate ? "indeterminate" : "reverted"}: ${sim.reason ?? "unknown"}`);
  }

  let gasEstimate: Awaited<ReturnType<typeof autoGasBounded>> = null;
  try {
    gasEstimate = await autoGasBounded(provider, {
      to: quote.to, from: signer.address, data: quote.data, value: quote.value,
    });
  } catch (e: any) {
    return fail(`gas estimation failed: ${e?.message ?? e}`);
  }
  const gasLimit = quote.gasLimit != null && gasEstimate
    ? (quote.gasLimit > gasEstimate.gasLimit ? quote.gasLimit : gasEstimate.gasLimit)
    : quote.gasLimit ?? gasEstimate?.gasLimit;
  if (gasLimit == null) return fail("no gas limit available from quote or estimation");
  const fee = await provider.getFeeData();
  const maxFeePerGas = gasEstimate?.maxFeePerGas ?? fee.maxFeePerGas ?? null;
  const maxPriorityFeePerGas = gasEstimate?.maxPriorityFeePerGas ?? fee.maxPriorityFeePerGas ?? null;
  const gasPrice = gasEstimate?.gasPrice ?? fee.gasPrice ?? null;
  if (maxFeePerGas == null && gasPrice == null) return fail("no gas price available");
  const maxCost = (maxFeePerGas ?? gasPrice!) * gasLimit;
  const balance = await provider.getBalance(signer.address);
  if (balance < quote.value + maxCost) {
    return fail(
      `insufficient ${chain.nativeSymbol}: have ${formatEther(balance)}, need ≈ ${formatEther(quote.value + maxCost)} (amount + gas)`
    );
  }

  console.log(chalk.bold.white(`\nToken buy — ${chain.name}`));
  console.log(chalk.gray(`  Token:       ${opts.token}`));
  console.log(chalk.gray(`  Spend:       ${formatEther(quote.value)} ${chain.nativeSymbol}`));
  console.log(chalk.gray(`  Expected:    ${quote.expectedOut} base units · min out ${quote.minOut}`));
  console.log(chalk.gray(`  Price impact: ${quote.priceImpact ?? "unknown"} · costs: ${quote.costs}`));
  console.log(chalk.gray(`  Router:      ${quote.to} · gas limit ${gasLimit.toString()}`));
  console.log(chalk.gray(`  Wallet:      ${signer.address}`));
  if (opts.dryRun) {
    console.log(chalk.green("\n  ✓ Dry run — all gates passed, nothing was signed or sent.\n"));
    provider.destroy();
    return 0;
  }
  if (!opts.yes && !(await confirm())) {
    console.log(chalk.yellow("\n  Aborted — nothing was sent.\n"));
    provider.destroy();
    return 0;
  }

  const nonce = await provider.getTransactionCount(signer.address, "pending");
  const txReq = maxFeePerGas != null && maxPriorityFeePerGas != null
    ? {
      to: quote.to, data: quote.data, value: quote.value, gasLimit,
      nonce, maxFeePerGas, maxPriorityFeePerGas, type: 2, chainId: chain.chainId,
    }
    : {
      to: quote.to, data: quote.data, value: quote.value, gasLimit,
      nonce, gasPrice: gasPrice!, type: 0, chainId: chain.chainId,
    };
  const rawTx = await signer.signTransaction(txReq);
  const prepared = prepareBlast(rawTx);
  const endpoints = parseRpcEndpoints(urls);
  const { txHash, responsePromise } = blastToAll(prepared, endpoints, { timeoutMs: 10_000 });
  const results = await responsePromise;
  if (!results.some((r) => r.txHash !== null || /already known|known transaction/i.test(r.error ?? ""))) {
    const reasons = [...new Set(results.map((r) => r.error).filter(Boolean))];
    return fail(`rejected by every RPC: ${reasons.join("; ") || "unknown"}`);
  }
  console.log(chalk.bold.green(`\n  DISPATCHED ${txHash}`));

  const accepting = results.find((r) => r.txHash != null);
  const firstUrl = accepting ? (endpoints[accepting.index]?.url ?? urls[0]) : urls[0];
  const ordered = [firstUrl, ...urls.filter((u) => u !== firstUrl)];
  const rbfOpts: RbfOptions = { enabled: opts.rbf };
  const monitor = opts.rbf ? createRbfMonitor(rbfOpts, {
    walletIndex: 0, address: signer.address, wallet: signer,
    txHash, nonce, to: quote.to, data: quote.data, value: quote.value,
    gasLimit: Number(gasLimit),
    maxFeePerGas: maxFeePerGas ?? gasPrice!,
    maxPriorityFeePerGas: maxPriorityFeePerGas ?? 0n,
    chainId: chain.chainId, endpoints, rpcUrls: urls,
  }) : null;
  const receipt = await waitForReceipt(txHash, ordered, RECEIPT_TIMEOUT_MS, {
    stallAfterMs: rbfOpts.triggerMs ?? 2500,
    onStalled: monitor ? (elapsed) => monitor.onStalled(elapsed) : undefined,
  });
  const finalHash = monitor?.currentHash() ?? txHash;
  if (receipt?.status === "SUCCESS") {
    console.log(chalk.green(`  ✓ Swap landed: ${finalHash}`));
  } else if (receipt) {
    console.log(chalk.red(`  ✗ Swap reverted on-chain: ${finalHash}`));
  } else {
    console.log(chalk.yellow(`  ⚠ Sent, no receipt within ${RECEIPT_TIMEOUT_MS / 1000}s — ${finalHash}. Do not re-send blindly.`));
  }
  let code = receipt?.status === "SUCCESS" ? 0 : 1;
  if (receipt?.status === "SUCCESS" && opts.autoSell && !apiKey) {
    console.log(chalk.yellow("  Auto-sell skipped — OpenSea swap quotes (needed for the sell step) are unavailable on this run."));
  } else if (receipt?.status === "SUCCESS" && opts.autoSell) {
    const { readReceivedTokenAmount, executeTokenAutoSell } = await import("./token-sell");
    const received = await readReceivedTokenAmount(provider, finalHash, opts.token, signer.address);
    if (received == null) {
      console.log(
        chalk.yellow(`  Auto-sell skipped — could not read received tokens from receipt ${finalHash}.`)
      );
    } else {
      code = await executeTokenAutoSell({
        token: opts.token, received, chain, signer, urls, provider, apiKey: apiKey ?? "",
        slippageBps: opts.slippageBps, entryCostWei: quote.value,
        targetRoiPct: opts.targetRoiPct, allowLoss: opts.allowLoss, rbf: opts.rbf,
      });
    }
  }
  provider.destroy();
  return code;
}
