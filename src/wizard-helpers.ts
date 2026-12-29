// Shared wizard UI helpers — used by both the public and FCFS branches so
// we don't repeat ~80 lines of gas prompts, balance display, and the confirm
// screen in two places.

import chalk from "chalk";
import { formatEther, JsonRpcProvider, Wallet } from "ethers";
import { formatNative } from "./chains";
import { ChainProfile } from "./chains";
import { askChoice, askNumber, askYesNo } from "./prompt";
import { formatLocalTime } from "./time-format";
import { SIGNED_GAS_FLOOR } from "./auto-gas";
import { swallow } from "./swallow";
import {
  executeSellAfterMint,
  fetchUsdPrice,
  quoteGasModes,
  SELL_GAS_LIMIT,
  type GasMode,
} from "./sell-after-mint";
import { rpcProvider } from "./rpc-provider";

export interface SnipeReadyInput {
  chainProfile: ChainProfile;
  rpcUrls: string[];
  wallets: Wallet[];
  balances: (bigint | null)[];
  nftContract: string;
  quantity: number;
  valuePerWallet: bigint;
  required: bigint;            // gasLimit × maxFeePerGas + valuePerWallet  (what each wallet must hold)
  gasLimit: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  address?: string;             // wallet address label shown in summary
  slug?: string;                // collection slug / target label shown in summary
  targetStart: Date | null;
  timingLabel: string;
  /** True when the user has already confirmed the fire timing in promptTiming,
   *  so the READY screen must not ask "Fire?" a second time. */
  timingDecided?: boolean;
  modeLabel: string;
  targetLabel: string;
  promptForGas?: boolean;
  openSeaGasInfo?: string;
}

// Thin key→value line used in the READY summary screen.
function line(label: string, value: string, color = chalk.gray): void {
  console.log(color(`  ${label.padEnd(10)} ${value}`));
}

// Ask for gas (maxFee + priority) the same way in both branches.
// Returns { maxFeePerGas, maxPriorityFeePerGas } in wei.
export async function promptGasGwei(
  chainProfile: ChainProfile,
  rpcUrls: string[],
  envMaxFeeOverride?: number,
  envPriorityOverride?: number,
): Promise<{ maxFeePerGasWei: bigint; maxPriorityFeePerGasWei: bigint; defaultGasLimit: number; maxGasLimit: number }> {
  console.log(chalk.bold.white("\nGas"));

  const envMaxFee = envMaxFeeOverride ?? Number(process.env.MAX_FEE_PER_GAS || (chainProfile.key === "ethereum" ? 80 : 2));
  const envPriority = envPriorityOverride ?? Number(process.env.MAX_PRIORITY_FEE || (chainProfile.key === "ethereum" ? 5 : 0.05));

  const baseFeeGwei = await currentBaseFeeGwei(rpcUrls);

  console.log(chalk.gray(`  Network base fee right now: ${(baseFeeGwei ?? 0).toFixed(6)} gwei`));

  let defaultMaxFee = envMaxFee;
  if (baseFeeGwei !== null) {
    const suggested = Math.ceil((baseFeeGwei * 2 + envPriority) * 1000) / 1000;
    if (envMaxFee < baseFeeGwei) defaultMaxFee = suggested;
    console.log(chalk.gray(`  Must be at least ${baseFeeGwei.toFixed(6)} gwei; ${suggested} gives room to spare.`));
  }

  const gf = await askNumber("Max fee per gas (gwei) — your ceiling", defaultMaxFee, { min: baseFeeGwei ?? 0 });
  // Accept any tip from 0 upward. It used to be capped at the max-fee answer,
  // which refused a legitimate choice to pay a higher priority. If the tip
  // exceeds the ceiling, say so — a node will reject it until max fee is raised.
  const pr = await askNumber("Priority fee / tip (gwei)", envPriority, { min: 0 });
  if (pr > gf) {
    console.log(
      chalk.yellow(
        `  ⚠ Tip (${pr} gwei) is above the max fee ceiling (${gf} gwei). ` +
          `Nodes will reject the transaction unless the ceiling is raised.`
      )
    );
  }

  const defaultGasLimit = parseInt(process.env.GAS_LIMIT || "0", 10) || 250_000;

  return {
    maxFeePerGasWei: gweiToWei(gf),
    maxPriorityFeePerGasWei: gweiToWei(pr),
    defaultGasLimit,
    // A configured GAS_LIMIT is a user ceiling for PUBLIC mints. Signed and
    // allowlist stages carry a mintParams struct and (for merkle stages) a
    // variable-length proof, so a 250k ceiling that is fine for publicMint
    // reverts on out-of-gas for them — and an out-of-gas revert at T-0 is
    // unrecoverable. The caller raises this to the signed floor when needed.
    maxGasLimit: Math.max(defaultGasLimit, SIGNED_GAS_FLOOR),
  };
}

