// ── Fire the moment a mint is actually open ─────────────────────────────────
//
// `--mints` could already schedule on a clock (`--at`) or on a phase getter
// (`--watch-phase`), and the review's point was that neither covers the common
// case: a mint that opens when the OPERATOR flips a switch, with no timestamp
// anywhere and no phase getter to poll. The only evidence is that the call
// starts succeeding — and, when a site fronts the contract, that the site has
// started accepting (`accepting: true`) with supply left (`sold < maxSales`).
//
// `--when-open` polls both. Two rules, both drawn from mistakes already made in
// this repo:
//
//   * A failed probe is not "closed". A dead RPC, a throttled endpoint or an
//     unreadable site means UNKNOWN, and unknown keeps waiting until the
//     timeout rather than firing blind.
//   * "Sold out" is terminal. A site that says `sold >= maxSales` will never
//     accept again this drop, so waiting out the timeout would just delay a
//     refusal the operator needs now.

import type { SelectorReport } from "./mint-inspect";
import type { SiteLimitSummary } from "./site-limits";
import { swallow } from "./swallow";

export type SiteGateState = "open" | "closed" | "sold-out" | "unknown";

export interface SiteGate {
  state: SiteGateState;
  detail: string;
}

/**
 * Turn what the site publishes into a gate verdict.
 *
 * `unknown` is returned when the payload carries nothing decisive — a site that
 * publishes no `accepting` field and no supply numbers cannot block a mint, and
 * pretending it did would hang every run against a minimal site.
 */
export function siteGateFromSummary(summary: SiteLimitSummary | null): SiteGate {
  if (!summary || !summary.ok || !summary.packs.length) {
    return { state: "unknown", detail: summary?.text ?? "site published no pack list" };
  }
  const packs = summary.packs;
  const anyAccepting = packs.some((p) => p.accepting === true);
  const allRefusing = packs.every((p) => p.accepting === false);
  const soldOut = packs.filter((p) => p.sold != null && p.maxSales != null);
  const allSoldOut = soldOut.length > 0 && soldOut.every((p) => p.sold! >= p.maxSales!);
  if (allSoldOut) {
    const p = soldOut[0];
    return { state: "sold-out", detail: `supply exhausted (${p.sold}/${p.maxSales} sold)` };
  }
  if (allRefusing) {
    return { state: "closed", detail: "site reports accepting=false on every pack" };
  }
  if (anyAccepting) {
    return { state: "open", detail: "site reports accepting=true with supply left" };
  }
  return { state: "unknown", detail: "site publishes no accepting flag" };
}

export interface WaitUntilOpenOptions {
  /** Re-probe the selected selector. Injected so this is testable offline. */
  checkLive: () => Promise<{ live: boolean; reason: string }>;
  /** Optional site gate. Absent when no site is attached to the contract. */
  checkSite?: () => Promise<SiteGate>;
  timeoutMs?: number;
  pollMs?: number;
  maxPollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export interface WaitUntilOpenResult {
  opened: boolean;
  /** Why the wait ended, in one line. */
  reason: string;
  waitedMs: number;
  polls: number;
  /** True when continuing to wait could not help (sold out). */
  terminal: boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Poll until the selector is live (and the site, if any, accepts), or until the
 * timeout. Returns a verdict; never throws on transport failure.
 */
export async function waitUntilOpen(opts: WaitUntilOpenOptions): Promise<WaitUntilOpenResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const pollMs = Math.max(250, opts.pollMs ?? 2000);
  const maxPollMs = Math.max(pollMs, opts.maxPollMs ?? 6000);
  const timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;
  const log = opts.log ?? (() => {});
  const startedAt = now();
  const deadline = startedAt + timeoutMs;

  let polls = 0;
  let interval = pollMs;
  let lastReason = "no probe ran";

  for (;;) {
    polls++;

    let site: SiteGate | null = null;
    if (opts.checkSite) {
      try {
        site = await opts.checkSite();
      } catch (e) {
        // A site that will not answer is not a closed mint.
        swallow(e, "when-open.ts:checkSite");
        site = { state: "unknown", detail: "site probe failed" };
      }
    }
    if (site?.state === "sold-out") {
      return {
        opened: false,
        reason: site.detail,
        waitedMs: now() - startedAt,
        polls,
        terminal: true,
      };
    }

    let live: { live: boolean; reason: string };
    try {
      live = await opts.checkLive();
    } catch (e) {
      swallow(e, "when-open.ts:checkLive");
      live = { live: false, reason: "probe failed" };
    }

    if (live.live && (site == null || site.state === "open" || site.state === "unknown")) {
      return {
        opened: true,
        reason: site ? `${live.reason}; ${site.detail}` : live.reason,
        waitedMs: now() - startedAt,
        polls,
        terminal: false,
      };
    }
    lastReason =
      site && site.state !== "unknown" && !live.live
        ? `${live.reason}; site: ${site.state} (${site.detail})`
        : site && site.state === "closed"
          ? `simulation succeeded but the site still refuses: ${site.detail}`
          : live.reason;

    if (now() >= deadline) {
      return {
        opened: false,
        reason: `timed out after ${Math.round((now() - startedAt) / 1000)}s — last: ${lastReason}`,
        waitedMs: now() - startedAt,
        polls,
        terminal: false,
      };
    }
    log(`  … not open yet (${lastReason}) — retrying in ${Math.round(interval / 1000)}s`);
    await sleep(Math.min(interval, Math.max(0, deadline - now())));
    interval = Math.min(Math.round(interval * 1.5), maxPollMs);
  }
}

/**
 * Convenience wrapper: gate on a selector report and an optional site URL.
 *
 * Kept here (not in mint-inspect) so the polling loop above stays pure and the
 * dependency direction is one-way.
 */
export async function waitForReportOpen(args: {
  report: SelectorReport;
  probe: () => Promise<{ live: boolean; reason: string }>;
  site?: (() => Promise<SiteLimitSummary | null>) | null;
  timeoutMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<WaitUntilOpenResult> {
  const checkSite = args.site
    ? async () => siteGateFromSummary(await args.site!())
    : undefined;
  return waitUntilOpen({
    checkLive: args.probe,
    checkSite,
    timeoutMs: args.timeoutMs,
    pollMs: args.pollMs,
    log: args.log,
    now: args.now,
    sleep: args.sleep,
  });
}
