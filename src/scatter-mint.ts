// ── Scatter.art mint execution ─────────────────────────────────────────────
//
// The Scatter API builds the mint transaction (proof and signature included), so
// this module's job is everything AROUND that call: pick a list the wallet is
// eligible for, convert the requested NFT count into the list's quantity units,
// respect the per-wallet and per-list caps, approve the ERC20 the list is priced
// in, and put the transaction on chain through the same blast path the other
// mint modes use.
//
// Verified against the live API and Scatter's reference client
// (github.com/guminc/scatter-api-example): `erc20s` are approvals, the spender is
// the collection contract, and the allowance is read before approving.

import chalk from "chalk";
import { Contract, JsonRpcProvider, Wallet, formatEther } from "ethers";
import { CHAINS, chainKeyFromId, resolveChain } from "./chains";
import { rememberChain } from "./env-file";
import { planRpcs, resolveRpcsForChain } from "./rpc-resolver";
import { RunLogger } from "./logger";
import { parseTarget, ResolvedTarget } from "./target-resolver";
import { promptKeys } from "./wizard";
import { askText, askYesNo } from "./prompt";
import { parsePriceSpec } from "./price-protection";
import { blastToAll, parseRpcEndpoints, prepareBlast, waitForReceipt, PreparedBlast } from "./rpc-blast";
import { rankRpcEndpoints, settleRanking, type RankedEndpoint } from "./connection-warmer";
import { explorerTx } from "./chains";
import { createRbfMonitor, type RbfOptions } from "./rbf";
import { autoGasBounded } from "./auto-gas";
import { isIndeterminateRpcError } from "./simulate";
import {
  buildScatterMint,
  getScatterCollection,
  getEligibleLists,
  isUnlimited,
  isNativeList,
  listPriceBaseUnits,
  listWindow,
  rankLists,
  listStatus,
  matchList,
  type PhaseStatus,
  unitSizeOf,
  ScatterCollection,
  ScatterList,
  ScatterMintTx,
  ScatterListPayment,
} from "./scatter";
import type { GasMode } from "./sell-after-mint";
import { swallow } from "./swallow";
import { requireChain } from "./chain-choice";
import { rpcProvider } from "./rpc-provider";
import { formatLocalTime, formatRemaining } from "./time-format";
import { waitForMintTime } from "./timer";
import { parseWhen } from "./schedule";

/** How many of the fastest endpoints to fire at before escalating to the rest. */
const BLAST_FIRST_WAVE = 2;
/** A Scatter mint costs more than a plain transfer but less than a heavy AMM swap. */
const SCATTER_GAS_FLOOR = 200_000;

const ERC20_ALLOWANCE_ABI = [
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
];

/** Scatter's reference client approves the max amount, not the exact cost. */
const MAX_UINT256 = (1n << 256n) - 1n;

/**
 * Scatter contracts expose `minted(address,bytes32)` and `listSupply(bytes32)` on
 * some versions and not others. A missing getter is not an error — it means "this
 * version does not expose it" — so a failed read is null (unknown), never 0.
 */
const PROGRESS_ABI = [
  "function minted(address minter, bytes32 root) view returns (uint256)",
  "function listSupply(bytes32 root) view returns (uint256)",
];

export interface ScatterProgress {
  walletMinted: number | null;
  listMinted: number | null;
}

export async function readScatterProgress(
  provider: JsonRpcProvider,
  collection: string,
  root: string | null,
  minter: string
): Promise<ScatterProgress> {
  if (!root) return { walletMinted: null, listMinted: null };
  const contract = new Contract(collection, PROGRESS_ABI, provider);
  let walletMinted: number | null = null;
  let listMinted: number | null = null;
  try {
    const n = await contract.minted(minter, root);
    walletMinted = Number(n);
  } catch (e) {
    swallow(e, "scatter-mint.ts:readScatterProgress");
    /* this contract version does not expose it */
  }
  try {
    const n = await contract.listSupply(root);
    listMinted = Number(n);
  } catch (e) {
    swallow(e, "scatter-mint.ts:readScatterProgress");
    /* this contract version does not expose it */
  }
  return { walletMinted, listMinted };
}

export interface ScatterPlan {
  wallet: Wallet;
  list: ScatterList;
  /** Units requested from the API. NFTs received = units × unit_size. */
  units: number;
  /** NFTs this purchase actually yields. */
  nfts: number;
  unitSize: number;
  pricePerUnit: bigint | null;
  /** The API's own quote for the currency part, when it returned one. */
  paymentValue: bigint | null;
  nativeFeeValue: bigint | null;
  /** wei to send with the transaction. */
  value: bigint;
  erc20s: { address: string; amount: bigint }[];
  /** The contract that will pull the tokens — the approval target. */
  spender: string;
  to: string;
  data: string;
  windowOpen: boolean;
  windowReason: string | null;
  currencySymbol: string;
  /** Set when the locally derived quote disagrees with the API's. */
  quoteMismatch: string | null;
}

export interface ScatterPlanArgs {
  slug: string;
  collection: ScatterCollection;
  wallet: Wallet;
  /** NFTs the user asked for. */
  quantity: number;
  affiliate?: string;
  timeoutMs?: number;
  nowMs?: number;
  /**
   * When given, on-chain progress for the SELECTED list is read from it. The
   * root is only known after the list is chosen, so a pre-read cannot supply it.
   */
  provider?: JsonRpcProvider;
  progress?: ScatterProgress | null;
  /**
   * Hard ceiling per NFT, in the native currency's wei. A list above it is
   * skipped by name, not silently minted from — the whole point of a ceiling is
   * that a fallback phase cannot quietly cost more than the caller agreed to.
   */
  maxPriceWei?: bigint | null;
  /**
   * Mint from THIS phase only (its Scatter list id). Set when the operator chose
   * a phase from the report: falling through to a different one would mint
   * something they did not pick.
   */
  onlyListId?: string | null;
}

/** What happened to one list, so a refusal can name every alternative. */
export interface ScatterListVerdict {
  name: string;
  /** Human price, e.g. "0.00306 ETH" or "free". */
  price: string;
  chosen: boolean;
  /** Why this list was skipped. Null on the chosen one. */
  reason: string | null;
}

export interface ScatterPlanOutcome {
  plan: ScatterPlan | null;
  reason: string;
  /** Every list considered, in the order tried. Empty when the API gave none. */
  verdicts: ScatterListVerdict[];
}

/**
 * Build one wallet's mint plan.
 *
 * Returns a reason rather than throwing: every refusal here is a fact about the
 * list or the wallet, and the caller has to show it.
 *
 * A collection can publish several phases at once — "free mint" then "public" —
 * and only one of them has to be usable. This used to pick a single list, so a
 * free phase that had hit its cap ended the whole run with a fact about a list
 * the wallet could not use, while the live phase one row below was never tried
 * (a real drop: free 500/500, public 0/1427, "public" never looked at). It now
 * walks the ranking and takes the first list that passes, keeping every
 * refusal so the caller can print what was skipped and why.
 */