/**
 * Read the latest block's base fee from the first endpoint that answers.
 *
 * This used to build a JsonRpcProvider against rpcUrls[0] with no timeout and no
 * chainId: a dead first endpoint hung the prompt, and the provider's polling
 * timer kept the process alive after the wizard finished. A raw call is bounded
 * and falls through to the next endpoint.
 */
async function currentBaseFeeGwei(rpcUrls: string[]): Promise<number | null> {
  for (const url of rpcUrls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "eth_getBlockByNumber",
          params: ["latest", false],
          id: 1,
        }),
        signal: AbortSignal.timeout(5_000),
      });
      const json = (await res.json()) as any;
      const base = json?.result?.baseFeePerGas;
      if (base == null) continue;
      const gwei = parseInt(base, 16) / 1e9;
      if (Number.isFinite(gwei) && gwei > 0) return gwei;
    } catch (e) {
      swallow(e, "wizard-helpers.ts:json");
      // Try the next endpoint.
    }
  }
  return null;
}

function gweiToWei(gwei: number): bigint {
  return BigInt(Math.round(gwei * 1e9));
}

// Display balances + affordability, same in both branches.
export function displayBalances(input: SnipeReadyInput): { shortCount: number; poorerBalance: bigint | null } {
  const { wallets, balances, required } = input;
  const symbol = input.chainProfile.nativeSymbol;

  wallets.forEach((w, i) => {
    const bal = balances[i];
    const text = bal === null
      ? "balance unavailable"
      : `${Number(formatNative(bal, input.chainProfile.chainId)).toFixed(6)} ${symbol}`;
    const short = bal !== null && bal < required;
    const lineText = `  [W${i}] ${w.address}  ${text}`;
    console.log(short ? chalk.red(`${lineText}  ✗ needs ${formatEther(input.required)}`) : chalk.gray(lineText));
  });

  const shortWallets = wallets.filter(
    (_, i) => balances[i] !== null && (balances[i] as bigint) < required
  );

  // poorerBalance must be declared outside the if block so it's in scope for the return.
  let poorerBalance: bigint | null = null;
  if (shortWallets.length > 0) {
    const mintNote = input.valuePerWallet > 0n ? " + mint price" : "";
    console.log(
      chalk.gray(
        `\n  Nodes require gasLimit × maxFee${mintNote} = ${formatNative(input.required, input.chainProfile.chainId)} ${symbol} held per wallet.`
      )
    );
    poorerBalance = balances
      .filter((b): b is bigint => b !== null)
      .reduce((a, b) => (a === null || b < a ? b : a), null as bigint | null);

    const requiredWithoutMint = required - input.valuePerWallet;
    // gasLimit is a divisor here. A zero would throw a RangeError out of the
    // display path and abort the wizard after the user already committed.
    const affordable = poorerBalance !== null && requiredWithoutMint > 0n && input.gasLimit > 0
      ? Number(requiredWithoutMint / BigInt(input.gasLimit)) / 1e9
      : null;

    if (affordable !== null && affordable > 0) {
      console.log(
        chalk.yellow(`  Either fund the wallets, or re-run with a max fee at or below ${affordable.toFixed(4)} gwei.`)
      );
    }
    if (shortWallets.length === wallets.length) {
      throw new Error("Every wallet is underfunded — nothing could be broadcast.");
    }
    console.log(chalk.yellow("  The remaining wallet(s) can still fire."));
  }

  return { shortCount: shortWallets.length, poorerBalance: poorerBalance };
}

