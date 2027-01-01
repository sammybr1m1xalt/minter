// ── Sniping a fungible token ─────────────────────────────────────────────────
//
// Two ways to wait for a token, one way to buy it:
//
//   --wait            fire the instant a usable pool exists
//   --mcap <usd>      fire when the market cap rises to <usd> (5% of lag tolerated)
//
// The buy itself is not re-implemented here. `executeBuy` is the one-shot
// `--token-buy` path — quote, `assertQuoteSafety`, the profit/risk gate, the
// simulation, gas, balance, broadcast — so a snipe cannot reach the chain through a
// gate the ordinary buy does not have.
//
// What this file adds is the waiting: an honest probe for "is it tradeable yet", a
// market cap read that says where the number came from, and a trigger that is a
// ceiling rather than a promise (see "what this cannot do" below).

import chalk from "chalk";
import { dexRouterForChain } from "./dex-quote";
import { discoverPools } from "./pool-discover";
import { executeBuy, type BuySetup } from "./token-buy";
import { openseaChainSlug } from "./chains";

/** How long between probes. One second is inside one block on every chain we run. */
export const SNIPE_TICK_MS = 1000;

/**
 * How far past the target the market cap may drift before the buy is refused.
 *
 * A price feed is always older than the block it describes, so a snipe set at
 * $250,000 that fires when the feed says $250,000 is really firing at whatever the
 * pool says a moment later. Up to 5% of that is lag, not a decision to overpay; more
 * than 5% means the token moved without us, and the buy stops being the trade that
 * was asked for.
 */
export const SNIPE_TOLERANCE_PCT = 5;

export interface SnipeOptions {
  /** Fire on the first usable pool, whatever the market cap is. */
  wait: boolean;
  /** Fire when the market cap rises to this many USD. */
  mcapUsd: number | null;
}

export type McapState = "no-price" | "below" | "in-window" | "above";

export interface McapVerdict {
  /** True only in the window: target ≤ observed ≤ target + tolerance. */
  fire: boolean;
  state: McapState;
  /** The line printed for this state, in the operator's terms. */
  note: string;
}

/**
 * Should a snipe fire at this observed market cap?
 *
 * `below`     — the token has not reached the target yet.
 * `in-window` — it reached it, within the lag tolerance. Fire.
 * `above`     — it blew past the target by more than the tolerance. Do not fire: the
 *               trade the operator described is no longer available at this price.
 *               The loop keeps watching, because a token that ran can come back.
 * `no-price`  — nothing reported a price. Never treat that as zero.
 */
export function mcapVerdict(
  observedUsd: number | null,
  targetUsd: number,
  tolerancePct: number = SNIPE_TOLERANCE_PCT
): McapVerdict {
  if (observedUsd == null || !Number.isFinite(observedUsd) || observedUsd <= 0) {
    return { fire: false, state: "no-price", note: "no market cap reported yet" };
  }
  const ceiling = targetUsd * (1 + tolerancePct / 100);
  if (observedUsd < targetUsd) {
    const pct = Math.abs(((observedUsd - targetUsd) / targetUsd) * 100);
    return {
      fire: false,
      state: "below",
      note: `market cap ${usd(observedUsd)} — ${pct.toFixed(1)}% below ${usd(targetUsd)}`,
    };
  }
  if (observedUsd <= ceiling) {
    return {
      fire: true,
      state: "in-window",
      note: `market cap ${usd(observedUsd)} — at the target ${usd(targetUsd)} (ceiling ${usd(ceiling)})`,
    };
  }
  const pct = ((observedUsd - targetUsd) / targetUsd) * 100;
  return {
    fire: false,
    state: "above",
    note: `market cap ${usd(observedUsd)} — ${pct.toFixed(1)}% past the target ${usd(targetUsd)}, past the ${tolerancePct}% tolerance`,
  };
}

