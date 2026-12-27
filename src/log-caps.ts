// ── Per-endpoint eth_getLogs capability probe ─────────────────────────────────
//
// Public RPCs differ wildly in what unaddressed eth_getLogs they allow:
//   - Alchemy free tier: 10-block range
//   - Cloudflare: 800-block range, but silently returns [] for unaddressed
//     Transfer queries (0 logs where Alchemy sees 6600 in the same 10 blocks)
//   - drpc / 1rpc / Pokt: 50-100 blocks
//   - publicnode: refuses ANY query without an `address`
//   - lagging nodes: reject a head-relative range with "beyond current head"
//
// A fixed 2000-block page plus first-endpoint-wins turned "no RPC can read this
// window" into "no ERC-20 activity found" whenever one endpoint answered []
// for a short window. But an aggressive 2000-block capability probe can itself
// trigger rate limits ("request limit reached", "limit exceeded") and knock
// healthy endpoints out of the pool on L2s. So probe gently in two stages:
//   1. a small 10-block unaddressed query on EVERY endpoint (clamped to that
//      endpoint's own head, with one retry on a transient refusal);
//   2. a single larger page on endpoints that passed stage 1, to discover their
//      true cap — a failed escalation only limits that endpoint's page size,
//      it never removes the endpoint.
// Endpoints that answer empty while another sees real logs are DEMOTED to the
// end of the fallback list, not deleted. Unusable windows are still reported
// honestly as UNKNOWN rather than as an empty chain.

import { swallow } from "./swallow";
export interface LogCap {
  url: string;
  /** Blocks per page this endpoint accepted; 0 means unusable for unaddressed logs. */
  maxBlocks: number;
  /** Short, key-free reason when degraded or unusable. */
  reason?: string;
  host: string;
}

export interface LogCapPlan {
  caps: LogCap[];
  /** Usable endpoints first, biggest cap first; demoted/silent-empty ones last. */
  urls: string[];
  /** Endpoints that answered empty while another saw logs — never trust their [] as coverage. */
  demotedUrls: string[];
  chunkBlocks: number | null;
  detail: string;
}

export interface LogCapOptions {
  urls: string[];
  toBlock: number;
  /** Representative scan topics for the larger range-limit probe. */
  topics: (string | null)[];
  /** Broad always-active topic for the small liveness/witness query. */
  witnessTopics: (string | null)[];
  /** Must return the log array or throw on JSON-RPC/HTTP error. */
  call: (url: string, from: number, to: number, topics: (string | null)[]) => Promise<any[]>;
  /** Optional per-endpoint head reader, so lagging nodes are probed at their own head. */
  blockNumber?: (url: string) => Promise<number>;
  hardCap?: number;
  smallSpan?: number;
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch (e) { swallow(e, "log-caps.ts:hostOf"); return "invalid-url"; }
}

/** Extract an RPC's advertised maximum block range from an error message. */
export function parseLogRangeCap(message: string): number | null {
  const clean = message.replace(/0x[0-9a-f]+/gi, "0xHEX");
  const patterns = [
    /up to a (\d+)\s*block\s*range/i,          // Alchemy: "up to a 10 block range"
    /max(?:imum)?\s*range:\s*(\d+)/i,          // Cloudflare: "Max range: 800"
    /ranges over (\d+) blocks/i,               // drpc
    /limited to \d+\s*-\s*(\d+) blocks/i,      // 1rpc: "0 - 50 blocks"
    /maximum allowed is (\d+) blocks/i,        // Pokt
    /block range[^.\n]{0,60}?(\d+)\s*blocks/i,
  ];
  for (const re of patterns) {
    const m = clean.match(re);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 1) return n;
    }
  }
  return null;
}

function refusalReason(message: string): string {
  // Never echo a pasted RPC URL or Alchemy-style key path into console output.
  const safe = message.replace(/https?:\/\/\S+/gi, "<url>").replace(/\/v\d\/[A-Za-z0-9_-]+/g, "/v*/<key>");
  const m = safe.toLowerCase();
  if (m.includes("specify an address")) return "requires an address";
  if (m.includes("rate limit") || m.includes("too many requests") || m.includes("request limit") || m.includes("limit exceeded")) return "rate limited";
  if (m.includes("unauthorized") || m.includes("apikey") || m.includes("api key")) return "unauthorized";
  if (m.includes("<!doctype") || m.includes("<html")) return "non-JSON response";
  if (m.includes("method not found") || m.includes("not supported") || m.includes("is not allowed")) return "eth_getLogs unsupported";
  return safe.length > 90 ? safe.slice(0, 90) : safe;
}