// Print the READY summary and wait for user confirmation.
// Throws / returns false if the user aborts.
export async function confirmSnipe(input: SnipeReadyInput): Promise<boolean> {
  console.log(chalk.bold.white("\n──────── READY ────────"));
  line("Mode", input.modeLabel);
  line("Chain", `${input.chainProfile.name} (${input.chainProfile.chainId})`);
  line("RPC", `${labelOf(input.rpcUrls[0])} + ${input.rpcUrls.length - 1} more`);
  line("Target", input.targetLabel);
  line("Contract", input.nftContract);
  line("Wallets", `${input.wallets.length}`);
  line("Quantity", `${input.quantity} per wallet → ${input.quantity * input.wallets.length} total`);
  line(
    "Mint cost",
    `${formatEther(input.valuePerWallet)} per wallet → ${formatEther(input.valuePerWallet * BigInt(input.wallets.length))} total (+ gas)`
  );
  if (input.promptForGas) {
    line("Gas", `${input.gasLimit} gas · maxFee unknown until prompted`);
  } else {
    line("Gas", `${input.gasLimit} gas · ${formatEther(input.maxFeePerGas)} max · ${formatEther(input.maxPriorityFeePerGas)} tip`);
  }
  line("Timing", input.timingLabel);
  console.log(chalk.bold.white("───────────────────────"));

  // A scheduled run has already been asked "Fire when the stage opens?" in
  // promptTiming. Asking "Fire?" again here is the same decision twice — and
  // the second ask is the dangerous one, because it sits immediately before the
  // blast and reads as an emergency stop rather than a plan confirmation.
  //
  // When the timing was already decided, this screen is a summary: show it and
  // proceed. The abort path remains available through the timing prompt.
  if (input.timingDecided) {
    console.log(chalk.gray("  Timing already confirmed — proceeding at the scheduled time."));
    return true;
  }

  if (!(await askYesNo(chalk.bold("Fire?"), false))) {
    console.log(chalk.yellow("\n  Aborted — nothing was sent.\n"));
    return false;
  }
  return true;
}

/**
 * Report the timing decision and return the instant to fire at.
 *
 * This function deliberately does NOT wait. The wait lives inside the snipe
 * (executeFcfsSnipe / localPublicSnipe), which runs immediately before the
 * blast. Waiting here would block until T-0 and leave the READY screen, the
 * "Fire?" confirmation and the sell prompts to run AFTER the window — the exact
 * moment a snipe exists to hit. Deciding first means all of that preparation
 * completes before T-0 and the fire happens on time.
 */
export async function promptTiming(dropStartTime: Date | null): Promise<{ targetStart: Date | null; timingLabel: string }> {
  // If the drop start time is unknown, skip timing entirely.
  if (!dropStartTime) {
    return { targetStart: null, timingLabel: "No start time known — fire when ready" };
  }
  const delay = dropStartTime.getTime() - Date.now();
  if (delay <= 0) {
    return { targetStart: dropStartTime, timingLabel: "Stage already open" };
  }
  const waitStr = `in ${Math.round(delay / 1000)}s`;
  console.log(chalk.bold.white(`\nTiming`));
  console.log(chalk.gray(`  Stage opens ${formatLocalTime(dropStartTime)} (${waitStr} from now)`));

  // A future signed phase has no payload yet — OpenSea signs a mint only for a
  // live stage. Ask whether to wait for it rather than assuming, so the user
  // knows the run will sit idle until T-0 and that the payload is fetched then.
  const fireWhenOpen = await askYesNo(
    `  Fire when the stage opens?`,
    true
  );
  if (!fireWhenOpen) {
    return { targetStart: null, timingLabel: "Declined — not scheduled" };
  }
  return { targetStart: dropStartTime, timingLabel: `Fires at ${formatLocalTime(dropStartTime)}` };
}

