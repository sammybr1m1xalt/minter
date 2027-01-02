// ── A fleet of wallets through a challenge gate ──────────────────────────────
//
// What the NULL drop on Ink measured, and why this file exists:
//
//   5,068 mints from 5,064 wallets — one mint per wallet, enforced on-chain.
//   Winners paid a median tip of 0.000 gwei. The window was 443 blocks (~15 min).
//   The only wallets that lost were the last five in the closing block, all with
//   a valid-looking voucher that reverted on-chain.
//
// So the score in a challenge drop is not speed and it is not gas. It is:
// how many wallets you can equip with a valid voucher, and whether you spend
// each wallet's single allowed mint on a call that actually lands.
//
// That makes three things load-bearing, and this module is all three:
//
//   1. CONCURRENCY. Solving is an off-chain round trip (ask → decode → post →
//      voucher). Doing it one wallet at a time makes the fleet as slow as its
//      slowest solve. Workers pull wallets from a queue instead.
//   2. SIMULATE BEFORE SIGNING, per wallet, with that wallet's own voucher. A
//      voucher is wallet-bound, so a simulation with the wrong `from` proves
//      nothing. A definitive revert means "do not spend this wallet" — solve a
//      fresh challenge instead of burning the mint on a receipt.
//   3. KEEP FIRING UNTIL THE SET IS SPENT. Stop on a condition (supply gone,
//      deadline, everyone done), never on the first unlucky wallet.
//
// The engine knows nothing about HTTP or ethers: every effect is injected, so
// the policies above are tested against fakes rather than against a live drop.

import { swallow } from "./swallow";
import type { RunEvent } from "./run-events";

export type WalletState = "queued" | "solving" | "simulating" | "sending" | "confirmed" | "failed" | "given-up";

/** One wallet's life through the run. Rendered as a row, exported as a ledger. */
export interface WalletLedger {
  address: string;
  /** How many mints this wallet should land (--count). */
  goal: number;
  minted: number;
  tokens: string[];
  hashes: string[];
  state: WalletState;
  /** Challenges solved, including the ones whose voucher was thrown away. */
  solves: number;
  /** Vouchers abandoned because a simulation said they would revert. */
  rejectedVouchers: number;
  /** Broadcasts actually signed and sent. */
  sendsAttempted: number;
  /** Blocks the mints landed in, in order. */
  blocks: number[];
  /** Why this wallet stopped, when it stopped short of its goal. */
  reason?: string;
}

export function newLedger(address: string, goal = 1): WalletLedger {
  return {
    address,
    goal: Math.max(1, Math.floor(goal)),
    minted: 0,
    tokens: [],
    hashes: [],
    state: "queued",
    solves: 0,
    rejectedVouchers: 0,
    sendsAttempted: 0,
    blocks: [],
  };
}

/** What a simulation says. `indeterminate` must never be read as "do not send". */
export interface FleetSimulation {
  ok: boolean;
  reverted: boolean;
  indeterminate?: boolean;
  reason?: string;
}

export interface FleetVoucher {
  /** Wei the mint costs. */
  value: bigint;
  /** Calldata for the voucher-bound mint. */
  data: string;
  /** For the log line; not used for decisions. */
  note?: string;
}

export interface FleetSendResult {
  hash: string;
  /** 1 = landed, 0 = reverted. */
  status: number;
  blockNumber?: number;
  tokenId?: string | null;
}

/**
 * Every effect the engine needs. A solve failure must throw an error carrying
 * `kind` when it is final (`sold-out`, `capped`) — everything else is retried,
 * because a dropped HTTP request is not a sold-out drop.
 */
export interface FleetDeps {
  solve(address: string, attempt: number): Promise<FleetVoucher>;
  simulate(address: string, voucher: FleetVoucher): Promise<FleetSimulation>;
  send(address: string, voucher: FleetVoucher): Promise<FleetSendResult>;
  /** Remaining supply when the chain can say, `null` when it cannot. */
  supplyLeft?(): Promise<number | null>;
  /** Tagged log. `tag` is a short wallet label so interleaved lines stay readable. */
  log?(tag: string, line: string): void;
}

