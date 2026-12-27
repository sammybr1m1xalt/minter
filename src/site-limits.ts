// ── Site-published limits ───────────────────────────────────────────────────
//
// A mint site can enforce a limit the contract knows nothing about. ScrapCage is
// the reference: the packs contract has no per-wallet cap getter at all, while
// /api/packs publishes `playerCap: 5` and the site refuses the 6th pull from
// the same wallet. A report that only reads on-chain getters therefore says
// "no per-wallet limit getter" about a mint that is capped at five a day per
// wallet — the most actionable number in the whole surface.
//
// This module reads what the site PUBLISHES and nothing else. Two rules:
//
//   * A missing field stays null. `playerCap` absent is "not published", never
//     "unlimited" and never a guessed default.
//   * The reset boundary is not invented. No endpoint in the ScrapCage manifest
//     returns a reset timestamp (the front end derives one client-side), so the
//     count is reported as a rolling window that says so, instead of silently
//     assuming midnight UTC.

import { swallow } from "./swallow";
export interface SitePackLimits {
  packId: string;
  /** Per-wallet cap the site advertises, or null when it publishes none. */
  playerCap: number | null;
  /** Total sold / max sales, when the payload carries them. */
  sold: number | null;
  maxSales: number | null;
  accepting: boolean | null;
  /** Price as the site prints it (string — never parsed into a number here). */
  price: string | null;
  /** Reset timestamp, only when the payload actually contains one. */
  resetsAt: string | null;
}

export interface SiteWalletUsage {
  /** Pulls observed in the last 24h. */
  last24h: number | null;
  /** Pulls total, when the payload is complete. */
  total: number | null;
  /** How the window was measured, for the report. */
  window: string;
}

export interface SiteLimitSummary {
  ok: boolean;
  /** One line for the report's Limits row. */
  text: string;
  packs: SitePackLimits[];
  wallet: SiteWalletUsage | null;
  /** Why it could not be read, when ok is false. */
  reason?: string;
}

const num = (v: any): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
  return null;
};

/** Pick the pack list out of any of the shapes a site manifest uses. */
export function extractPackList(payload: any): any[] {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  for (const key of ["packs", "items", "data", "results"]) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  // A single pack object: recognisable by having a playerCap/size/price.
  if ("playerCap" in payload || "maxSales" in payload || "size" in payload) return [payload];
  return [];
}

/** Normalise one pack payload. Unknown fields stay null. */
export function normalisePack(p: any, index: number): SitePackLimits {
  const id =
    p?.id ?? p?.packId ?? p?.pack ?? p?.index ?? p?.name ?? String(index);
  const capRaw = p?.playerCap ?? p?.player_cap ?? p?.walletCap ?? p?.cap;
  const soldRaw = p?.sold ?? p?.pulled ?? p?.minted;
  const maxRaw = p?.maxSales ?? p?.max_sales ?? p?.supply ?? p?.total;
  const resetRaw = p?.resetsAt ?? p?.resetAt ?? p?.nextReset ?? p?.resets_at;
  let resetsAt: string | null = null;
  if (typeof resetRaw === "string" && resetRaw) resetsAt = resetRaw;
  else if (typeof resetRaw === "number" && Number.isFinite(resetRaw)) {
    // Seconds or milliseconds — 1e12 is unambiguous (year 33658 vs 2001).
    resetsAt = new Date(resetRaw > 1e12 ? resetRaw : resetRaw * 1000).toISOString();
  }
  return {
    packId: String(id),
    playerCap: num(capRaw),
    sold: num(soldRaw),
    maxSales: num(maxRaw),
    accepting: typeof p?.accepting === "boolean" ? p.accepting : null,
    price: p?.price == null ? null : String(p.price),
    resetsAt,
  };
}

export function parsePacksPayload(payload: any): SitePackLimits[] {
  return extractPackList(payload).map((p, i) => normalisePack(p, i));
}

