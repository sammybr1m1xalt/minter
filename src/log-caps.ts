// ── Per-endpoint eth_getLogs capability probe ─────────────────────────────────
//
// Public Ethereum RPCs differ wildly in what unaddressed eth_getLogs they allow:
//   - Alchemy free tier: 10-block range
//   - Cloudflare: 800-block range, but silently returns [] for unaddressed
//     Transfer queries (0 logs where Alchemy sees 6600 in the same 10 blocks)
//   - drpc / 1rpc / Pokt: 50-100 blocks
//   - publicnode: refuses ANY query without an `address`
//
// A fixed 2000-block page plus first-endpoint-wins turned "no RPC can read this
// window" into "no ERC-20 activity found" whenever one endpoint answered []
// for a short window. Probe once per scan:
//   1. a wide unaddressed page to learn each endpoint's max block range, and
//   2. a narrow witness query on a universally active topic to reject endpoints
//      that answer empty logs while another endpoint sees real ones.
// Then adopt the smallest page size all usable endpoints can serve, and refuse
// over-cap windows honestly instead of truncating or claiming an empty chain.

export interface LogCap {
  url: string;
  /** Blocks per page this endpoint accepted; 0 means unusable for unaddressed logs. */
  maxBlocks: number;
  /** Short, key-free reason when unusable. */
  reason?: string;
  host: string;
}

export interface LogCapPlan {
  caps: LogCap[];
  /** Usable endpoints first, biggest cap first; unusable ones are excluded. */
  urls: string[];
  chunkBlocks: number | null;
  detail: string;
}

export interface LogCapOptions {
  urls: string[];
  toBlock: number;
  /** Representative scan topics for the wide range-limit probe. */
  topics: (string | null)[];
  /** Broad always-active topic for the narrow empty-log witness check. */
  witnessTopics: (string | null)[];
  /** Must return the log array or throw on JSON-RPC/HTTP error. */
  call: (url: string, from: number, to: number, topics: (string | null)[]) => Promise<any[]>;
  hardCap?: number;
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return "invalid-url"; }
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
  if (m.includes("rate limit") || m.includes("too many requests")) return "rate limited";
  if (m.includes("unauthorized") || m.includes("apikey") || m.includes("api key")) return "unauthorized";
  if (m.includes("<!doctype") || m.includes("<html")) return "non-JSON response";
  if (m.includes("method not found") || m.includes("not supported")) return "eth_getLogs unsupported";
  return safe.length > 90 ? safe.slice(0, 90) : safe;
}

interface RawCap {
  url: string;
  host: string;
  capOk: boolean;
  capBlocks: number | null;
  capErr: string | null;
  witness: number | null;
  witnessErr: string | null;
}

/** Probe all endpoints in parallel and pick a page size every usable one serves. */
export async function planLogPages(opts: LogCapOptions): Promise<LogCapPlan> {
  const hardCap = opts.hardCap ?? 2000;
  const to = opts.toBlock;
  const wideFrom = Math.max(0, to - Math.min(hardCap - 1, 1999));
  const wideSpan = to - wideFrom + 1;
  const witnessSpan = Math.min(10, wideSpan);
  const witnessFrom = Math.max(0, to - witnessSpan + 1);

  const raw: RawCap[] = await Promise.all(opts.urls.map(async (url): Promise<RawCap> => {
    const host = hostOf(url);
    const [wide, witness] = await Promise.allSettled([
      opts.call(url, wideFrom, to, opts.topics),
      opts.call(url, witnessFrom, to, opts.witnessTopics),
    ]);
    const capErr = wide.status === "rejected"
      ? String((wide.reason as any)?.message ?? wide.reason) : null;
    const witnessErr = witness.status === "rejected"
      ? String((witness.reason as any)?.message ?? witness.reason) : null;
    return {
      url, host,
      capOk: wide.status === "fulfilled",
      capBlocks: wide.status === "fulfilled" ? Math.min(hardCap, wideSpan) : parseLogRangeCap(capErr!),
      capErr,
      witness: witness.status === "fulfilled" ? witness.value.length : null,
      witnessErr,
    };
  }));

  // If any endpoint sees real unaddressed Transfer logs in the same witness
  // window, an endpoint returning [] is silently lying about coverage.
  const maxWitness = Math.max(0, ...raw.map((r) => r.witness ?? 0));
  const caps: LogCap[] = raw.map((r): LogCap => {
    if (maxWitness > 0 && (r.witness === 0 || r.witness === null)) {
      return {
        url: r.url, host: r.host, maxBlocks: 0,
        reason: r.witnessErr
          ? refusalReason(r.witnessErr)
          : "returns empty unaddressed logs",
      };
    }
    // Wide probe hit a transient/quota error with no advertised cap, but the
    // narrow witness actually returned logs — that page size is proven usable.
    if (r.witness !== null && r.witness > 0 && !r.capOk && r.capBlocks === null) {
      return { url: r.url, host: r.host, maxBlocks: Math.min(hardCap, witnessSpan) };
    }
    let cap = r.capOk ? Math.min(hardCap, wideSpan) : (r.capBlocks ?? 0);
    if (!r.capOk && (maxWitness > 0 || r.witness !== null)) {
      // The narrow witness query itself succeeded (or saw logs), so that page
      // size is proven accepted even when the wide probe hit the range cap.
      cap = Math.min(cap || witnessSpan, witnessSpan);
    }
    if (cap > 0) return { url: r.url, host: r.host, maxBlocks: cap };
    return {
      url: r.url, host: r.host, maxBlocks: 0,
      reason: r.capErr ? refusalReason(r.capErr) : "log range refused",
    };
  });

  const usable = caps.filter((c) => c.maxBlocks > 0)
    .sort((a, b) => b.maxBlocks - a.maxBlocks);
  if (!usable.length) {
    const reasons = caps.map((c) => `${c.host}: ${c.reason ?? "unusable"}`).join("; ");
    return {
      caps, urls: [], chunkBlocks: null,
      detail: `no RPC served unaddressed eth_getLogs (${reasons})`,
    };
  }
  const chunkBlocks = Math.min(...usable.map((c) => c.maxBlocks));
  const detail = usable.map((c) => `${c.host}:<=${c.maxBlocks}`).join(", ");
  return {
    caps,
    urls: usable.map((c) => c.url),
    chunkBlocks,
    detail,
  };
}

/** One bounded retry for transient rate limits/timeouts; never fabricates logs. */
export async function fetchLogsWithRetry(
  urls: string[],
  from: number,
  to: number,
  topics: (string | null)[],
  call: (url: string, from: number, to: number, topics: (string | null)[]) => Promise<any[]>,
  delayMs = 400
): Promise<{ logs: any[] | null; error: string | null }> {
  let lastErr = "no RPC answered";
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const url of urls) {
      try {
        return { logs: await call(url, from, to, topics), error: null };
      } catch (e: any) {
        lastErr = String(e?.message ?? e);
      }
    }
    if (attempt === 0 && /rate limit|429|timeout|fetch failed|50[023]|socket/i.test(lastErr)) {
      await new Promise((r) => setTimeout(r, delayMs));
    } else break;
  }
  return { logs: null, error: lastErr };
}