export async function planScatterMint(
  args: ScatterPlanArgs
): Promise<ScatterPlanOutcome> {
  const { slug, wallet, collection } = args;
  const nowMs = args.nowMs ?? Date.now();

  const lists = await getEligibleLists(slug, wallet.address, args.timeoutMs);
  if (lists.length === 0) {
    // Ambiguous by construction: "no list" and "the API did not answer" are the
    // same empty array. Say which it might be rather than claiming no list exists.
    return {
      plan: null,
      reason:
        `no mint list came back for ${wallet.address}. Either this wallet is not ` +
        `eligible for any list, or the Scatter API did not answer — re-run to tell them apart.`,
      verdicts: [],
    };
  }

  // Independent of any list: when the collection itself is minted out, no phase
  // can help, so say that instead of one reason per list.
  if (collection.maxItems != null && collection.numItems != null && collection.numItems >= collection.maxItems) {
    return {
      plan: null,
      reason: `${collection.name} is minted out (${collection.numItems}/${collection.maxItems}).`,
      verdicts: [],
    };
  }

  const considered = args.onlyListId
    ? rankLists(lists, nowMs).filter((l) => l.id === args.onlyListId)
    : rankLists(lists, nowMs);
  if (args.onlyListId && considered.length === 0) {
    return {
      plan: null,
      reason: `phase "${args.onlyListId}" is not one Scatter offers this wallet any more — the drop may have changed since the report.`,
      verdicts: [],
    };
  }

  const verdicts: ScatterListVerdict[] = [];
  for (const list of considered) {
    const price = describeListPrice(list);
    const attempt = await tryPlanList(args, list, nowMs);
    if (attempt.plan) {
      verdicts.push({ name: list.name, price, chosen: true, reason: null });
      return { plan: attempt.plan, reason: "", verdicts };
    }
    verdicts.push({ name: list.name, price, chosen: false, reason: attempt.reason });
  }

  const detail = verdicts.map((v) => `"${v.name}" (${v.price}) — ${v.reason}`).join(" | ");
  return {
    plan: null,
    reason: `no mint list could be used: ${detail}`,
    verdicts,
  };
}


// ── The phase report ────────────────────────────────────────────────────────
//
// A Scatter collection publishes its phases as a list, and a wallet is usually
// eligible for several at once. Which one to mint from is a decision, not a
// lookup: a free phase that has hit its cap and a paid one that is wide open are
// both "live", and only the operator knows whether paying is acceptable. So the
// report shows every phase with its real state — status, price, phase limit,
// wallet limit, eligibility — and the caller picks. This mirrors the OpenSea
// phase inventory (printDropsInventory) rather than deciding silently.

/**
 * What a phase is ACTUALLY doing right now.
 *
 * `listStatus` only reads the clock, and the clock lies by omission: a phase with
 * no end time is "LIVE" from its start forever, including after its allocation is
 * gone. On the pilk drop that printed
 *
 *     Status: LIVE (open-ended)      ← free mint, 500/500 claimed
 *
 * which is the opposite of the truth the next line admitted. The status now folds
 * the window together with what the chain says about supply and about this wallet,
 * so the word on the Status line is the runtime verdict, not the schedule.
 */
export type PhaseRuntimeStatus =
  | "live"
  | "not-yet-live"
  | "ended"
  | "sold-out"
  | "wallet-exhausted"
  | "minted-out"
  | "unknown";

export interface PhaseRuntime {
  status: PhaseRuntimeStatus;
  /** e.g. "LIVE — 1426 of 1427 left, 15 for this wallet". */
  label: string;
  /** The numbers behind the word, for the report. */
  evidence: string;
}

export function runtimePhaseStatus(args: {
  window: { status: PhaseStatus; startsAt: number | null; endsAt: number | null; label: string };
  listLimit: number | null;
  listMinted: number | null;
  walletLimit: number | null;
  walletMinted: number | null;
  /** NFTs this run wants. */
  requested: number;
  /** True when the collection itself has reached max supply. */
  collectionMintedOut: boolean;
}): PhaseRuntime {
  const { window, listLimit, listMinted, walletLimit, walletMinted, requested } = args;

  if (args.collectionMintedOut) {
    return { status: "minted-out", label: "MINTED OUT — the collection is at max supply", evidence: "collection at max supply" };
  }
  if (window.status === "not-yet-live") {
    return { status: "not-yet-live", label: `NOT YET LIVE — ${window.label}`, evidence: window.label };
  }
  if (window.status === "ended") {
    return { status: "ended", label: `ENDED — ${window.label}`, evidence: window.label };
  }
  if (window.status === "unknown") {
    return { status: "unknown", label: `UNKNOWN — ${window.label}`, evidence: "window unknown" };
  }

  // From here the window is open; what the chain says decides the rest.
  const listGone = listLimit != null && listMinted != null && listMinted >= listLimit;
  if (listGone) {
    return {
      status: "sold-out",
      label: `SOLD OUT — window open, ${listMinted}/${listLimit} claimed`,
      evidence: `phase allocation used up (${listMinted}/${listLimit})`,
    };
  }
  const walletGone = walletLimit != null && walletMinted != null && walletMinted >= walletLimit;
  if (walletGone) {
    return {
      status: "wallet-exhausted",
      label: `WALLET USED — window open, this wallet has taken ${walletMinted}/${walletLimit}`,
      evidence: `this wallet's allocation is used up (${walletMinted}/${walletLimit})`,
    };
  }
  if (listMinted == null || (listLimit != null && walletMinted == null && walletLimit != null)) {
    return {
      status: "unknown",
      label: "LIVE window, but the claimed count could not be read from the contract",
      evidence: "claimed count unreadable",
    };
  }

  const left = listLimit != null ? listLimit - (listMinted ?? 0) : null;
  const mine = walletLimit != null && walletMinted != null ? walletLimit - walletMinted : null;
  const canMint = Math.min(left ?? Number.MAX_SAFE_INTEGER, mine ?? Number.MAX_SAFE_INTEGER);
  const leftText = left != null ? `${left} of ${listLimit} left` : "no phase cap";
  const mineText = mine != null ? `${mine} for this wallet` : "no wallet cap";

  if (canMint < requested) {
    return {
      status: "live",
      label: `LIVE — only ${canMint} mintable (${leftText}, ${mineText}), fewer than the ${requested} requested`,
      evidence: `only ${canMint} left for this wallet`,
    };
  }
  return {
    status: "live",
    label: `LIVE — ${leftText}, ${mineText}`,
    evidence: `${leftText}, ${mineText}`,
  };
}

export interface ScatterPhaseReport {
  /** 1-based, in the order the report lists them (ranked, best first). */
  index: number;
  list: ScatterList;
  /** Window verdict: live / not-yet-live / ended / unknown. */
  window: PhaseStatus;
  /** The runtime verdict: what this phase is actually doing now. */
  status: PhaseRuntimeStatus;
  /** e.g. "SOLD OUT — window open, 500/500 claimed". */
  statusLabel: string;
  /** The numbers behind the status word. */
  statusEvidence: string;
  /** "2027-01-01 12:00 → open-ended", local time. */
  windowLabel: string;
  priceLabel: string;
  currencySymbol: string;
  walletLimit: number | null;
  listLimit: number | null;
  listMinted: number | null;
  listLeft: number | null;
  walletMinted: number | null;
  /** How many more NFTs this wallet may take from this phase right now. */
  walletCanMint: number | null;
  /** True when Scatter returned this phase for this wallet (i.e. it can mint it). */
  eligible: boolean;
  /** True when this phase can mint the requested quantity right now. */
  usable: boolean;
  /** Why it cannot, when it cannot. */
  reason: string | null;
}