export interface FleetOptions {
  /** Wallets in flight. Default 3: enough to hide solve latency, not a hammer. */
  concurrency?: number;
  /** Fresh challenges allowed after a voucher is rejected. Default 3. */
  maxVoucherRetries?: number;
  /** Solve attempts for retryable failures. Default 5 per wallet. */
  maxSolveRetries?: number;
  /** Absolute deadline (epoch ms). Undefined = run until the set is spent. */
  deadline?: number;
  /** Solve and report vouchers, but never sign. */
  dryRun?: boolean;
  /** Injected for tests. */
  now?: () => number;
  /** Called once per mint, for a live table or a log line. */
  onMint?(ledger: WalletLedger, result: FleetSendResult): void;
  /**
   * State transitions as data.
   *
   * The window draws its fleet table from these, so it never has to parse a log
   * line — a rewording would otherwise blank the panel. Failures here are
   * swallowed: describing a run must never be able to stop one.
   */
  onEvent?(event: RunEvent): void;
}

export interface FleetSummary {
  wallets: WalletLedger[];
  minted: number;
  rejectedVouchers: number;
  sendsAttempted: number;
  /** Why the run stopped, when it stopped early: "sold out", "deadline", … */
  stopped: "goal-met" | "sold-out" | "deadline" | "supply-empty" | "all-failed";
  elapsedMs: number;
}

