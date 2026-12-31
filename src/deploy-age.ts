// ── When was this contract deployed? ────────────────────────────────────────
//
// `--new <hours>` is a filter, not a column: keep rows deployed inside the window,
// exclude the rest. So the question a chain has to answer is a yes/no — "was this
// contract on the chain at time T?" — and one historical eth_getCode answers it
// exactly, for any contract, verified or not, with no key:
//
//   eth_getCode(addr, blockAt(now - N h)) === "0x"  →  deployed inside the window.
//
// Measured before this was written (see the audit in the task that added it):
// Sourcify carries an exact deployment block for 5 of 20 contracts that were hot
// in a live scan — the other 15 were never verified by anyone, which is precisely
// the population a "what is new" scan is asking about. Etherscan's creation index
// covers every contract, but only on Ethereum for a free key. The chain knows all
// of its own contracts and charges nothing, so it is the tier that always tries:
//
//   1. chain state  — the predicate above, tried across the chain's own endpoints
//   2. Sourcify     — exact deployment block, keyless, 9 of minter's 10 chains
//   3. Etherscan    — exact, complete on Ethereum, only when a key is present
//
// Exactness is preferred when it is available; the predicate is exact for the
// question being asked either way. A chain where no endpoint serves historical
// state (robinhood today: "historical state … is not available") is UNKNOWN, and
// unknown is excluded and reported — never treated as old, never as new.

import { swallow } from "./swallow";

/** Transport, injected so the ladder can be tested without a network. */
export type RpcFn = (url: string, method: string, params: unknown[]) => Promise<unknown>;

export interface DeployAge {
  /** Seconds since the epoch, when a source knows the deployment exactly. */
  ts: number | null;
  /** Which tier answered. `null` means nothing did. */
  how: "etherscan" | "sourcify" | "chain-state" | null;
  /** For chain-state: the endpoint that answered the predicate. */
  rpc: string | null;
  /** True when this row belongs to the window. Unknown is false, always. */
  keep: boolean;
  /** For `unknown`: what each endpoint said, so the report can name it. */
  why: string[];
}