/** Read on-chain progress for every phase of a wallet, then describe each. */
export async function reportScatterPhases(args: {
  slug: string;
  collection: ScatterCollection;
  wallet: Wallet;
  quantity: number;
  provider?: JsonRpcProvider;
  nowMs?: number;
  maxPriceWei?: bigint | null;
}): Promise<ScatterPhaseReport[]> {
  const { slug, collection, wallet, quantity } = args;
  const nowMs = args.nowMs ?? Date.now();
  const lists = await getEligibleLists(slug, wallet.address);
  const ranked = rankLists(lists, nowMs);
  const out: ScatterPhaseReport[] = [];

  for (let i = 0; i < ranked.length; i++) {
    const list = ranked[i];
    const win = listStatus(list, nowMs);
    const unitSize = unitSizeOf(list);
    const nfts = Math.ceil(quantity / unitSize) * unitSize;
    // The root is what the contract files mints under; without it the counts are
    // unknown, which the report says rather than showing a confident zero.
    const progress = args.provider
      ? await readScatterProgress(args.provider, collection.address, list.root, wallet.address)
      : { walletMinted: null, listMinted: null };

    const listLimit = isUnlimited(list.list_limit) ? null : Number(list.list_limit);
    const walletLimit = isUnlimited(list.wallet_limit) ? null : Number(list.wallet_limit);
    const listMinted = progress.listMinted;
    const walletMinted = progress.walletMinted;
    const listLeft = listLimit != null && listMinted != null ? Math.max(0, listLimit - listMinted) : null;
    const walletLeft = walletLimit != null && walletMinted != null ? Math.max(0, walletLimit - walletMinted) : null;
    // The wallet's own room, capped by what the phase has left. Null when either
    // number is unreadable — an unknown remainder is not a zero.
    const walletCanMint =
      walletLeft == null && listLeft == null
        ? null
        : Math.min(walletLeft ?? Number.MAX_SAFE_INTEGER, listLeft ?? Number.MAX_SAFE_INTEGER);

    const price = listPriceBaseUnits(list);
    const overPrice =
      args.maxPriceWei != null && price != null && price > args.maxPriceWei * BigInt(unitSize);

    // The status the report shows is the RUNTIME verdict — window plus what the
    // chain says about supply and about this wallet — not the schedule.
    const runtime = runtimePhaseStatus({
      window: win,
      listLimit,
      listMinted,
      walletLimit,
      walletMinted,
      requested: nfts,
      collectionMintedOut:
        collection.maxItems != null && collection.numItems != null && collection.numItems >= collection.maxItems,
    });

    let reason: string | null = null;
    if (!win.open) reason = win.label;
    else if (args.maxPriceWei != null && !isNativeList(list)) {
      reason = `prices in ${list.currency_symbol || list.currency_address}, cannot be checked against a native ceiling`;
    } else if (overPrice) {
      reason = `${formatEther(price!)} ${list.currency_symbol || "native"} per unit is above the ${formatEther(args.maxPriceWei!)} ceiling per NFT`;
    } else if (walletCanMint == null) {
      reason = "remaining allocation could not be read from the contract — refusing to assume room";
    } else if (walletCanMint <= 0) {
      reason = listLeft === 0
        ? `phase allocation used up (${listMinted}/${listLimit})`
        : `this wallet's allocation is used up (${walletMinted}/${walletLimit})`;
    } else if (walletCanMint < nfts) {
      reason = `only ${walletCanMint} left for this wallet, fewer than the ${nfts} requested`;
    }

    out.push({
      index: i + 1,
      list,
      window: win.status,
      status: runtime.status,
      statusLabel: runtime.label,
      statusEvidence: runtime.evidence,
      windowLabel:
        `${win.startsAt != null ? formatLocalTime(new Date(win.startsAt)) : "unknown"} → ` +
        `${win.endsAt != null ? formatLocalTime(new Date(win.endsAt)) : "open-ended"}`,
      priceLabel: describeListPrice(list),
      currencySymbol: list.currency_symbol || (isNativeList(list) ? "native" : "tokens"),
      walletLimit,
      listLimit,
      listMinted,
      listLeft,
      walletMinted,
      walletCanMint,
      eligible: true,
      usable: reason == null,
      reason,
    });
  }
  return out;
}

/**
 * When, if at all, to wait before minting.
 *
 * A Scatter phase that has not opened yet is the one case where firing is wrong
 * and waiting is the whole point — and the CLI used to fire immediately with no
 * way to say otherwise: `--at` and `--when-open` were parsed, handed to the
 * FCFS/OpenSea branch, and never reached this one. Pointing the tool at a drop
 * whose only usable phase opened in ten minutes minted nothing and never said it
 * could have waited.
 *
 * The rules, in the order they are applied:
 *
 *   --at <time>      fire at that time. A time already past is not an error: it
 *                    means "now", and the run says so.
 *   --when-open      fire at the first phase that opens. If one is open already,
 *                    that is now.
 *   --phase <n|name> pinning a phase that has not opened schedules THAT phase.
 *                    Pinning one that is sold out or ended does not: waiting
 *                    cannot bring it back, so it is refused with the reason.
 *   (nothing)        fire now — scheduling is never guessed from the state; an
 *                    operator who wants to wait says so.
 */
export type ScatterWaitKind = "none" | "at" | "phase-open";

export interface ScatterWaitPlan {
  kind: ScatterWaitKind;
  /** Absolute ms to fire at, or null to fire now. */
  fireAtMs: number | null;
  /** The phase the wait is aimed at, when it is one. */
  target: ScatterPhaseReport | null;
  /** What will happen, in one line. */
  reason: string;
  error?: string;
}

export function planScatterWait(args: {
  reports: ScatterPhaseReport[];
  nowMs: number;
  /** --at, already parsed to ms. */
  atMs?: number | null;
  whenOpen?: boolean;
  /** --phase */
  phaseSpec?: string | null;
}): ScatterWaitPlan {
  const { reports, nowMs } = args;
  const openNow = reports.filter((r) => r.usable);
  const future = reports
    .filter((r) => r.status === "not-yet-live")
    .sort((a, b) => (a.list.start_time ?? "").localeCompare(b.list.start_time ?? ""));

  // 1. --at wins: it says exactly when to fire.
  if (args.atMs != null) {
    if (args.atMs <= nowMs) {
      return { kind: "none", fireAtMs: null, target: null, reason: "the --at time has already passed — firing now" };
    }
    return {
      kind: "at",
      fireAtMs: args.atMs,
      target: null,
      reason: `--at ${formatLocalTime(new Date(args.atMs))}`,
    };
  }

  // 2. --phase: honour the pick, and wait for it when it simply has not opened.
  if (args.phaseSpec) {
    const m = matchList(reports.map((r) => r.list), args.phaseSpec);
    if ("error" in m) return { kind: "none", fireAtMs: null, target: null, reason: "", error: m.error };
    const pinned = reports.find((r) => r.list === m.list)!;
    if (pinned.usable) {
      return { kind: "none", fireAtMs: null, target: pinned, reason: `phase ${pinned.index} is open` };
    }
    if (pinned.status === "not-yet-live") {
      const start = pinned.list.start_time ? Date.parse(pinned.list.start_time) : NaN;
      if (!Number.isFinite(start)) {
        return {
          kind: "none", fireAtMs: null, target: pinned, reason: "",
          error: `phase ${pinned.index} "${pinned.list.name}" has not opened and its start time is unknown — nothing to schedule against`,
        };
      }
      return {
        kind: "phase-open",
        fireAtMs: start,
        target: pinned,
        reason: `waiting for phase ${pinned.index} "${pinned.list.name}" to open`,
      };
    }
    return {
      kind: "none", fireAtMs: null, target: pinned, reason: "",
      error: `phase ${pinned.index} "${pinned.list.name}" cannot mint right now — ${pinned.statusLabel}`,
    };
  }

  // 3. --when-open: the first phase that opens, or now if one is already open.
  if (args.whenOpen) {
    if (openNow.length) {
      return { kind: "none", fireAtMs: null, target: openNow[0], reason: `phase ${openNow[0].index} "${openNow[0].list.name}" is already open` };
    }
    const next = future[0];
    if (!next) {
      return {
        kind: "none", fireAtMs: null, target: null, reason: "",
        error: `--when-open: no phase is going to open — ${reports.map((r) => `"${r.list.name}": ${r.statusLabel}`).join(" | ")}`,
      };
    }
    const start = next.list.start_time ? Date.parse(next.list.start_time) : NaN;
    if (!Number.isFinite(start)) {
      return {
        kind: "none", fireAtMs: null, target: next, reason: "",
        error: `--when-open: phase ${next.index} "${next.list.name}" has no start time — nothing to schedule against`,
      };
    }
    return {
      kind: "phase-open",
      fireAtMs: start,
      target: next,
      reason: `waiting for phase ${next.index} "${next.list.name}" to open`,
    };
  }

  // 4. No scheduling requested.
  return { kind: "none", fireAtMs: null, target: null, reason: "firing now" };
}