/** Timestamp of one pull row, in ms, whatever the field is called. */
export function pullTimeMs(row: any): number | null {
  if (row == null) return null;
  if (typeof row === "number" && Number.isFinite(row)) return row > 1e12 ? row : row * 1000;
  if (typeof row === "string") {
    const asNum = Number(row);
    if (Number.isFinite(asNum) && row.trim() !== "") return asNum > 1e12 ? asNum : asNum * 1000;
    const parsed = Date.parse(row);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof row === "object") {
    // `mintedAt` (ms) is what scrapcage.com/api/wallet-pulls actually returns.
    for (const key of [
      "time", "ts", "timestamp", "mintedAt", "minted_at", "blockTimestamp",
      "blockTime", "createdAt", "created_at", "at", "date",
    ]) {
      if (row[key] != null) {
        const got = pullTimeMs(row[key]);
        if (got != null) return got;
      }
    }
  }
  return null;
}

export function extractPullRows(payload: any): any[] {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  for (const key of ["pulls", "items", "history", "data", "results"]) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

/**
 * Count pulls inside the window.
 *
 * Rows without a usable timestamp are counted as "unknown-time" rather than
 * dropped: dropping them would understate usage, and understating usage is the
 * direction that gets a wallet refused mid-mint.
 */
export function countPulls(
  rows: any[],
  nowMs: number,
  windowMs = 24 * 60 * 60 * 1000
): { inWindow: number; total: number; undated: number } {
  const since = nowMs - windowMs;
  // The cap counts PULLS, not rows: one pull of ten bots is one entry against a
  // playerCap, and /api/wallet-pulls returns one row per bot. De-duplicate by the
  // pull id when the payload has one, so a ten-bot pull cannot look like ten.
  const seen = new Set<string>();
  const unit = (row: any, i: number): string => {
    const id = row?.pullId ?? row?.pull_id ?? row?.id;
    if (id != null) return String(id);
    if (typeof row === "object" && row?.transactionHash && row?.firstBotId != null) {
      return `${row.transactionHash}:${row.firstBotId}`;
    }
    return `#${i}`;
  };
  const seenTotal = new Set<string>();
  let inWindow = 0;
  let undated = 0;
  rows.forEach((row, i) => {
    const key = unit(row, i);
    seenTotal.add(key);
    const t = pullTimeMs(row);
    if (t == null) {
      undated++;
      return;
    }
    if (t >= since && t <= nowMs + 60_000 && !seen.has(key)) {
      seen.add(key);
      inWindow++;
    }
  });
  return { inWindow, total: seenTotal.size, undated };
}

/**
 * Turn published pack + wallet data into the one line the report shows.
 *
 * Never invents a cap: with no playerCap the line says so, and with no dated
 * pulls the usage is "unknown" rather than 0.
 */
export function summariseSiteLimits(
  packs: SitePackLimits[],
  pullRows: any[] | null,
  nowMs: number
): SiteLimitSummary {
  const notes: string[] = [];
  if (!packs.length) {
    return { ok: false, text: "site published no pack list", packs: [], wallet: null, reason: "no packs" };
  }

  const capped = packs.filter((p) => p.playerCap != null);
  let wallet: SiteWalletUsage | null = null;
  if (pullRows) {
    const counted = countPulls(pullRows, nowMs);
    wallet = {
      last24h: counted.undated === pullRows.length ? null : counted.inWindow,
      total: counted.undated === 0 ? counted.total : null,
      window: "last 24h (the API publishes no reset timestamp, so this is a rolling window, not a daily reset)",
    };
    if (counted.undated) {
      notes.push(`${counted.undated} pull row(s) carried no timestamp — excluded from the 24h count`);
    }
  }

  const parts: string[] = [];
  if (capped.length) {
    const capText = capped
      .map((p) => `pack ${p.packId} playerCap=${p.playerCap}`)
      .join(", ");
    parts.push(`site: ${capText}`);
    const cap = capped[0].playerCap!;
    if (wallet?.last24h != null) {
      const left = cap - wallet.last24h;
      parts.push(
        left > 0
          ? `${left} of ${cap} left for this wallet (${wallet.last24h} pulled)`
          : `cap reached: ${wallet.last24h}/${cap} pulled`
      );
    } else if (pullRows) {
      parts.push("wallet usage unknown — pulls are not timestamped");
    }
  } else {
    parts.push("site: no playerCap published");
  }

  const sellable = packs.find((p) => p.sold != null && p.maxSales != null);
  if (sellable) {
    const left = sellable.maxSales! - sellable.sold!;
    parts.push(`supply: ${sellable.sold}/${sellable.maxSales} sold (${left > 0 ? `${left} left` : "sold out"})`);
  }
  const accepting = packs.filter((p) => p.accepting != null);
  if (accepting.length) {
    parts.push(`accepting: ${accepting.map((p) => `${p.packId}=${p.accepting}`).join(", ")}`);
  }
  const resetKnown = packs.filter((p) => p.resetsAt);
  if (resetKnown.length) parts.push(`resetsAt: ${resetKnown.map((p) => `${p.packId}=${p.resetsAt}`).join(", ")}`);
  else if (capped.length) parts.push("resetsAt: not published");

  return {
    ok: true,
    text: parts.join(" · ") + (notes.length ? ` (${notes.join("; ")})` : ""),
    packs,
    wallet,
  };
}

function apiBases(origin: string): string[] {
  let u: URL;
  try {
    u = new URL(origin);
  } catch (e) {
    swallow(e, "site-limits.ts:apiBases");
    return [];
  }
  const bases = [`${u.protocol}//${u.host}`];
  // A path-mounted app (https://host/app) usually serves the API at the origin.
  const trimmed = u.pathname.replace(/\/+$/, "");
  if (trimmed) bases.push(`${u.protocol}//${u.host}${trimmed}`);
  return bases;
}

const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

async function getJson(url: string, timeoutMs: number): Promise<any> {
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": BROWSER_UA },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    swallow(e, "site-limits.ts:getJson");
    throw new Error("not JSON");
  }
}