function labelOf(url: string): string {
  try { return new URL(url).hostname; } catch (e) { swallow(e, "wizard-helpers.ts:labelOf"); return url; }
}

// ── Sell-after-mint ─────────────────────────────────────────────────────────
//
// Shared by the wizard and the --fcfs branch. Two rules drive the design:
//
//   • Scheduling happens BEFORE the mint, and looks at NO offers. An offer
//     book read now is stale by T-0, so the only thing quoted here is the gas
//     cost — the offers are read after the mint, per wallet, one at a time.
//   • Selling happens one wallet at a time, in wallet order. Parallel would
//     race several wallets into the same criteria offer, and an offer carries
//     `remaining_quantity`, so one fills it and the rest revert.

export interface SellPlan {
  enabled: boolean;
  quantity: number;
  gasMode: GasMode;
  /** Per-token floor: mint unit price + estimated sell gas, in wei. */
  costWeiPerToken: bigint;
}

export interface SellPromptContext {
  chainKey: string;
  apiKey: string;
  symbol: string;
  mintQuantity: number;
  /** Total native value per wallet for the mint. */
  valuePerWallet: bigint;
  rpcUrl: string;
}

/** Prompt for the sell-after-mint plan. Returns null when the user declines. */
export async function planSellAfterMint(ctx: SellPromptContext): Promise<SellPlan | null> {
  const wantsSell = await askYesNo(
    "\nSell the minted tokens into the best OpenSea offer right after the mint?",
    false
  );
  if (!wantsSell) return null;

  const quantity = await askNumber(
    `Tokens to sell per wallet (mint quantity is ${ctx.mintQuantity})`,
    ctx.mintQuantity,
    { min: 1, max: ctx.mintQuantity }
  );
  const gasMode = await askChoice<GasMode>(
    "Sell gas mode?",
    [
      { label: "slow", value: "slow", hint: "cheapest, clears in the next few blocks" },
      { label: "fast", value: "fast", hint: "competes with ordinary traffic" },
      { label: "ultra", value: "ultra", hint: "for an offer that may be front-run" },
    ],
    1
  );

  // Report the estimated gas cost in USD for all three modes at this moment.
  const usd = await fetchUsdPrice(ctx.chainKey, ctx.apiKey).catch(() => null);
  const estProvider = rpcProvider(ctx.rpcUrl, undefined, { staticNetwork: true });
  let base: bigint | null = null;
  // The tip is READ, not defaulted. It used to fall back to 0n when getFeeData()
  // failed, which made the cost floor LOWER than reality — the one direction a
  // guard must never err in.
  let tip: bigint | null = null;
  try {
    const latest = await estProvider.getBlock("latest").catch(() => null);
    const feeData = await estProvider.getFeeData().catch(() => null);
    // Only the BLOCK's baseFeePerGas is the base fee. ethers' feeData.maxFeePerGas
    // is an ESTIMATE (base*2 + tip), and using it as the base overstates the cost
    // by ~2x. The cost floor is what a sale is guarded against, so an inflated
    // floor silently blocks profitable sales — the number has to be right, and
    // liveGasQuote in sell-after-mint.ts already avoids this exact mistake.
    base = latest?.baseFeePerGas != null && latest.baseFeePerGas > 0n ? latest.baseFeePerGas : null;
    tip = feeData?.maxPriorityFeePerGas ?? null;
  } finally {
    try { estProvider.destroy(); } catch (e) { swallow(e, "wizard-helpers.ts:planSellAfterMint"); /* already destroyed */ }
  }

  // Without a live base fee AND a live tip there is no honest quote. The
  // previous fallback produced a zero cost, which reported "$0.00" and set a
  // cost floor of just the mint price — a failed read presenting itself as a
  // free sale, letting any offer through. Refuse instead.
  if (base == null || tip == null) {
    const what = base == null ? "base fee" : "priority fee";
    console.log(chalk.yellow(`\n  ⚠ Could not read the live ${what} — no sell gas quote is available.`));
    console.log(chalk.gray("    Sell-after-mint needs both reads to set a safe cost floor."));
    console.log(chalk.gray("    Re-run when the RPC is reachable."));
    return null;
  }

  const quotes = quoteGasModes(
    { baseFeePerGas: base, priorityFeePerGas: tip, gasLimit: SELL_GAS_LIMIT },
    usd
  );
  console.log(chalk.bold.white("\nEstimated sell gas cost"));
  for (const q of quotes) {
    const usdTxt = q.costUsd == null ? "" : `  ($${q.costUsd.toFixed(2)})`;
    console.log(chalk.gray(`  ${q.mode.padEnd(5)} ${formatEther(q.costWei)} ${ctx.symbol}${usdTxt}`));
  }

  const chosen = quotes.find((q) => q.mode === gasMode) ?? quotes[0];
  const unitPrice = ctx.valuePerWallet / BigInt(ctx.mintQuantity);
  const costWeiPerToken = unitPrice + chosen.costWei;
  console.log(
    chalk.gray(
      `  Cost floor per token: ${formatEther(costWeiPerToken)} ${ctx.symbol}` +
        ` (mint ${formatEther(unitPrice)} + gas ${formatEther(chosen.costWei)})`
    )
  );

  return { enabled: true, quantity, gasMode, costWeiPerToken };
}