const isTransient = (message: string): boolean =>
  /rate limit|request limit|limit exceeded|429|timeout|fetch failed|50[023]|socket/i.test(message);

interface RawCap {
  url: string;
  host: string;
  smallOk: boolean;
  smallBlocks: number;
  witness: number | null;
  witnessFrom: number;
  witnessTo: number;
  maxBlocks: number;
  reason: string | null;
  lagging: boolean;
  demoted: boolean;
  ownHead: number | null;
}

/** Probe all endpoints gently and pick a page size every usable one serves. */
export async function planLogPages(opts: LogCapOptions): Promise<LogCapPlan> {
  const hardCap = opts.hardCap ?? 2000;
  const smallSpan = Math.min(opts.smallSpan ?? 10, hardCap);
  const to = opts.toBlock;
  const wideFrom = Math.max(0, to - Math.min(hardCap - 1, 1999));

  // Stage 0+1: read each endpoint's own head, then run ONE small witness query.
  const raw: RawCap[] = await Promise.all(opts.urls.map(async (url): Promise<RawCap> => {
    const host = hostOf(url);
    let ownHead: number | null = null;
    if (opts.blockNumber) {
      try {
        const n = await opts.blockNumber(url);
        if (Number.isInteger(n) && n > 0) ownHead = n;
      } catch (e) { swallow(e, "log-caps.ts:planLogPages"); /* fall back to shared head */ }
    }
    const ownTo = ownHead != null ? Math.min(to, ownHead) : to;
    const smallFrom = Math.max(0, ownTo - smallSpan + 1);
    let smallOk = false;
    let witness: number | null = null;
    let smallErr = "no RPC answered";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const logs = await opts.call(url, smallFrom, ownTo, opts.witnessTopics);
        smallOk = true;
        witness = logs.length;
        break;
      } catch (e: any) {
        smallErr = String(e?.message ?? e);
        if (attempt === 0 && isTransient(smallErr)) {
          await new Promise((r) => setTimeout(r, 350));
        } else break;
      }
    }
    const advertised = parseLogRangeCap(smallErr);
    const smallBlocks = smallOk
      ? Math.min(hardCap, ownTo - smallFrom + 1)
      : advertised != null ? Math.min(hardCap, advertised) : 0;
    return {
      url, host, smallOk, smallBlocks, witness,
      witnessFrom: smallFrom, witnessTo: ownTo,
      maxBlocks: smallBlocks,
      reason: smallOk ? null : refusalReason(smallErr),
      lagging: ownHead != null && ownHead < to - 2,
      demoted: false,
      ownHead,
    };
  }));

  // Stage 2: try to discover a larger page ONLY on endpoints that passed the
  // small probe. A failed escalation keeps the proven small cap — never drops
  // a working endpoint because a wide query hit a quota or a lagging head.
  await Promise.all(raw.map(async (r): Promise<void> => {
    if (!r.smallOk || r.maxBlocks >= hardCap) return;
    const ownTo = r.ownHead != null ? Math.min(to, r.ownHead) : to;
    const from = Math.max(0, Math.min(wideFrom, ownTo - r.maxBlocks));
    try {
      await opts.call(r.url, from, ownTo, opts.topics);
      r.maxBlocks = Math.min(hardCap, ownTo - from + 1);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const cap = parseLogRangeCap(msg);
      if (cap != null) r.maxBlocks = Math.max(r.smallBlocks, Math.min(hardCap, cap));
      // else: keep r.smallBlocks, endpoint stays usable.
    }
  }));

  // Demote (do NOT delete) an endpoint that answered 0 logs on the EXACT same
  // witness range where another endpoint saw real logs: give it one retry first
  // to rule out a transient empty response, then keep it as a last-resort
  // fallback whose [] is never accepted as successful page coverage.
  const positive = raw.filter((q) => q.smallOk && (q.witness ?? 0) > 0);
  await Promise.all(raw.map(async (r): Promise<void> => {
    if (!r.smallOk || r.witness !== 0 || !positive.some((q) =>
      q.witnessFrom === r.witnessFrom && q.witnessTo === r.witnessTo
    )) return;
    try {
      const again = await opts.call(r.url, r.witnessFrom, r.witnessTo, opts.witnessTopics);
      if (again.length > 0) { r.witness = again.length; return; }
    } catch (e) { swallow(e, "log-caps.ts:planLogPages"); /* keep demotion */ }
    r.demoted = true;
  }));

  const caps: LogCap[] = raw.map((r): LogCap => ({
    url: r.url,
    host: r.host,
    maxBlocks: r.maxBlocks,
    reason: r.demoted ? "returns empty unaddressed logs (last fallback)" :
      (r.lagging ? "lagging head (last fallback)" : (r.reason ?? undefined)),
  }));

  const usable = caps.filter((c) => c.maxBlocks > 0)
    .sort((a, b) => {
      const ra = raw.find((r) => r.url === a.url), rb = raw.find((r) => r.url === b.url);
      if (Boolean(ra?.demoted) !== Boolean(rb?.demoted)) return ra?.demoted ? 1 : -1;
      if (Boolean(ra?.lagging) !== Boolean(rb?.lagging)) return ra?.lagging ? 1 : -1;
      return b.maxBlocks - a.maxBlocks;
    });
  if (!usable.length) {
    const reasons = caps.map((c) => `${c.host}: ${c.reason ?? "unusable"}`).join("; ");
    return {
      caps, urls: [], demotedUrls: [], chunkBlocks: null,
      detail: `no RPC served unaddressed eth_getLogs (${reasons})`,
    };
  }
  const chunkBlocks = Math.min(...usable.map((c) => c.maxBlocks));
  const detail = usable.map((c) => `${c.host}:<=${c.maxBlocks}`).join(", ");
  return {
    caps,
    urls: usable.map((c) => c.url),
    demotedUrls: raw.filter((r) => r.demoted).map((r) => r.url),
    chunkBlocks,
    detail,
  };
}