/** Print the phase report, in the shape of the OpenSea phase inventory. */
export function printScatterPhases(
  reports: ScatterPhaseReport[],
  ctx: { collection: ScatterCollection; wallet: string; chainName: string }
): void {
  const { collection, wallet, chainName } = ctx;
  console.log(chalk.bold.white(`\nAll phases for ${collection.name} (Scatter)`));
  console.log(chalk.gray(`  Chain:      ${chainName}`));
  console.log(chalk.gray(`  Wallet:     ${wallet}`));
  console.log(chalk.gray(`  Contract:   ${collection.address}`));
  console.log(chalk.gray(`  Minted:     ${collection.numItems ?? "?"}/${collection.maxItems ?? "?"}`));
  console.log(chalk.gray(`  Phases:     ${reports.length} for this wallet`));

  for (const r of reports) {
    // The colour follows the RUNTIME status, so a phase that is live by the clock
    // but sold out on chain is not painted green.
    const colour =
      r.status === "live" ? chalk.green
        : r.status === "not-yet-live" || r.status === "unknown" ? chalk.yellow
          : r.status === "sold-out" || r.status === "wallet-exhausted" ? chalk.red
            : chalk.gray;
    console.log(chalk.bold.white(`\n  Phase ${r.index}: ${r.list.name}`));
    console.log(chalk.gray(`  ${"─".repeat(62)}`));
    console.log(chalk.gray(`    Window:      ${r.windowLabel}`));
    console.log(colour(`    Status:      ${r.statusLabel}`));
    console.log(
      chalk.gray(
        `    Price:       ${r.priceLabel}` +
          (r.walletLimit != null ? ` × ${r.walletLimit} per wallet` : " · unlimited per wallet")
      )
    );
    // Phase capacity and what is left of it — a different question from the
    // wallet's own allowance, and printing one number for both is how a report
    // says "N left" when N is the wallet's remainder.
    if (r.listLimit != null) {
      console.log(
        chalk.gray(
          `    Allocation:  ${r.listMinted ?? "?"}/${r.listLimit} used` +
            (r.listLeft != null ? ` — ${r.listLeft} left` : "")
        )
      );
    } else {
      console.log(chalk.gray(`    Allocation:  no phase cap`));
    }
    console.log(
      r.walletMinted == null || r.walletLimit == null
        ? chalk.gray(`    You have:    ${r.walletMinted ?? "?"} minted in this phase`)
        : chalk.gray(`    You have:    ${r.walletMinted}/${r.walletLimit} minted in this phase`)
    );
    console.log(
      r.walletCanMint == null
        ? chalk.gray(`    You can mint: unknown`)
        : r.walletCanMint <= 0
          ? chalk.red(`    You can mint: 0 — this phase's allocation is used up`)
          : chalk.gray(`    You can mint: ${r.walletCanMint}`)
    );
    console.log(chalk.green(`    ✓ eligible — Scatter returned this phase for this wallet`));
    // The status line already carries the supply verdict; only a reason that is
    // NOT the status (a price ceiling, a quantity cap) needs its own line.
    if (r.reason && r.reason !== r.statusEvidence) {
      console.log(chalk.yellow(`    Not usable: ${r.reason}`));
    }
  }

  const usable = reports.filter((r) => r.usable);
  console.log();
  console.log(
    usable.length
      ? chalk.green(`  ${usable.length} of ${reports.length} phase(s) can mint right now.`)
      : chalk.red(`  No phase can mint right now.`)
  );
}

/**
 * Pick the phase to mint from.
 *
 * `spec` is what `--phase` carried (a number or a name). Without one, an
 * interactive run asks.
 *
 * A HEADLESS run (the window, or `--yes`) does not choose when there is a choice
 * to make: it proceeds only when exactly one phase can mint, and otherwise
 * refuses and names the phases so the operator can pick one. `--yes` means "do
 * not stop to confirm", not "decide which phase I want" — the previous version
 * took the first usable phase silently, which is how a paid phase got minted
 * without anyone choosing it.
 */
/**
 * The phase menu: the report's rows, numbered, so the choice is a number rather than a
 * memory test. Printed immediately before the question a terminal answers, and before
 * the refusal a window gets — the same rows either way, so the two surfaces can never
 * offer different choices.
 */
export function printPhaseMenu(reports: ScatterPhaseReport[]): void {
  if (!reports.length) return;
  const width = Math.max(...reports.map((r) => r.list.name.length));
  console.log(chalk.gray("\n  Choose a phase:"));
  for (const r of reports) {
    const who = `[${r.index}] ${r.list.name.padEnd(width)}`;
    const line = `    ${who}  ${r.statusLabel}`;
    console.log(r.usable ? chalk.white(line) : chalk.gray(line));
  }
}

export async function chooseScatterPhase(args: {
  reports: ScatterPhaseReport[];
  spec?: string | null;
  interactive: boolean;
  ask?: (question: string) => Promise<string>;
}): Promise<{ report: ScatterPhaseReport } | { error: string; needsChoice?: boolean }> {
  const { reports, spec, interactive } = args;
  if (!reports.length) return { error: "Scatter returned no phases for this wallet" };

  if (spec) {
    const m = matchList(reports.map((r) => r.list), spec);
    if ("error" in m) return { error: m.error };
    const r = reports.find((x) => x.list === m.list);
    if (!r) return { error: `phase "${spec}" was not in the report` };
    if (!r.usable) return { error: `phase ${r.index} "${r.list.name}" cannot mint right now — ${r.reason}` };
    return { report: r };
  }

  const usable = reports.filter((r) => r.usable);
  if (!usable.length) {
    const why = reports.map((r) => `"${r.list.name}": ${r.reason}`).join(" | ");
    return { error: `no phase can mint right now — ${why}` };
  }

  // The menu comes AFTER the report and immediately BEFORE the question: the report
  // explains, the menu chooses, and neither is a paragraph to re-read.
  if (interactive && args.ask) printPhaseMenu(reports);

  if (!interactive || !args.ask) {
    // No one can be asked, so nothing is chosen. Not even when only one phase can
    // mint: a phase costs money and belongs to the operator, and "there was only
    // one" is the tool deciding — quietly — that the choice did not matter.
    const menu = usable.map((r) => `[${r.index}] ${r.list.name}`).join(", ");
    return {
      error:
        usable.length === 1
          ? `"${usable[0].list.name}" is the only phase that can mint — pass --phase ${usable[0].index} ` +
            `(or --phase "${usable[0].list.name}") to mint from it. Nothing was sent.`
          : `${usable.length} phases can mint right now — choose one with --phase <n|name>: ` +
            `${menu}. Nothing was sent.`,
      needsChoice: true,
    };
  }

  for (;;) {
    const answer = (await args.ask(`  Phase number (1-${reports.length}, default ${usable[0].index}): `)).trim();
    if (!answer) return { report: usable[0] };
    const m = matchList(reports.map((r) => r.list), answer);
    if ("error" in m) { console.log(chalk.yellow(`  ${m.error}`)); continue; }
    const r = reports.find((x) => x.list === m.list)!;
    if (!r.usable) {
      console.log(chalk.yellow(`  Phase ${r.index} "${r.list.name}" cannot mint right now — ${r.reason}`));
      continue;
    }
    return { report: r };
  }
}