export interface ResolveOpts {
  chainId: number;
  /** The chain's own endpoints, in the order the run already trusts. */
  rpcs: string[];
  /** Now, in seconds — passed in so tests do not depend on the clock. */
  nowSec: number;
  newHours: number;
  /** Exact creation times from Etherscan, when this chain+key can serve them. */
  etherscanCreated?: (addresses: string[]) => Promise<Map<string, number | null>>;
  /** Override for tests. */
  rpc?: RpcFn;
  /** Override for tests. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 12_000;
const SOURCIFY_BASE = "https://sourcify.dev/server/v2/contract";

function defaultRpc(timeoutMs: number): RpcFn {
  return async (url, method, params) => {
    const httpUrl = url.replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");
    const res = await fetch(httpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`${method} HTTP ${res.status}`);
    const body: any = await res.json();
    if (body?.error) throw new Error(`${method}: ${body.error.message ?? "RPC error"}`);
    return body?.result;
  };
}

const hexToNum = (h: unknown): number | null => {
  if (typeof h !== "string" || !/^0x[0-9a-f]+$/i.test(h)) return null;
  const n = Number(BigInt(h));
  return Number.isSafeInteger(n) ? n : null;
};

/** The timestamp of one block, or null when the endpoint will not say. */
async function headerTime(rpc: RpcFn, url: string, block: number): Promise<number | null> {
  try {
    const block_ = await rpc(url, "eth_getBlockByNumber", [`0x${block.toString(16)}`, false]);
    return hexToNum((block_ as any)?.timestamp);
  } catch (e) {
    swallow(e, "deploy-age.ts:headerTime");
    return null;
  }
}

/**
 * The highest block whose timestamp is at or before `targetSec`.
 *
 * Headers are served at any height by every endpoint tested, including the ones
 * that refuse historical *state* — so this is the part that never needs an
 * archive node. Binary search over the height, because block time is not a
 * constant across these chains (robinhood: 0.14s, ethereum: 12.1s).
 */
export async function blockAtTimestamp(
  rpc: RpcFn,
  url: string,
  targetSec: number
): Promise<number | null> {
  let latest: number;
  try {
    const raw = await rpc(url, "eth_blockNumber", []);
    latest = hexToNum(raw) ?? -1;
  } catch (e) {
    swallow(e, "deploy-age.ts:blockAtTimestamp");
    return null;
  }
  if (latest < 0) return null;
  const latestTime = await headerTime(rpc, url, latest);
  if (latestTime === null) return null;
  if (latestTime <= targetSec) return latest;
  let lo = 0;
  let hi = latest;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const t = await headerTime(rpc, url, mid);
    if (t === null) return null;
    if (t <= targetSec) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** code | empty | the reason it could not be read. Never conflates the three. */
async function codeAt(
  rpc: RpcFn,
  url: string,
  address: string,
  block: number
): Promise<{ verdict: "code" | "empty" } | { error: string }> {
  try {
    const code = await rpc(url, "eth_getCode", [address, `0x${block.toString(16)}`]);
    if (typeof code !== "string" || !/^0x[0-9a-f]*$/i.test(code)) return { error: "unreadable eth_getCode result" };
    return { verdict: code === "0x" ? "empty" : "code" };
  } catch (e: any) {
    return { error: e?.message ?? String(e) };
  }
}

/** Sourcify's deployment block for a contract, when anyone has verified it. */
export async function sourcifyDeployBlock(
  chainId: number,
  address: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<number | null> {
  const f = opts.fetchImpl ?? fetch;
  try {
    const res = await f(`${SOURCIFY_BASE}/${chainId}/${address}?fields=deployment`, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) return null; // 404 = nobody verified it. Not an error, a fact.
    const body: any = await res.json();
    // `verifiedAt` is when the source was submitted, NOT when the contract was
    // deployed — a 2021 contract verified in 2024 would read as new. Only the
    // deployment block is usable.
    const n = Number(body?.deployment?.blockNumber);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch (e) {
    swallow(e, "deploy-age.ts:sourcifyDeployBlock");
    return null;
  }
}

/**
 * Resolve a deployment time for each address, preferring an exact one.
 *
 * Returns one entry per address. `keep` is the filter's answer: exact times are
 * compared to the cutoff, the predicate is the cutoff question itself, and
 * anything unanswered is dropped with the reason kept in `why`.
 */
export async function resolveDeployAges(
  addresses: string[],
  opts: ResolveOpts
): Promise<Map<string, DeployAge>> {
  const rpc = opts.rpc ?? defaultRpc(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
  const out = new Map<string, DeployAge>();
  if (!unique.length) return out;
  const cutoff = opts.nowSec - opts.newHours * 3600;

  const set = (addr: string, v: Partial<DeployAge>) => {
    const prev = out.get(addr);
    out.set(addr, {
      ts: v.ts ?? prev?.ts ?? null,
      how: v.how ?? prev?.how ?? null,
      rpc: v.rpc ?? prev?.rpc ?? null,
      keep: v.keep ?? prev?.keep ?? false,
      why: [...(prev?.why ?? []), ...(v.why ?? [])],
    });
  };

  // Addresses a tier has already answered, so no tier re-asks a question another
  // has settled — and none of them falls through by accident.
  const done = new Set<string>();

  // Tier 3, first: when a key exists on a chain whose index covers everything,
  // one call answers for all rows and no probing is needed.
  if (opts.etherscanCreated) {
    try {
      const times = await opts.etherscanCreated(unique);
      for (const addr of unique) {
        const ts = times.get(addr);
        if (typeof ts === "number") {
          set(addr, { ts, how: "etherscan", keep: ts >= cutoff });
          done.add(addr);
        }
      }
    } catch (e: any) {
      set(unique[0], { why: [`Etherscan: ${e?.message ?? e}`] });
    }
  }

  // Tier 2: Sourcify, exact and keyless.
  for (const addr of unique.filter((a) => !done.has(a))) {
    const block = await sourcifyDeployBlock(opts.chainId, addr, { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs });
    if (block === null) continue;
    let ts: number | null = null;
    for (const url of opts.rpcs) {
      ts = await headerTime(rpc, url, block);
      if (ts !== null) break;
    }
    if (ts !== null) {
      set(addr, { ts, how: "sourcify", keep: ts >= cutoff });
      done.add(addr);
    }
  }

  // Tier 1: the predicate, on the chain's own endpoints. The block for the cutoff
  // is computed once per chain, from the first endpoint that can read headers.
  const rest = unique.filter((a) => !done.has(a));
  if (rest.length) {
    let usable: { url: string; block: number } | null = null;
    const headerWhy: string[] = [];
    for (const url of opts.rpcs) {
      const block = await blockAtTimestamp(rpc, url, cutoff);
      if (block !== null) {
        usable = { url, block };
        break;
      }
      headerWhy.push(`${url}: no block for ${new Date(cutoff * 1000).toISOString()}`);
    }
    if (!usable) {
      for (const addr of rest) set(addr, { why: headerWhy.length ? headerWhy : ["no RPC configured"] });
      return out;
    }
    for (const addr of rest) {
      const tried: string[] = [];
      // Any endpoint may answer; pruning is per node, not per chain.
      const order = [usable.url, ...opts.rpcs.filter((u) => u !== usable.url)];
      let answered = false;
      for (const url of order) {
        const res = await codeAt(rpc, url, addr, usable.block);
        if ("error" in res) {
          tried.push(`${shortUrl(url)}: ${res.error}`);
          continue;
        }
        answered = true;
        // Empty at the cutoff and present now (it is in the scan) ⇒ inside the
        // window. Code at the cutoff ⇒ older than the window, which `--new`
        // excludes anyway.
        set(addr, {
          how: "chain-state",
          rpc: url,
          keep: res.verdict === "empty",
        });
        break;
      }
      if (!answered) set(addr, { why: tried.length ? tried : ["no endpoint answered eth_getCode"] });
      else done.add(addr);
    }
  }

  for (const addr of unique) if (!done.has(addr) && !out.has(addr)) set(addr, { why: ["no source answered"] });
  return out;
}

function shortUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** One line summarising how a chain's deploy times were established. */
export function describeAges(ages: Map<string, DeployAge>): {
  kept: number;
  total: number;
  unknown: number;
  counts: Record<string, number>;
} {
  const counts: Record<string, number> = {};
  let kept = 0;
  let unknown = 0;
  for (const age of ages.values()) {
    if (age.how === null) unknown++;
    else counts[age.how] = (counts[age.how] ?? 0) + 1;
    if (age.keep) kept++;
  }
  return { kept, total: ages.size, unknown, counts };
}