/** `$250,000` — one spelling of money in this file. */
function usd(n: number): string {
  return "$" + Math.round(n).toLocaleString("en-US");
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function osToken(chainKey: string, token: string, apiKey: string, path = ""): Promise<any | null> {
  try {
    const res = await fetch(
      `https://api.opensea.io/api/v2/chain/${encodeURIComponent(openseaChainSlug(chainKey))}/token/${encodeURIComponent(token)}${path}`,
      { headers: { accept: "application/json", "x-api-key": apiKey }, signal: AbortSignal.timeout(8_000) }
    );
    return res.ok ? await res.json() : null;
  } catch {
    return null; // an unreachable feed is "unknown", never a number
  }
}

export interface MarketCapRead {
  /** The number the trigger compares, or null when nothing reported one. */
  usd: number | null;
  /** Where it came from: `market-cap` is circulating, `fdv` is supply × price. */
  kind: "market-cap" | "fdv" | "none";
  priceUsd: number | null;
  /** The one line to print about it. */
  note: string;
}

/**
 * Read the market cap the operator asked about.
 *
 * OpenSea's `stats.market_cap_usd` is the number: it is circulating supply × price,
 * which is what "market cap" means to the person setting the target. When OpenSea
 * reports a price but no market cap (a very new token), the fallback is its
 * `fdv_usd`, and it is *labelled* FDV — comparing a target against a different
 * quantity without saying so would be the same class of mistake as calling an
 * unknown limit zero.
 */
export async function readMarketCap(chainKey: string, token: string, apiKey: string): Promise<MarketCapRead> {
  const details = await osToken(chainKey, token, apiKey);
  const st = details?.stats ?? {};
  const price = Number(details?.usd_price);
  const priceUsd = Number.isFinite(price) ? price : null;
  const mcap = Number(st?.market_cap_usd);
  if (Number.isFinite(mcap) && mcap > 0) {
    return { usd: mcap, kind: "market-cap", priceUsd, note: `market cap ${usd(mcap)}` };
  }
  const fdv = Number(st?.fdv_usd);
  if (Number.isFinite(fdv) && fdv > 0) {
    return {
      usd: fdv,
      kind: "fdv",
      priceUsd,
      note: `no market cap reported — using FDV ${usd(fdv)} (supply × price)`,
    };
  }
  return { usd: null, kind: "none", priceUsd, note: "no market cap and no FDV reported" };
}

export interface PoolProbe {
  /** True when something tradeable exists: reserves on both sides, or a reserve in USD. */
  liquid: boolean;
  /** How many pools were found, i.e. what the probe actually saw. */
  pools: number;
  /** Where the answer came from, so the line can say it. */
  source: string;
  detail: string;
}

/**
 * Is this token tradeable yet?
 *
 * Two probes because there are two kinds of chain here. Where a verified DEX router
 * is registered, the pools are verified on-chain — a factory pair whose reserves are
 * both non-zero (`discoverPools` already refuses a pool object with no depth). Where
 * the only backend is OpenSea, its liquidity-pool list is the answer, and a pool with
 * no reserve in USD is not liquidity.
 */
export async function probeLiquidPool(setup: BuySetup): Promise<PoolProbe> {
  const { chain, opts, dex, apiKey, urls } = setup;
  if (dex?.wrappedNative) {
    try {
      const found = await discoverPools(opts.token, chain.key, dex.wrappedNative, urls);
      const deep = found.pools.filter((p: any) => p.depth != null && BigInt(p.depth) > 0n);
      return {
        liquid: deep.length > 0,
        pools: found.pools.length,
        source: "on-chain",
        detail: found.pools.length
          ? `${found.pools.length} native-quoted pool${found.pools.length === 1 ? "" : "s"}${
              deep.length ? "" : " with no depth yet"
            }`
          : "no native-quoted pool",
      };
    } catch (e: any) {
      return { liquid: false, pools: 0, source: "on-chain", detail: `probe failed: ${e?.message ?? e}` };
    }
  }
  if (apiKey) {
    const pools = await osToken(chain.key, opts.token, apiKey, "/liquidity-pools");
    const list = Array.isArray(pools?.pools) ? pools.pools : [];
    const reserves = list
      .map((p: any) => Number(p?.total_reserve_usd))
      .filter((n: number) => Number.isFinite(n) && n > 0);
    return {
      liquid: reserves.length > 0,
      pools: list.length,
      source: "opensea",
      detail: list.length
        ? `${list.length} pool${list.length === 1 ? "" : "s"} listed, ${reserves.length} with reserves`
        : "no pool listed",
    };
  }
  return { liquid: false, pools: 0, source: "none", detail: "no DEX router and no OpenSea key — cannot see pools" };
}

/**
 * Wait for the condition, then buy once.
 *
 * Returns the exit code of the buy that fired (0 landed, 1 reverted, 2 refused), or 2
 * if the snipe could never have run. There is no deadline: Ctrl-C, or Stop in the
 * window, ends it — an abandoned sniper should not keep polling all night, and an
 * impatient operator should not have to guess how long is too long.
 */
export async function runTokenSnipe(
  setup: BuySetup,
  opts: SnipeOptions,
  deps: { askBefore: () => Promise<boolean> }
): Promise<number> {
  const { chain, opts: buy, apiKey } = setup;
  if (opts.mcapUsd == null && !opts.wait) return 2;

  if (opts.mcapUsd != null && !apiKey) {
    console.error(
      chalk.red(
        `\n❌ --mcap needs an OpenSea API key: the market cap comes from OpenSea's token stats, ` +
          `and no key is configured. Use --wait to fire on the first usable pool instead. Nothing was sent.\n`
      )
    );
    return 2;
  }

  console.log(chalk.bold.white(`\nToken snipe — ${chain.name}`));
  console.log(chalk.gray(`  Token:      ${buy.token}`));
  console.log(chalk.gray(`  Spend:      ${buy.amountEth} ${chain.nativeSymbol} · slippage ${buy.slippageBps} bps`));
  if (opts.mcapUsd != null) {
    const ceiling = opts.mcapUsd * (1 + SNIPE_TOLERANCE_PCT / 100);
    console.log(
      chalk.gray(
        `  Condition:  market cap ≥ ${usd(opts.mcapUsd)} · fires up to ${usd(ceiling)} ` +
          `(${SNIPE_TOLERANCE_PCT}% lag tolerance) · above that it keeps watching`
      )
    );
  } else {
    console.log(chalk.gray("  Condition:  first usable pool"));
  }
  console.log(
    chalk.gray(
      "  No deadline: Ctrl-C (or Stop in the window) ends it. Nothing is sent before the condition."
    )
  );

  // The deliberate act happens here, once — never at the moment it fires.
  if (!buy.dryRun && !(await deps.askBefore())) {
    console.log(chalk.yellow("\n  Aborted — nothing was sent.\n"));
    return 0;
  }

  let ticks = 0;
  let lastState = "";
  let lastSaidAt = 0;
  const say = (state: string, line: string, force = false) => {
    const at = Date.now();
    if (!force && state === lastState && at - lastSaidAt < 15_000) return;
    lastState = state;
    lastSaidAt = at;
    console.log(chalk.gray(`  ${line}`));
  };

  for (;;) {
    ticks++;
    const probe = await probeLiquidPool(setup);
    if (!probe.liquid) {
      say("no-pool", `[${ticks}] no usable pool yet — ${probe.detail} (${probe.source})`);
      await sleep(SNIPE_TICK_MS);
      continue;
    }

    let evidence = `[${ticks}] pool: ${probe.detail} (${probe.source})`;
    if (opts.mcapUsd != null) {
      const mcap = await readMarketCap(chain.key, buy.token, apiKey!);
      const verdict = mcapVerdict(mcap.usd, opts.mcapUsd);
      // The verdict already quotes the number; the only thing worth adding is the
      // case where the number is not a market cap at all.
      if (mcap.kind === "fdv") evidence += ` · ${mcap.note}`;
      if (!verdict.fire) {
        say(`${verdict.state}`, `${evidence} · ${verdict.note}`);
        await sleep(SNIPE_TICK_MS);
        continue;
      }
      console.log(chalk.bold.white(`\n  condition met — firing`));
      console.log(chalk.gray(`  ${evidence} · ${verdict.note}`));
    } else {
      console.log(chalk.bold.white(`\n  pool is live — firing`));
      console.log(chalk.gray(`  ${evidence}`));
    }

    // Exactly the one-shot buy, with the confirmation already given.
    return executeBuy(setup, async () => true);
  }
}