/** The list's price per unit, as the operator would say it. */
export function describeListPrice(list: ScatterList): string {
  const price = listPriceBaseUnits(list);
  const symbol = list.currency_symbol || (isNativeList(list) ? "native" : "tokens");
  if (price == null) return `unknown price in ${symbol}`;
  if (price === 0n) return "free";
  // ERC20 prices have their own decimals; show the raw decimal Scatter sent.
  if (!isNativeList(list)) return `${list.token_price} ${symbol}`;
  return `${formatEther(price)} ${symbol}`;
}

/**
 * Try ONE list. Refusals are returned, never thrown, so the caller can move on
 * to the next phase with the reason kept for the report.
 */
async function tryPlanList(
  args: ScatterPlanArgs,
  list: ScatterList,
  nowMs: number
): Promise<{ plan: ScatterPlan | null; reason: string }> {
  const { collection, wallet, quantity } = args;

  const window = listWindow(list, nowMs);
  if (!window.open) {
    return { plan: null, reason: `"${list.name}" is not open — it ${window.reason}.` };
  }

  const unitSize = unitSizeOf(list);
  const units = Math.ceil(quantity / unitSize);
  const nfts = units * unitSize;

  // A ceiling is per NFT, in native wei. A list priced in another token cannot be
  // checked against it, so it is skipped by name rather than assumed cheap.
  if (args.maxPriceWei != null) {
    if (!isNativeList(list)) {
      return {
        plan: null,
        reason: `it prices in ${list.currency_symbol || list.currency_address}, which cannot ` +
          `be checked against a ${formatEther(args.maxPriceWei)} native ceiling per NFT.`,
      };
    }
    const unitPrice = listPriceBaseUnits(list);
    if (unitPrice != null && unitPrice > args.maxPriceWei * BigInt(unitSize)) {
      return {
        plan: null,
        reason: `it costs ${formatEther(unitPrice)} ${list.currency_symbol || "native"} per ` +
          `unit, above the ${formatEther(args.maxPriceWei)} per NFT ceiling.`,
      };
    }
  }

  // Caps are in NFTs, not units: Scatter's own docs tell creators to set the
  // wallet limit in multiples of the unit size, which only makes sense if the
  // limit counts NFTs.
  const progress = args.provider
    ? await readScatterProgress(args.provider, collection.address, list.root, wallet.address)
    : (args.progress ?? null);
  if (!isUnlimited(list.wallet_limit)) {
    // An unreadable mint count is NOT zero. Guessing zero here would bypass the
    // cap and broadcast an over-limit mint.
    if (progress?.walletMinted == null) {
      return {
        plan: null,
        reason: `"${list.name}" has a wallet limit (${list.wallet_limit}) but the wallet's minted count could not be read — refusing to assume 0.`,
      };
    }
    const used = progress.walletMinted;
    const remaining = Number(list.wallet_limit) - used;
    if (remaining < nfts) {
      const allowedUnits = Math.floor(remaining / unitSize);
      if (allowedUnits <= 0) {
        return {
          plan: null,
          reason: `"${list.name}" has no allowance left for ${wallet.address} ` +
            `(${used}/${list.wallet_limit} used).`,
        };
      }
      return {
        plan: null,
        reason:
          `"${list.name}" allows ${remaining} more NFT(s) to this wallet ` +
          `(${used}/${list.wallet_limit} used), fewer than the ${nfts} requested. ` +
          `Re-run with --quantity ${allowedUnits * unitSize} or less.`,
      };
    }
  }
  if (!isUnlimited(list.list_limit)) {
    if (progress?.listMinted == null) {
      return {
        plan: null,
        reason: `"${list.name}" has a list limit (${list.list_limit}) but the minted count could not be read — refusing to assume 0.`,
      };
    }
    const minted = progress.listMinted;
    if (minted + nfts > Number(list.list_limit)) {
      return {
        plan: null,
        reason:
          `"${list.name}" does not have ${nfts} left (list limit ${list.list_limit}, ` +
          `${minted} minted).`,
      };
    }
  }

  let tx: ScatterMintTx;
  try {
    tx = await buildScatterMint({
      collectionAddress: collection.address,
      chainId: collection.chainId,
      minterAddress: wallet.address,
      lists: [{ id: list.id, quantity: units }],
      affiliate: args.affiliate,
      timeoutMs: args.timeoutMs,
    });
  } catch (e: any) {
    // The list can also be closed on Scatter's side (sold out, paused) while the
    // chain still shows room. That is a fact about THIS list, so fall through.
    return { plan: null, reason: `Scatter would not build the mint: ${e?.message ?? e}` };
  }

  const payment = tx.listPayments.find((p) => p.id === list.id) ?? tx.listPayments[0] ?? null;
  const pricePerUnit = listPriceBaseUnits(list);
  const paymentValue = payment ? BigInt(payment.paymentValue || 0) : null;
  const nativeFeeValue = payment ? BigInt(payment.nativeFeeValue || 0) : null;

  // Cross-check the API's quote against the list's stated price. The API is
  // authoritative for what will be charged; a mismatch means our model of the
  // price is wrong, which is worth saying out loud rather than silently sending.
  let quoteMismatch: string | null = null;
  if (pricePerUnit != null && paymentValue != null) {
    const expected = pricePerUnit * BigInt(units);
    if (expected !== paymentValue) {
      quoteMismatch =
        `the API quoted ${paymentValue} for ${units} unit(s) but the list price ` +
        `${list.token_price} ${list.currency_symbol || ""} implies ${expected}.`;
    }
  }
  // Sending less native value than the stated fee cannot succeed. Summed over
  // every list payment, not just the first: a multi-list mint carries one fee
  // per list.
  const feeTotal = tx.listPayments.reduce((a, p) => a + BigInt(p.nativeFeeValue || 0), 0n);
  if (tx.value < feeTotal) {
    return {
      plan: null,
      reason:
        `the mint transaction carries ${tx.value} wei but the quoted native fee is ` +
        `${feeTotal}. Refusing — this would revert.`,
    };
  }

  // The minter calls `to`, so `to` is the contract that pulls the tokens. The
  // reference client approves the collection address; for a batch mint the two
  // differ, and the batch contract is the one that needs the allowance.
  const spender =
    tx.to.toLowerCase() !== collection.address.toLowerCase() ? tx.to : collection.address;

  return {
    plan: {
      wallet,
      list,
      units,
      nfts,
      unitSize,
      pricePerUnit,
      paymentValue,
      nativeFeeValue,
      value: tx.value,
      erc20s: tx.erc20s.map((e) => ({ address: e.address, amount: BigInt(e.amount || 0) })),
      spender,
      to: tx.to,
      data: tx.data,
      windowOpen: true,
      windowReason: null,
      currencySymbol: list.currency_symbol || (isNativeList(list) ? "native" : list.currency_address || ""),
      quoteMismatch,
    },
    reason: "",
  };
}


export interface ScatterWalletResult {
  walletIndex: number;
  walletAddress: string;
  plan: ScatterPlan | null;
  txHash: string | null;
  status: "SUCCESS" | "REVERTED" | "REJECTED" | "TIMEOUT" | "REFUSED";
  receipt?: Awaited<ReturnType<typeof waitForReceipt>>;
  approvalTxHash?: string;
  error?: string;
}

export interface ScatterExecArgs {
  plan: ScatterPlan;
  walletIndex: number;
  rpcUrls: string[];
  chainId: number;
  gasMode?: GasMode;
  gasLimit?: number;
  /** Called before anything is sent; return false to skip this wallet. */
  confirm?: (plan: ScatterPlan) => boolean | Promise<boolean>;
  onMessage?: (msg: string) => void;
  /** Opt-in replace-by-fee during the receipt wait. */
  rbf?: RbfOptions;
}