/**
 * Partition [from, to] across usable endpoints by their own caps, newest end
 * first, within a global page budget. A 10-block-rate-limited endpoint can no
 * longer throttle a 2000-block-capable endpoint on the same chain: the fast
 * endpoint takes the bulk of the window, the slow one only covers what is left.
 * Returns null when even the best allocation cannot cover the window.
 */
export function planLogSlices(
  plan: LogCapPlan, from: number, to: number, maxChunks = 150
): Array<{ url: string; from: number; to: number; maxBlocks: number }> | null {
  const slices: Array<{ url: string; from: number; to: number; maxBlocks: number }> = [];
  const demoted = new Set(plan.demotedUrls);
  let cursor = to;
  let used = 0;
  for (const url of plan.urls.filter((u) => !demoted.has(u))) {
    const cap = plan.caps.find((c) => c.url === url)?.maxBlocks ?? 0;
    if (cap <= 0 || cursor < from || used >= maxChunks) break;
    const pages = Math.min(maxChunks - used, Math.ceil((cursor - from + 1) / cap));
    const covered = Math.min(cursor - from + 1, pages * cap);
    const sliceFrom = cursor - covered + 1;
    for (let p = sliceFrom; p <= cursor; p += cap) {
      slices.push({ url, from: p, to: Math.min(cursor, p + cap - 1), maxBlocks: cap });
      used++;
    }
    cursor = sliceFrom - 1;
  }
  if (cursor >= from) return null;
  return slices.reverse();
}

/** Other usable endpoints able to serve a page of this span, as fallbacks. */
export function fallbackUrlsFor(plan: LogCapPlan, span: number): string[] {
  return plan.urls.filter((u) => (plan.caps.find((c) => c.url === u)?.maxBlocks ?? 0) >= span);
}

/** One bounded retry for transient rate limits/timeouts; never fabricates logs. */
export async function fetchLogsWithRetry(
  urls: string[],
  from: number,
  to: number,
  topics: (string | null)[],
  call: (url: string, from: number, to: number, topics: (string | null)[]) => Promise<any[]>,
  delayMs = 400,
  isValid?: (logs: any[], url: string) => boolean
): Promise<{ logs: any[] | null; error: string | null }> {
  let lastErr = "no RPC answered";
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const url of urls) {
      try {
        const logs = await call(url, from, to, topics);
        if (!isValid || isValid(logs, url)) return { logs, error: null };
        lastErr = "empty logs from demoted endpoint";
      } catch (e: any) {
        lastErr = String(e?.message ?? e);
      }
    }
    if (attempt === 0 && isTransient(lastErr)) {
      await new Promise((r) => setTimeout(r, delayMs));
    } else break;
  }
  return { logs: null, error: lastErr };
}