export interface MintOutcome {
  walletIndex: number;
  address: string;
  txHash: string | null;
  status: string;
}

/** The minimal shape the wave-1 sale reads, so it is not tied to SnipeResult. */
export interface WaveSellable {
  walletIndex: number;
  /** SnipeResult calls it walletAddress; a wizard's own MintOutcome calls it address. */
  walletAddress?: string;
  address?: string;
  txHash?: string | null;
  status?: string | null;
  receipt?: { status?: string } | null;
  success?: boolean;
}

export function toSellOutcomes(rs: WaveSellable[]): MintOutcome[] {
  return rs.map((r) => ({
    walletIndex: r.walletIndex,
    address: r.walletAddress ?? r.address ?? "",
    txHash: r.txHash ?? null,
    status:
      // Prefer the confirmed tri-state from the snipe; fall back to the old
      // derivation for results built before the receipt stage.
      r.status ?? (r.receipt?.status === "REVERTED" ? "REVERTED" : r.success ? "SUCCESS" : "FAILED"),
  }));
}

export interface WaveSellParams {
  sellPlan: SellPlan | null;
  walletKeys: string[];
  contract: string;
  slug: string;
  chainKey: string;
  apiKey: string;
  rpcUrl: string;
  chainId: number;
  symbol?: string;
}

/**
 * The wave-1 sale, shared by both wizards.
 *
 * A wallet whose payload never arrives holds the run open for its full retry
 * window, and the sell step runs after the snipe returns — so one dead wallet
 * delayed the sale of every wallet that did mint. Selling each wave as it lands
 * fixes that.
 *
 * Only confirmed SUCCESS wallets are sold here; UNKNOWN ones wait for the
 * post-run receipt re-check, so a late-landing mint is never wrongly skipped.
 * The sales are chained, never concurrent, so two sales cannot overlap on a
 * wallet — and `finish()` lets the caller await the tail before the post-run
 * sale starts.
 */