/**
 * Mint one wallet. The plan is already built, so the only unknowns left are the
 * ERC20 allowance, the nonce and the fee market.
 */
export async function executeScatterMint(args: ScatterExecArgs): Promise<ScatterWalletResult> {
  const { plan, rpcUrls, chainId } = args;
  const wallet = plan.wallet;
  const result: ScatterWalletResult = {
    walletIndex: args.walletIndex,
    walletAddress: wallet.address,
    plan,
    txHash: null,
    status: "REFUSED",
  };

  const provider = rpcProvider(rpcUrls[0], chainId, {
    staticNetwork: true,
    pollingInterval: 1000,
  });
  try {
    // The plan carries a bare Wallet (it was built from a private key, not from
    // a provider). sendTransaction and getNonce both go through wallet.provider,
    // so it must be connected before anything is signed.
    const wallet = plan.wallet.connect(provider);
    if (args.confirm) {
      const ok = await args.confirm(plan);
      if (!ok) {
        result.error = "not confirmed";
        return result;
      }
    }

    // ── ERC20 approvals ────────────────────────────────────────────────────
    // Each entry is a token the mint will pull. Skip the approval only when the
    // allowance already covers the quoted amount.
    for (const erc20 of plan.erc20s) {
      if (erc20.amount <= 0n) continue;
      const token = new Contract(erc20.address, ERC20_ALLOWANCE_ABI, provider);
      let allowed = 0n;
      try {
        allowed = await token.allowance(wallet.address, plan.spender);
      } catch (e: any) {
        result.status = "REFUSED";
        result.error = `could not read the ${erc20.address} allowance: ${e?.message ?? e}`;
        return result;
      }
      if (allowed >= erc20.amount) continue;
      try {
        const tx = await wallet.sendTransaction(
          await token.approve.populateTransaction(plan.spender, MAX_UINT256)
        );
        const receipt = await tx.wait();
        if (receipt?.status === 0) {
          result.status = "REFUSED";
          result.error = `the ${erc20.address} approval reverted on-chain`;
          return result;
        }
        result.approvalTxHash = tx.hash;
        args.onMessage?.(`approval sent: ${tx.hash}`);
      } catch (e: any) {
        result.status = "REFUSED";
        result.error = `the ${erc20.address} approval failed: ${e?.message ?? e}`;
        return result;
      }
    }

    // ── Gas ────────────────────────────────────────────────────────────────
    let gasLimit = args.gasLimit ?? SCATTER_GAS_FLOOR;
    let maxFeePerGas: bigint | undefined;
    let maxPriorityFeePerGas: bigint | undefined;
    try {
      const est = await autoGasBounded(
        provider,
        { to: plan.to, from: wallet.address, data: plan.data, value: plan.value },
        8_000
      );
      if (est) {
        gasLimit = Number(est.gasLimit);
        if (est.maxFeePerGas) maxFeePerGas = est.maxFeePerGas;
        if (est.maxPriorityFeePerGas) maxPriorityFeePerGas = est.maxPriorityFeePerGas;
        args.onMessage?.(`gas estimated: ${gasLimit}`);
      } else {
        args.onMessage?.(`gas estimation inconclusive — using the ${gasLimit} default.`);
      }
    } catch (e: any) {
      // A revert is a verdict: the node has already said this will not succeed.
      // A transport fault is not, so that falls back to the default.
      if (isIndeterminateRpcError(e)) {
        args.onMessage?.(`gas estimation inconclusive (${e?.message ?? e}) — using the ${gasLimit} default.`);
      } else {
        result.status = "REFUSED";
        result.error = `gas estimation reverted: ${e?.message ?? e}`;
        return result;
      }
    }

    const nonce = await wallet.getNonce();

    const rawTx = await wallet.signTransaction({
      to: plan.to,
      data: plan.data,
      value: plan.value,
      nonce,
      maxFeePerGas,
      maxPriorityFeePerGas,
      gasLimit,
      type: 2,
      chainId,
    });
    const blast: PreparedBlast = prepareBlast(rawTx);

    const endpoints = parseRpcEndpoints(rpcUrls);
    const ranking = rankRpcEndpoints(rpcUrls);
    const ranked = await settleRanking(ranking, 5_000);
    const blastEndpoints: RankedEndpoint[] =
      ranked && ranked.length > 0 ? ranked : endpoints.map((e) => ({ ...e, latencyMs: null }));

    const { txHash, responsePromise } = blastToAll(blast, blastEndpoints, {
      firstWave: BLAST_FIRST_WAVE,
      escalateAfterMs: 350,
    });
    result.txHash = txHash;

    const results = await responsePromise;
    const alreadyKnown = /already known|known transaction|already exists|already have|duplicate transaction/i;
    const accepted = results.some((r) => r.txHash !== null || alreadyKnown.test(r.error ?? ""));
    if (!accepted) {
      const reasons = [...new Set(results.map((r) => r.error).filter(Boolean))];
      result.status = "REJECTED";
      result.error = reasons.join(" | ") || "no endpoint accepted the transaction";
      return result;
    }

    const accepting = results.find((r) => r.txHash != null);
    let url = rpcUrls[0];
    if (accepting) {
      // Resolve by INDEX, never by label — a label lookup can return a
      // different endpoint than the one that accepted, and the receipt poll
      // then reports a landed mint as UNKNOWN.
      const ep = blastEndpoints[accepting.index];
      if (ep) url = ep.url;
    }
    const ordered = [url, ...rpcUrls.filter((u) => u !== url)];
    const monitor = args.rbf?.enabled
      ? createRbfMonitor(args.rbf, {
          walletIndex: args.walletIndex,
          address: wallet.address,
          wallet,
          txHash,
          nonce,
          to: plan.to,
          data: plan.data,
          value: plan.value,
          gasLimit,
          maxFeePerGas: maxFeePerGas ?? 0n,
          maxPriorityFeePerGas: maxPriorityFeePerGas ?? 0n,
          chainId,
          endpoints: blastEndpoints,
          rpcUrls,
        })
      : null;
    const receipt = await waitForReceipt(txHash, ordered, 60_000, {
      onStalled: monitor ? (elapsed) => monitor.onStalled(elapsed) : undefined,
      stallAfterMs: args.rbf?.triggerMs ?? 2500,
    });
    if (monitor) result.txHash = monitor.currentHash();
    if (!receipt) {
      result.status = "TIMEOUT";
      result.error = `no receipt in 60s — check: ${explorerTx(chainId, result.txHash ?? txHash)}`;
      return result;
    }
    result.receipt = receipt;
    result.status = receipt.status === "SUCCESS" ? "SUCCESS" : "REVERTED";
    if (receipt.status !== "SUCCESS") result.error = "the mint transaction reverted on-chain";
    return result;
  } finally {
    try {
      provider.destroy();
    } catch (e) {
      swallow(e, "scatter-mint.ts:executeScatterMint");
      // Already destroyed.
    }
  }
}

/** Human-readable summary of a plan, for the confirm prompt and the log. */
export function describeScatterPlan(plan: ScatterPlan): string {
  const price =
    plan.pricePerUnit != null
      ? formatEther(plan.pricePerUnit)
      : "unknown";
  const symbol = plan.currencySymbol || "native";
  const qty =
    plan.unitSize > 1
      ? `${plan.units} unit(s) × ${plan.unitSize} = ${plan.nfts} NFT(s)`
      : `${plan.nfts} NFT(s)`;
  const erc20 = plan.erc20s.length
    ? ` + ${plan.erc20s.map((e) => `${formatEther(e.amount)} via ${e.address.slice(0, 10)}…`).join(", ")}`
    : "";
  return `${plan.list.name}: ${qty} for ${price} ${symbol}${erc20}, sending ${formatEther(plan.value)} native`;
}

