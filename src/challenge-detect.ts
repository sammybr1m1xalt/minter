// ── Does this drop gate minting behind a challenge? ─────────────────────────
//
// Pointing the sniper at a challenge-gated site used to dead-end: the scan named
// a contract, `--mints` found no selector it could call, and nothing said why.
// The reason is not in the contract — it is an off-chain puzzle that has to be
// answered before a voucher exists, so every on-chain tool is correct to report
// "nothing callable here" and every user is correct to read that as "the tool
// failed".
//
// Detection is evidence, in order of strength:
//
//   1. `GET /api/challenge?wallet=0x…01` answered with a grid — that IS the gate
//      (it handed a puzzle to a wallet that has never been seen before).
//   2. `/api/status` answered with the supply/mint counters of a challenge API.
//   3. The page or its bundles mention `/api/challenge` — a shape, not a gate.
//
// Only (1) is called `confident`. (2) and (3) are worth a suggestion, never worth
// a run: naming a challenge flow that does not exist would send a user to a
// command that fails.

import { getAddress } from "ethers";
import { swallow } from "./swallow";

export type ChallengeEvidence = "challenge-endpoint" | "status-endpoint" | "page-text";

export interface ChallengeGate {
  gated: boolean;
  /** True only when a live endpoint handed back a grid. */
  confident: boolean;
  /** Origin to pass to `--challenge`, when a base is known. */
  base: string | null;
  /** The endpoint that answered, for the report. */
  endpoint: string | null;
  evidence: ChallengeEvidence[];
  notes: string[];
}

/** A wallet that has never minted: a challenge issued for it proves nothing about us. */
const PROBE_WALLET = "0x0000000000000000000000000000000000000001";

export interface DetectOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function isGrid(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0 && Array.isArray(v[0]) && v[0].length > 0;
}

/**
 * Probe a site for a challenge gate.
 *
 * Never throws: an unreachable site means "no evidence", not "gated" and not an
 * error the caller has to handle on a path that is only trying to explain itself.
 */
export async function detectChallengeGate(url: string, opts: DetectOptions = {}): Promise<ChallengeGate> {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeout = opts.timeoutMs ?? 8_000;
  const evidence: ChallengeEvidence[] = [];
  const notes: string[] = [];
  let base: string | null = null;
  try {
    base = new URL(url).origin;
  } catch (e) {
    swallow(e, "challenge-detect.ts:origin");
    return { gated: false, confident: false, base: null, endpoint: null, evidence, notes: ["that is not a URL"] };
  }

  // 1. The gate itself: ask for a challenge and see whether one arrives.
  try {
    const res = await doFetch(`${base}/api/challenge?wallet=${getAddress(PROBE_WALLET)}`, {
      signal: AbortSignal.timeout(timeout),
    });
    if (res.ok) {
      const j: any = await res.json().catch(() => null);
      if (j && isGrid(j.grid)) {
        evidence.push("challenge-endpoint");
        notes.push(`GET /api/challenge answered a ${j.gridRows?.length ?? j.grid.length}-row grid`);
        return { gated: true, confident: true, base, endpoint: `${base}/api/challenge`, evidence, notes };
      }
      notes.push("/api/challenge answered, but not with a grid");
    } else {
      notes.push(`/api/challenge answered HTTP ${res.status}`);
    }
  } catch (e: any) {
    notes.push(`/api/challenge unreachable (${e?.name ?? "error"})`);
  }

  // 2. A challenge API's own counters.
  try {
    const res = await doFetch(`${base}/api/status?wallet=${getAddress(PROBE_WALLET)}`, {
      signal: AbortSignal.timeout(timeout),
    });
    if (res.ok) {
      const j: any = await res.json().catch(() => null);
      if (j && (j.maxSupply != null || j.mintedByWallet != null || j.challengeId != null)) {
        evidence.push("status-endpoint");
        notes.push("/api/status reports mint counters");
      }
    }
  } catch (e) {
    swallow(e, "challenge-detect.ts:status");
  }

  // 3. A shape in the page: cheap, and enough to *suggest* the command.
  try {
    const res = await doFetch(base, { signal: AbortSignal.timeout(timeout) });
    if (res.ok) {
      const html = (await res.text()).slice(0, 400_000);
      if (/\/api\/challenge|challengeId/i.test(html)) {
        evidence.push("page-text");
        notes.push("the page mentions /api/challenge");
        // The API is not always on the page's origin: take the first absolute
        // URL the page names, so `--challenge` is pointed at the host that
        // actually answers rather than the one that renders the docs.
        const absolute = html.match(/https?:\/\/[a-z0-9.-]+(?::\d+)?\/api\/challenge/i);
        if (absolute) {
          const host = new URL(absolute[0]).origin;
          if (host !== base) {
            notes.push(`the page names ${host} as the challenge host`);
            base = host;
          }
        }
      }
    }
  } catch (e) {
    swallow(e, "challenge-detect.ts:page");
  }

  return {
    gated: evidence.length > 0,
    confident: false,
    base,
    endpoint: evidence.includes("status-endpoint") ? `${base}/api/status` : null,
    evidence,
    notes,
  };
}

/** One line a caller can print, or null when there is nothing to say. */
export function challengeGateHint(gate: ChallengeGate): string | null {
  if (!gate.gated || !gate.base) return null;
  const strength = gate.confident
    ? "this drop hands out a challenge"
    : "this site looks challenge-gated";
  return `${strength} — the mint needs a voucher, so use: minter --challenge ${gate.base}`;
}