/**
 * Read the published limits for a site and a wallet.
 *
 * Every failure is reported, never thrown: a site limit is an extra row in the
 * report, and a site that will not answer must not stop the on-chain report.
 */
export async function fetchSiteLimits(
  origin: string,
  wallet: string | null,
  opts: { timeoutMs?: number; nowMs?: number } = {}
): Promise<SiteLimitSummary> {
  const bases = apiBases(origin);
  if (!bases.length) {
    return { ok: false, text: "not a site URL", packs: [], wallet: null, reason: "bad URL" };
  }
  const timeoutMs = opts.timeoutMs ?? 5000;
  const nowMs = opts.nowMs ?? Date.now();

  let packsPayload: any = null;
  const misses: string[] = [];
  for (const base of bases) {
    try {
      packsPayload = await getJson(`${base}/api/packs`, timeoutMs);
      break;
    } catch (e: any) {
      misses.push(`${base}/api/packs → ${e?.message ?? e}`);
    }
  }
  if (packsPayload == null) {
    return {
      ok: false,
      text: `no pack list published (${misses.join("; ")})`,
      packs: [],
      wallet: null,
      reason: "packs unavailable",
    };
  }
  const packs = parsePacksPayload(packsPayload);

  let pullRows: any[] | null = null;
  if (wallet) {
    for (const base of bases) {
      try {
        pullRows = extractPullRows(await getJson(`${base}/api/wallet-pulls/${wallet}`, timeoutMs));
        break;
      } catch (e) {
        swallow(e, "site-limits.ts:fetchSiteLimits");
        // Usage stays unknown; the caps above are still worth showing.
        pullRows = null;
      }
    }
  }
  return summariseSiteLimits(packs, pullRows, nowMs);
}