/** Short, unambiguous label for log lines: 0x7d82…601a. */
export function walletTag(address: string): string {
  const a = String(address);
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

/** A solve failure that cannot be retried — the drop is finished with us. */
function isFinalError(err: any): boolean {
  const kind = String(err?.kind ?? "");
  return kind === "sold-out" || kind === "capped";
}

function messageOf(err: any): string {
  return String(err?.message ?? err ?? "unknown error");
}

/**
 * Run every ledger to its goal, or stop for a reason it can name.
 *
 * Workers pull from a shared cursor: one wallet per worker at a time, so a slow
 * solve never blocks the others, and one wallet's refusal never cancels the run.
 */
export async function runFleet(
  ledgers: WalletLedger[],
  deps: FleetDeps,
  opts: FleetOptions = {}
): Promise<FleetSummary> {
  const started = (opts.now ?? Date.now)();
  const concurrency = Math.max(1, Math.min(16, Math.floor(opts.concurrency ?? 3)));
  const maxVoucherRetries = Math.max(0, Math.floor(opts.maxVoucherRetries ?? 3));
  const maxSolveRetries = Math.max(1, Math.floor(opts.maxSolveRetries ?? 5));
  let stop: FleetSummary["stopped"] | null = null;

  const say = (tag: string, line: string) => {
    try {
      deps.log?.(tag, line);
    } catch (e) {
      swallow(e, "challenge-fleet.ts:log");
    }
  };

  const emit = (event: RunEvent) => {
    try {
      opts.onEvent?.(event);
    } catch (e) {
      swallow(e, "challenge-fleet.ts:onEvent");
    }
  };
  /** Every state change goes through here, so the stream cannot miss one. */
  const setState = (ledger: WalletLedger, state: WalletState) => {
    if (ledger.state === state) return;
    ledger.state = state;
    emit({
      t: "wallet",
      at: Date.now(),
      wallet: ledger.address,
      state,
      minted: ledger.minted,
      goal: ledger.goal,
    });
  };

  const stopped = () => stop !== null;
  const stopWith = (why: FleetSummary["stopped"]) => {
    if (!stop) stop = why;
  };

  /** One wallet, one mint at a time, until the goal or a reason to stop. */
  const workWallet = async (ledger: WalletLedger): Promise<void> => {
    const tag = walletTag(ledger.address);
    while (ledger.minted < ledger.goal) {
      if (stopped()) {
        setState(ledger, "given-up");
        ledger.reason ??= `run stopped: ${stop}`;
        return;
      }
      if (opts.deadline != null && (opts.now ?? Date.now)() >= opts.deadline) {
        stopWith("deadline");
        setState(ledger, "given-up");
        ledger.reason ??= "time budget reached";
        return;
      }
      if (deps.supplyLeft) {
        const left = await deps.supplyLeft().catch((e) => {
          swallow(e, "challenge-fleet.ts:supplyLeft");
          return null;
        });
        if (left === 0) {
          stopWith("supply-empty");
          setState(ledger, "given-up");
          ledger.reason ??= "the contract says supply is gone";
          return;
        }
      }

      // ── Solve, with bounded retries for anything that is not final ────────
      let voucher: FleetVoucher | null = null;
      let solveAttempts = 0;
      while (!voucher && solveAttempts < maxSolveRetries) {
        if (stopped()) break;
        solveAttempts++;
        setState(ledger, "solving");
        try {
          voucher = await deps.solve(ledger.address, solveAttempts);
          ledger.solves++;
        } catch (e: any) {
          if (isFinalError(e)) {
            stopWith("sold-out");
            setState(ledger, "given-up");
            ledger.reason = messageOf(e);
            return;
          }
          say(tag, `solve ${solveAttempts}/${maxSolveRetries} failed: ${messageOf(e)}`);
          emit({ t: "note", at: Date.now(), wallet: ledger.address, line: `solve ${solveAttempts}/${maxSolveRetries} failed: ${messageOf(e)}` });
          if (solveAttempts >= maxSolveRetries) {
            setState(ledger, "failed");
            ledger.reason = `could not solve a challenge: ${messageOf(e)}`;
            return;
          }
        }
      }
      if (!voucher) {
        if (stopped()) {
          setState(ledger, "given-up");
          ledger.reason ??= `run stopped: ${stop}`;
        } else {
          setState(ledger, "failed");
          ledger.reason ??= "no voucher after the retry budget";
        }
        return;
      }

      if (opts.dryRun) {
        setState(ledger, "confirmed");
        ledger.reason = "dry run — voucher solved, nothing sent";
        say(tag, `voucher ready (${voucher.note ?? `${voucher.data.length / 2 - 1} bytes`}) — dry run, not sent`);
        return;
      }

      // ── Simulate this wallet's own voucher ───────────────────────────────
      //
      // Per-wallet, because a voucher is bound to the address that asked for it.
      // A definitive revert is information: this voucher is spent, expired, or
      // the wallet is capped — solve again rather than pay gas to learn it.
      setState(ledger, "simulating");
      const sim = await deps.simulate(ledger.address, voucher).catch((e) => {
        return { ok: false, reverted: false, indeterminate: true, reason: messageOf(e) } as FleetSimulation;
      });
      if (sim.reverted) {
        ledger.rejectedVouchers++;
        say(tag, `voucher would revert (${sim.reason ?? "no reason given"}) — not sending it`);
        emit({
          t: "voucher-refused",
          at: Date.now(),
          wallet: ledger.address,
          reason: sim.reason ?? "no reason given",
        });
        if (ledger.rejectedVouchers > maxVoucherRetries) {
          setState(ledger, "failed");
          ledger.reason = `every voucher reverts (${sim.reason ?? "no reason given"})`;
          return;
        }
        continue; // fresh challenge, same wallet: its allowed mint is unspent
      }
      if (sim.indeterminate) {
        // A dead endpoint is "we could not tell". Sending is the lesser risk: a
        // voucher expires in minutes, and a refusal here costs the window.
        say(tag, `simulation unavailable (${sim.reason ?? "no answer"}) — sending anyway`);
        emit({
          t: "note",
          at: Date.now(),
          wallet: ledger.address,
          line: `simulation unavailable (${sim.reason ?? "no answer"}) — sent anyway`,
        });
      }

      // ── Send ─────────────────────────────────────────────────────────────
      setState(ledger, "sending");
      ledger.sendsAttempted++;
      let sent: FleetSendResult;
      try {
        sent = await deps.send(ledger.address, voucher);
      } catch (e: any) {
        setState(ledger, "failed");
        ledger.reason = `send failed: ${messageOf(e)}`;
        say(tag, `send failed: ${messageOf(e)}`);
        return;
      }
      if (sent.status !== 1) {
        // Reverted on-chain: the wallet's mint was NOT consumed, so a fresh
        // voucher is a legitimate retry rather than a duplicate mint.
        ledger.rejectedVouchers++;
        say(tag, `reverted in block ${sent.blockNumber ?? "?"} — solving a fresh challenge`);
        if (ledger.rejectedVouchers > maxVoucherRetries) {
          setState(ledger, "failed");
          ledger.reason = `reverted ${ledger.rejectedVouchers}× on-chain`;
          return;
        }
        continue;
      }
      ledger.minted++;
      ledger.hashes.push(sent.hash);
      if (sent.blockNumber != null) ledger.blocks.push(sent.blockNumber);
      if (sent.tokenId) ledger.tokens.push(sent.tokenId);
      setState(ledger, ledger.minted >= ledger.goal ? "confirmed" : "queued");
      say(
        tag,
        `minted${sent.tokenId ? ` token ${sent.tokenId}` : ""} in block ${sent.blockNumber ?? "?"} (${ledger.minted}/${ledger.goal})`
      );
      emit({
        t: "mint",
        at: Date.now(),
        wallet: ledger.address,
        tokenId: sent.tokenId ?? null,
        block: sent.blockNumber ?? null,
        hash: sent.hash,
        minted: ledger.minted,
        goal: ledger.goal,
      });
      try {
        opts.onMint?.(ledger, sent);
      } catch (e) {
        swallow(e, "challenge-fleet.ts:onMint");
      }
    }
    if (ledger.minted >= ledger.goal) setState(ledger, "confirmed");
  };

  // ── Worker pool ──────────────────────────────────────────────────────────
  let cursor = 0;
  const take = (): WalletLedger | null => (cursor < ledgers.length ? ledgers[cursor++] : null);
  const worker = async (): Promise<void> => {
    for (;;) {
      const ledger = take();
      if (!ledger) return;
      try {
        await workWallet(ledger);
      } catch (e: any) {
        // The engine never takes the run down with one wallet.
        setState(ledger, "failed");
        ledger.reason = messageOf(e);
        swallow(e, "challenge-fleet.ts:workWallet");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ledgers.length || 1) }, worker));

  // Any wallet the pool never reached (stopped early) is still accounted for.
  for (const ledger of ledgers) {
    if (ledger.state === "queued") {
      setState(ledger, "given-up");
      ledger.reason ??= stop ? `run stopped: ${stop}` : "not reached";
    }
  }

  for (const ledger of ledgers) {
    emit({
      t: "wallet-end",
      at: Date.now(),
      wallet: ledger.address,
      state: ledger.state,
      minted: ledger.minted,
      goal: ledger.goal,
      ...(ledger.reason ? { reason: ledger.reason } : {}),
    });
  }

  const minted = ledgers.reduce((n, l) => n + l.minted, 0);
  const rejectedVouchers = ledgers.reduce((n, l) => n + l.rejectedVouchers, 0);
  const sendsAttempted = ledgers.reduce((n, l) => n + l.sendsAttempted, 0);
  const everyoneDone = ledgers.every((l) => l.minted >= l.goal);
  const allFailed = ledgers.every((l) => l.minted === 0);
  return {
    wallets: ledgers,
    minted,
    rejectedVouchers,
    sendsAttempted,
    stopped: stop ?? (everyoneDone ? "goal-met" : allFailed ? "all-failed" : "goal-met"),
    elapsedMs: (opts.now ?? Date.now)() - started,
  };
}

/** One-line-per-wallet summary, so a run ends with a ledger instead of a scroll. */
export function fleetSummaryLines(summary: FleetSummary): string[] {
  const lines: string[] = [];
  const minted = summary.wallets.filter((w) => w.minted > 0).length;
  lines.push(
    `${summary.minted} mint(s) from ${minted}/${summary.wallets.length} wallet(s) · ` +
      `${summary.sendsAttempted} send(s) · ${summary.rejectedVouchers} voucher(s) refused before sending · ` +
      `stopped: ${summary.stopped} · ${(summary.elapsedMs / 1000).toFixed(1)}s`
  );
  for (const w of summary.wallets) {
    const tokens = w.tokens.length ? ` token ${w.tokens.join(",")}` : "";
    const blocks = w.blocks.length ? ` block ${w.blocks.join(",")}` : "";
    const why = w.reason ? ` — ${w.reason}` : "";
    lines.push(
      `  ${walletTag(w.address).padEnd(14)} ${`${w.minted}/${w.goal}`.padEnd(5)} ${w.state.padEnd(9)}` +
        `${tokens}${blocks}${why}`
    );
  }
  return lines;
}