// ── CLI entry ───────────────────────────────────────────────────────────────

export interface ScatterCliOptions {
  wallets?: string | null;
  chain?: string | null;
  quantity?: number | null;
  affiliate?: string | null;
  /** --phase: which phase to mint from (a number from the report, or its name). */
  phase?: string | null;
  /** --yes: never stop to ask — take the first phase that can mint. */
  yes?: boolean | null;
  /** --at: fire at this time instead of now (ISO, "in 5m", "30s", "HH:MM"). */
  at?: string | null;
  /** --when-open: fire at the first phase that opens. */
  whenOpen?: boolean | null;
  /** --max-price: per-NFT ceiling, in native units ("0.01", "free", "any"). */
  maxPrice?: string | null;
  /** --rbf: opt in to replace-by-fee during the receipt wait. */
  rbf?: boolean | null;
}

/**
 * `npm start -- --scatter <slug>` — mint a Scatter collection directly.
 *
 * Mirrors runFcfsBranchCli: no interactive chain/gas prompts, so a missing
 * value is an error rather than a silent guess.
 */
export async function runScatterBranchCli(
  log: RunLogger,
  targetArg: string,
  opts: ScatterCliOptions = {}
): Promise<void> {
  const chainKey = requireChain("scatter", opts.chain);
  const chainProfile = resolveChain(chainKey);
  if (!chainProfile) throw new Error(`Unknown chain "${chainKey}"`);
  rememberChain(chainProfile.key);

  const envRpcs = (process.env[`RPC_URL_${chainKey.toUpperCase()}`] || "").split(",").filter(Boolean);
  const { urls: candidateRpcs } = await resolveRpcsForChain(chainKey, envRpcs);
  const rpcPlan = await planRpcs(candidateRpcs, chainProfile.chainId);
  let rpcUrls = rpcPlan.urls;
  if (rpcUrls.length === 0) throw new Error(`No usable RPC endpoints for ${chainProfile.name}`);

  const parsed = parseTarget(targetArg);
  // `--scatter` is an explicit platform choice, so resolve through Scatter rather
  // than the OpenSea-first slug path: a bare slug can resolve on BOTH platforms
  // (verified live — "nockmilio" resolves on OpenSea and on Scatter, to the same
  // contract), and the OpenSea-first rule would send it down the wrong branch.
  const slug =
    parsed.platform === "scatter"
      ? parsed.slug
      : !parsed.contract && parsed.slug
        ? parsed.slug
        : null;
  if (!slug) {
    throw new Error(
      `"${targetArg}" is not a Scatter collection slug. The Scatter API resolves by ` +
        `slug only — paste a scatter.art link or the collection slug.`
    );
  }
  const scatter = await getScatterCollection(slug);
  if (!scatter) throw new Error(`Could not resolve a Scatter collection called "${slug}".`);
  const scatterChainKey = chainKeyFromId(scatter.chainId);
  if (!scatterChainKey) {
    throw new Error(
      `${scatter.name} is on chain id ${scatter.chainId}, which this build does not serve. ` +
        `Supported: ${CHAINS.map((c) => c.key).join(", ")}.`
    );
  }
  const resolved: ResolvedTarget = {
    platform: "scatter",
    contract: scatter.address,
    chainKey: scatterChainKey,
    slug,
    scatter,
    amount: parsed.amount,
    resolvedViaFallback: false,
  };

  // A Scatter link can name a different chain than the one on the CLI. Minting
  // through the wrong chain's endpoints is a guaranteed failure, so switch.
  if (resolved.chainKey !== chainKey) {
    const alt = resolveChain(resolved.chainKey);
    if (!alt) throw new Error(`Target is on unknown chain "${resolved.chainKey}".`);
    const altEnv = (process.env[`RPC_URL_${alt.key.toUpperCase()}`] || "").split(",").filter(Boolean);
    const { urls: altCandidates } = await resolveRpcsForChain(alt.key, altEnv);
    const altPlan = await planRpcs(altCandidates, alt.chainId);
    if (altPlan.urls.length === 0) {
      throw new Error(
        `Target is on ${alt.name}, but no RPC endpoints are configured for it. ` +
          `Set RPC_URL_${alt.key.toUpperCase()} or pass --chain ${alt.key}.`
      );
    }
    console.log(chalk.yellow(`\n  ⚠ Target is on ${alt.name} — switching chains and endpoints.`));
    rpcUrls = altPlan.urls;
  }

  // The collection's own chain id is authoritative for the mint call; a
  // mismatch means the RPC set and the collection disagree, and the API would
  // build a transaction for the wrong network.
  if (scatter.chainId !== resolveChain(resolved.chainKey)!.chainId) {
    throw new Error(
      `${scatter.name} reports chain id ${scatter.chainId}, but ${resolved.chainKey} is chain ` +
        `${resolveChain(resolved.chainKey)!.chainId}. Refusing — the mint would be built for the wrong network.`
    );
  }

  const keys = await promptKeys(log, opts.wallets);
  if (keys.length === 0) throw new Error("No wallet keys provided.");
  const wallets = keys.map((k) => new Wallet(k));

  const quantity = Math.max(1, Math.floor(opts.quantity ?? 1));
  log.field("quantity", quantity);

  // A per-NFT ceiling, in native wei. The window has offered --max-price on this
  // action since it was written; until now nothing read it, so typing a cap
  // changed nothing. Now a phase above the ceiling is reported as unusable
  // instead of being minted from.
  let unitPriceCapWei: bigint | null = null;
  if (opts.maxPrice) {
    let parsed;
    try {
      parsed = parsePriceSpec(opts.maxPrice, quantity);
    } catch (e: any) {
      throw new Error(`--max-price "${opts.maxPrice}" is not a recognised price: ${e?.message ?? e}`);
    }
    if (parsed && !parsed.isUnlimited && parsed.maxPriceWei != null) {
      unitPriceCapWei = parsed.maxPriceWei / BigInt(quantity);
      log.field("max_price", opts.maxPrice);
      console.log(
        chalk.gray(`  Price ceiling: ${formatEther(unitPriceCapWei)} native per NFT.`)
      );
    }
  }
  log.field("wallet_count", wallets.length);
  log.field("chain", resolved.chainKey);
  log.field("scatter_slug", scatter.slug);
  const rbfEnabled = opts.rbf ?? (process.stdin.isTTY
    ? await askYesNo("Enable replace-by-fee if the mint has no receipt after 2.5s?", false)
    : false);
  log.field("rbf", String(rbfEnabled));
  if (rbfEnabled) {
    console.log(chalk.gray("  RBF on: a pending mint will be re-signed at a higher tip after 2.5s."));
  }
  const rbfOpts = { enabled: rbfEnabled };

  console.log(chalk.bold.white(`\n${scatter.name} (Scatter)`));
  console.log(chalk.gray(`  ${scatter.numItems ?? "?"}/${scatter.maxItems ?? "?"} minted · chain ${resolved.chainKey}`));

  // Set when the report was printed at fire time, so the first wallet does not
  // print the same block again a second later. Later wallets still print their
  // own: eligibility and cap use are per wallet.
  let printedAtFireTime = false;

  // ── Scheduling, decided once for the collection ──────────────────────────
  // `--at`, `--when-open` and a `--phase` that has not opened yet all mean "do
  // not fire now". The wait happens BEFORE the wallet loop so every wallet fires
  // against the same clock, and the state is re-read after it: a plan built
  // twenty minutes early is a guess about supply.
  {
    const probe = wallets[0];
    const provider0 = rpcProvider(rpcUrls[0], scatter.chainId, { staticNetwork: true });
    let reports0: ScatterPhaseReport[];
    try {
      reports0 = await reportScatterPhases({
        slug: scatter.slug,
        collection: scatter,
        wallet: probe,
        quantity,
        provider: provider0,
        maxPriceWei: unitPriceCapWei ?? undefined,
      });
    } finally {
      try { provider0.destroy(); } catch (e) { swallow(e, "scatter-mint.ts:scheduling"); }
    }

    // Nobody can be asked in a headless run, and the phase is not the tool's to
    // pick — so say which ones can mint NOW, before any scheduled wait is spent
    // on a decision that will only be refused at the end of it.
    const canAsk = Boolean(process.stdin.isTTY) && !opts.yes;
    if (!canAsk && !opts.phase) {
      printScatterPhases(reports0, {
        collection: scatter,
        wallet: probe.address,
        chainName: resolveChain(resolved.chainKey)!.name,
      });
      const need = await chooseScatterPhase({ reports: reports0, interactive: false });
      if ("error" in need) {
        printPhaseMenu(reports0);
        console.log(chalk.yellow(`\n  ✗ ${need.error}`));
        log.warn(`phase not chosen: ${need.error}`);
        return;
      }
    }

    const wait = planScatterWait({
      reports: reports0,
      nowMs: Date.now(),
      atMs: opts.at ? parseWhen(opts.at) * 1000 : null,
      whenOpen: Boolean(opts.whenOpen),
      phaseSpec: opts.phase ?? null,
    });
    if (wait.error) {
      console.log(chalk.yellow(`\n  ✗ ${wait.error}`));
      log.warn(`scheduling refused: ${wait.error}`);
      return;
    }
    if (wait.fireAtMs != null && wait.reason) {
      // Print the state the decision was taken on, then the schedule.
      printScatterPhases(reports0, {
        collection: scatter,
        wallet: probe.address,
        chainName: resolveChain(resolved.chainKey)!.name,
      });
      const when = new Date(wait.fireAtMs);
      console.log(chalk.bold.white(`\n⏰ Scheduled — ${wait.reason}`));
      console.log(chalk.gray(`  Fires ${formatLocalTime(when)} (${formatRemaining(wait.fireAtMs - Date.now())} from now)`));
      console.log(chalk.gray(`  Nothing is sent before then. Ctrl-C ends the wait.`));
      log.field("scheduled_at", String(Math.floor(wait.fireAtMs / 1000)));
      log.field("schedule_reason", wait.reason);
      await waitForMintTime(when, 0);

      // Re-read at T-0: the caps, the price ceiling and the phase state may all
      // have moved while we sat here.
      const provider1 = rpcProvider(rpcUrls[0], scatter.chainId, { staticNetwork: true });
      try {
        const after = await reportScatterPhases({
          slug: scatter.slug,
          collection: scatter,
          wallet: probe,
          quantity,
          provider: provider1,
          maxPriceWei: unitPriceCapWei ?? undefined,
        });
        console.log(chalk.gray(`\n  Re-read at fire time:`));
        printScatterPhases(after, {
          collection: scatter,
          wallet: probe.address,
          chainName: resolveChain(resolved.chainKey)!.name,
        });
        printedAtFireTime = true;
      } finally {
        try { provider1.destroy(); } catch (e) { swallow(e, "scatter-mint.ts:scheduling"); }
      }
    } else if (wait.reason && (opts.at || opts.whenOpen)) {
      // --at in the past, or --when-open with a phase already open: say so rather
      // than looking like the flags were ignored.
      console.log(chalk.gray(`  ${wait.reason}`));
    }
  }

  let ok = 0;
  for (let i = 0; i < wallets.length; i++) {
    const wallet = wallets[i];
    console.log(chalk.bold.white(`\n[W${i}] ${wallet.address}`));

    const provider = rpcProvider(rpcUrls[0], scatter.chainId, { staticNetwork: true });
    let planned: Awaited<ReturnType<typeof planScatterMint>>;
    try {
      // Every phase, with its status, caps and this wallet's eligibility — then
      // the operator picks. Reporting and choosing live here (not inside the
      // planner) so the decision is made on what was printed.
      const reports = await reportScatterPhases({
        slug: scatter.slug,
        collection: scatter,
        wallet,
        quantity,
        provider,
        maxPriceWei: unitPriceCapWei ?? undefined,
      });
      if (!(printedAtFireTime && i === 0)) {
        printScatterPhases(reports, {
          collection: scatter,
          wallet: wallet.address,
          chainName: resolveChain(resolved.chainKey)!.name,
        });
      }
      const choice = await chooseScatterPhase({
        reports,
        spec: opts.phase ?? null,
        interactive: Boolean(process.stdin.isTTY) && !opts.yes,
        ask: (q) => askText(q),
      });
      if ("error" in choice) {
        console.log(chalk.yellow(`  ✗ ${choice.error}`));
        // Do not let a phase that has not opened read as a dead end: it is a
        // scheduling decision, and it is one flag away.
        const soon = reports.filter((r) => r.status === "not-yet-live");
        if (soon.length && !opts.at && !opts.whenOpen) {
          console.log(
            chalk.gray(
              `    Phase ${soon[0].index} "${soon[0].list.name}" opens ` +
              `${soon[0].windowLabel.split(" → ")[0]} — --when-open waits for it, --phase ${soon[0].index} waits for that one.`
            )
          );
        }
        log.warn(`W${i} refused: ${choice.error}`);
        // A phase choice is collection-level, so repeating the same refusal for
        // every wallet adds nothing. Say it once and stop.
        if ("needsChoice" in choice && choice.needsChoice) return;
        continue;
      }
      console.log(
        chalk.green(
          `  Using phase ${choice.report.index} "${choice.report.list.name}"` +
          (opts.phase ? ` (--phase ${opts.phase}).` : ".")
        )
      );

      planned = await planScatterMint({
        slug: scatter.slug,
        collection: scatter,
        wallet,
        quantity,
        affiliate: opts.affiliate ?? undefined,
        provider,
        maxPriceWei: unitPriceCapWei ?? undefined,
        onlyListId: choice.report.list.id,
      });
    } finally {
      try { provider.destroy(); } catch (e) { swallow(e, "scatter-mint.ts:altEnv"); /* already destroyed */ }
    }
    if (!planned.plan) {
      console.log(chalk.yellow(`  ✗ ${planned.reason}`));
      log.warn(`W${i} refused: ${planned.reason}`);
      continue;
    }
    const p = planned.plan;
    console.log(chalk.green(`  ✓ ${describeScatterPlan(p)}`));
    if (p.quoteMismatch) {
      console.log(chalk.yellow(`  ⚠ quote mismatch: ${p.quoteMismatch}`));
    }

    const result = await executeScatterMint({
      plan: p,
      walletIndex: i,
      rpcUrls,
      chainId: scatter.chainId,
      onMessage: (m) => console.log(chalk.gray(`  ${m}`)),
      rbf: rbfOpts,
    });

    if (result.status === "SUCCESS") {
      ok++;
      console.log(chalk.green(`  ✓ minted — ${result.txHash}`));
      console.log(chalk.gray(`    block ${result.receipt?.block} · gas ${result.receipt?.gasUsed}`));
    } else {
      console.log(chalk.red(`  ✗ ${result.status}: ${result.error ?? "no detail"}`));
      log.warn(`W${i} ${result.status}: ${result.error ?? "no detail"}`);
    }
  }

  console.log(chalk.bold.white(`\n===== SCATTER MINT COMPLETE — ${ok}/${wallets.length} succeeded =====`));
  log.field("succeeded", ok);
  log.field("failed", wallets.length - ok);
}