export function createWaveSell(p: WaveSellParams) {
  const soldWalletIndexes = new Set<number>();
  let sellChain: Promise<void> = Promise.resolve();

  const onWave = (wave: number, waveResults: WaveSellable[]) => {
    if (!p.sellPlan || !p.sellPlan.enabled || wave !== 1) return;
    const outcomes = toSellOutcomes(waveResults).filter(
      (o) => o.status === "SUCCESS" && o.txHash && !soldWalletIndexes.has(o.walletIndex)
    );
    if (outcomes.length === 0) return;
    for (const o of outcomes) soldWalletIndexes.add(o.walletIndex);
    const plan = p.sellPlan;
    sellChain = sellChain.then(() =>
      runSellAfterMint({ ...p, sellPlan: plan, mintOutcomes: outcomes })
    );
  };

  return {
    onWave,
    finish: () => sellChain,
    sold: soldWalletIndexes,
    /** Outcomes not already sold by a wave, for the post-run sale. */
    pending: (rs: WaveSellable[]) =>
      toSellOutcomes(rs).filter((o) => !soldWalletIndexes.has(o.walletIndex)),
  };
}

/** Sell each successful wallet's minted tokens, sequentially. */
export async function runSellAfterMint(params: {
  sellPlan: SellPlan;
  walletKeys: string[];
  contract: string;
  slug: string;
  chainKey: string;
  apiKey: string;
  rpcUrl: string;
  chainId: number;
  mintOutcomes: MintOutcome[];
  /** Native token symbol, for the cost-guard message. Defaults to ETH. */
  symbol?: string;
}): Promise<void> {
  console.log(chalk.bold.white("\nSell after mint"));
  console.log(chalk.gray(`  Offers:     ${params.slug}`));
  console.log(chalk.gray(`  Gas mode:   ${params.sellPlan.gasMode}`));
  console.log(
    chalk.gray(`  Cost floor: ${formatEther(params.sellPlan.costWeiPerToken)} per token`)
  );

  for (const outcome of params.mintOutcomes) {
    // A failed mint must not sell anything, and no approval may be sent.
    if (outcome.status !== "SUCCESS" || !outcome.txHash) {
      console.log(
        chalk.gray(`\n  [W${outcome.walletIndex}] skipped — mint ${outcome.status.toLowerCase()}`)
      );
      continue;
    }

    console.log(
      chalk.gray(
        `\n  [W${outcome.walletIndex}] reading minted tokens from ${outcome.txHash.slice(0, 12)}…`
      )
    );
    const result = await executeSellAfterMint({
      walletKey: params.walletKeys[outcome.walletIndex],
      contract: params.contract,
      slug: params.slug,
      chainKey: params.chainKey,
      apiKey: params.apiKey,
      rpcUrl: params.rpcUrl,
      chainId: params.chainId,
      quantity: params.sellPlan.quantity,
      gasMode: params.sellPlan.gasMode,
      costWeiPerToken: params.sellPlan.costWeiPerToken,
      symbol: params.symbol,
      mintTxHash: outcome.txHash,
    });

    if (result.error) {
      console.log(chalk.red(`    ✗ ${result.error}`));
      continue;
    }
    if (result.skippedReason) {
      console.log(chalk.yellow(`    ⚠ ${result.skippedReason}`));
      continue;
    }
    if (result.approvalTxHash) {
      console.log(chalk.gray(`    Seaport approval sent: ${result.approvalTxHash}`));
    }

    for (const sold of result.sold) {
      if (sold.error) {
        console.log(chalk.yellow(`    [${sold.tokenId}] ${sold.error}`));
      } else {
        console.log(
          chalk.green(
            `    ✓ token ${sold.tokenId} sold for ${formatEther(sold.netWei)} ` +
              `(offer ${sold.offerHash.slice(0, 12)}…)`
          )
        );
        console.log(chalk.gray(`      tx: ${sold.txHash}`));
      }
    }
  }

  console.log(chalk.bold.white("\n===== SELL AFTER MINT COMPLETE ====="));
}
