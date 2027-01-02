// ── What is the chain actually calling on this contract? ────────────────────
//
// A selector report answers "what CAN this contract dispatch". It cannot answer
// "what IS being called", and those are different questions with different
// answers: a mint contract during a window is hammered through one selector,
// while a settled ERC-20 is mostly read by indexers, and a gated drop nobody can
// enter gets nothing at all. Guessing which of those you are looking at from the
// dispatch table alone is how a report reads as a verdict.
//
// So this tallies the real thing: for the last N blocks, every transaction whose
// `to` is the contract, bucketed by the first four bytes of its calldata.
//
// What it cannot see, stated once and repeated in every report it feeds:
//
//   • TOP-LEVEL TRANSACTIONS ONLY. A call routed through an aggregator, paymaster,
//     router or multicall has the router as `to`; the contract appears only in the
//     traces, which public RPCs do not serve. Measured on Base USDC: 62 direct
//     calls against 2,696 transactions in the same window. Mint windows are the
//     good case — people call the drop directly — tokens are the bad one.
//   • PUBLIC RPCS DROP BLOCKS. A request for 300 blocks came back with 100. The
//     count of blocks actually read is part of the report, because a window you
//     did not read is not a window.
//   • POPULARITY IS NOT IMPORT. Read-only selectors (ownerOf, supportsInterface,
//     balanceOf) dominate any contract that marketplaces poll. Ranking is by
//     distinct senders, so one bot cannot own the top row, and the section is
//     printed as evidence beneath the dispatch table, never merged into it.
//
// Receipts are cheap here because the filter is narrow: one extra call per tx
// that already matched the contract, not per tx in the block. That buys the most
// useful number in the whole report — how many of those calls REVERTED. "14
// senders, 12 reverted" on a mint selector says people are trying and being
// turned away, which is a different situation from nobody trying.

import { resolveChain } from "./chains";
import { resolveRpcsForChain } from "./rpc-resolver";
import { DEFAULT_READ_CONCURRENCY, mapLimit } from "./concurrency";
import { swallow } from "./swallow";

export interface SelectorCallCount {
  selector: string;
  /** Top-level transactions naming this selector. */
  txs: number;
  /** Distinct `from` addresses — the number the ranking uses. */
  senders: number;
  /** Calls that carried value (the paid-mint shape). */
  valueBearing: number;
  lastBlock: number;
  /** Receipts read for this selector, and how many of them reverted. */
  receiptsRead: number;
  reverted: number | null;
}

export interface CallActivity {
  contract: string;
  chainKey: string;
  /** Blocks asked for, and the highest/lowest actually returned. */
  requested: number;
  scanned: number;
  newestBlock: number | null;
  oldestBlock: number | null;
  /** Every transaction examined, not only the ones that matched. */
  txsScanned: number;
  /** Bytes of block JSON pulled — the honest cost line. */
  bytes: number;
  elapsedMs: number;
  calls: SelectorCallCount[];
  notes: string[];
}

interface Tally {
  selector: string;
  txs: number;
  senders: Set<string>;
  valueBearing: number;
  lastBlock: number;
  /** Capped so a busy contract cannot fill memory with hashes. */
  txHashes: string[];
}

const HASH_CAP = 40;

/**
 * Fold one block's transactions into the tally.
 *
 * Pure and exported because this is the part that decides what a report claims:
 * the contract filter, the calldata slice, sender de-duplication, and the fact
 * that a contract creation (`to: null`) is never a call to anybody.
 */
export function tallyBlock(
  block: { number?: string; transactions?: any[] } | null | undefined,
  contract: string,
  into: Map<string, Tally>
): number {
  let matched = 0;
  if (!block?.transactions?.length) return 0;
  const wanted = contract.toLowerCase();
  const blockNumber = block.number ? Number(block.number) : 0;
  for (const tx of block.transactions) {
    if (!tx?.to || String(tx.to).toLowerCase() !== wanted) continue;
    const input = typeof tx.input === "string" ? tx.input : "";
    // A plain value transfer has no selector. It is activity, but it is not a
    // selector, and inventing "0x" for it would put a fake row in the table.
    if (input.length < 10) continue;
    const selector = input.slice(0, 10).toLowerCase();
    const rec: Tally = into.get(selector) ?? {
      selector,
      txs: 0,
      senders: new Set<string>(),
      valueBearing: 0,
      lastBlock: 0,
      txHashes: [],
    };
    rec.txs++;
    if (typeof tx.from === "string") rec.senders.add(tx.from.toLowerCase());
    if (tx.value != null && tx.value !== "0x0" && tx.value !== "0x" && tx.value !== 0) rec.valueBearing++;
    rec.lastBlock = Math.max(rec.lastBlock, blockNumber);
    if (rec.txHashes.length < HASH_CAP && typeof tx.hash === "string") rec.txHashes.push(tx.hash);
    into.set(selector, rec);
    matched++;
  }
  return matched;
}

/** Rank by distinct senders, then by volume, then by selector for stability. */
export function rankCalls(tally: Map<string, Tally>): Tally[] {
  return [...tally.values()].sort(
    (a, b) =>
      b.senders.size - a.senders.size || b.txs - a.txs || a.selector.localeCompare(b.selector)
  );
}

export interface TraceOptions {
  contract: string;
  chainKey?: string;
  chainId?: number;
  /** How many blocks back to read. Default 300. */
  blocks?: number;
  /**
   * Newest block of the window. Default: the chain head.
   *
   * A drop that closed overnight has an empty *recent* window, and "nobody
   * called this contract" is then a true statement about the wrong period. An
   * anchor lets the same tally be pointed at the blocks the mint actually
   * happened in, which is the only window that answers "what do people call".
   */
  toBlock?: number;
  concurrency?: number;
  rpcUrls?: string[];
  timeoutMs?: number;
  /** Read receipts for the reported selectors to count reverts. Default true. */
  receipts?: boolean;
  /** How many selectors get their receipts read. Default 6. */
  receiptSelectors?: number;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

function emptyActivity(opts: TraceOptions): CallActivity {
  return {
    contract: opts.contract.toLowerCase(),
    chainKey: opts.chainKey ?? "",
    requested: opts.blocks ?? 300,
    scanned: 0,
    newestBlock: null,
    oldestBlock: null,
    txsScanned: 0,
    bytes: 0,
    elapsedMs: 0,
    calls: [],
    notes: [],
  };
}

/**
 * Read the last N blocks and tally the calls to one contract.
 *
 * Never throws: this is a hint line under a report, and an RPC that will not
 * serve blocks is a missing hint, not a failed command. Everything that went
 * wrong comes back in `notes`.
 */
export async function traceCalls(opts: TraceOptions): Promise<CallActivity> {
  const started = Date.now();
  const out = emptyActivity(opts);
  const doFetch = opts.fetchImpl ?? fetch;
  const timeout = opts.timeoutMs ?? 15_000;
  const blocks = Math.max(1, Math.floor(opts.blocks ?? 300));
  out.requested = blocks;

  const chain = opts.chainKey ? resolveChain(opts.chainKey) : opts.chainId ? resolveChain(opts.chainId) : null;
  if (!chain) {
    out.notes.push("no chain resolved — activity not read");
    return out;
  }
  out.chainKey = chain.key;
  const urls = resolveRpcsForChain(chain.key, opts.rpcUrls ?? []).urls;
  if (!urls.length) {
    out.notes.push(`no RPC endpoint for ${chain.name} — activity not read`);
    return out;
  }
  // Fail over between endpoints, remembering the one that last answered. A single
  // endpoint rate-limits a 200-block sweep in seconds (measured: 92 of 200 blocks
  // dropped at HTTP 429), and a window that is 46% missing is not worth reporting
  // when the next endpoint would have served it.
  let preferred = 0;
  const endpointOrder = (): string[] => [urls[preferred], ...urls.filter((_, i) => i !== preferred)];

  const ask = async (url: string, method: string, params: unknown[]) => {
    const res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeout),
    });
    const text = await res.text();
    const bytes = text.length;
    if (!res.ok) return { bytes, error: `HTTP ${res.status}` };
    const j: any = JSON.parse(text);
    if (j?.error) return { bytes, error: j.error.message ?? "rpc error" };
    return { result: j?.result, bytes };
  };

  const rpc = async (
    method: string,
    params: unknown[]
  ): Promise<{ result?: any; bytes: number; error?: string }> => {
    let bytes = 0;
    let lastError = "rpc failed";
    for (const url of endpointOrder()) {
      try {
        const res = await ask(url, method, params);
        bytes += res.bytes;
        if (res.error) {
          lastError = res.error;
          continue;
        }
        preferred = urls.indexOf(url);
        return { result: res.result, bytes };
      } catch (e: any) {
        lastError = e?.message ?? "rpc failed";
      }
    }
    return { bytes, error: lastError };
  };

  const head = await rpc("eth_blockNumber", []);
  if (head.error || head.result == null) {
    out.notes.push(`block height unavailable (${head.error ?? "no result"}) — activity not read`);
    return out;
  }
  let headNumber = Number(head.result);
  if (opts.toBlock != null && Number.isFinite(opts.toBlock)) {
    // A window cannot be anchored in the future: the anchor is clamped to the
    // head and the note says so, rather than silently reading empty blocks.
    if (opts.toBlock > headNumber) {
      out.notes.push(
        `anchor block ${opts.toBlock} is above the head (${headNumber}) — the window ended at the head`
      );
    }
    headNumber = Math.min(Math.floor(opts.toBlock), headNumber);
  }
  const numbers = Array.from({ length: blocks }, (_, i) => headNumber - i).filter((n) => n > 0);

  const tally = new Map<string, Tally>();
  let scanned = 0;
  let txsScanned = 0;
  let bytes = head.bytes;
  let missing = 0;
  let firstError: string | null = null;
  const read: number[] = [];

  await mapLimit(numbers, opts.concurrency ?? DEFAULT_READ_CONCURRENCY, async (n) => {
    const res = await rpc("eth_getBlockByNumber", ["0x" + n.toString(16), true]);
    bytes += res.bytes;
    if (res.error) {
      missing++;
      firstError ??= res.error;
      return;
    }
    if (!res.result) {
      // A null block is "not served", not "empty block" — count it as missing.
      missing++;
      return;
    }
    scanned++;
    read.push(n);
    txsScanned += res.result.transactions?.length ?? 0;
    tallyBlock(res.result, out.contract, tally);
  });

  out.scanned = scanned;
  out.txsScanned = txsScanned;
  out.bytes = bytes;
  // The window reported is the one actually read: a gap in the middle of the
  // range would otherwise be described as if it had been examined.
  out.newestBlock = read.length ? Math.max(...read) : null;
  out.oldestBlock = read.length ? Math.min(...read) : null;

  const ranked = rankCalls(tally);
  const wanted = ranked.slice(0, Math.max(1, opts.receiptSelectors ?? 6));
  const readReceipts = opts.receipts !== false;

  const calls: SelectorCallCount[] = ranked.map((rec) => ({
    selector: rec.selector,
    txs: rec.txs,
    senders: rec.senders.size,
    valueBearing: rec.valueBearing,
    lastBlock: rec.lastBlock,
    receiptsRead: 0,
    reverted: null,
  }));

  if (readReceipts && wanted.length) {
    const receiptOf = async (hash: string): Promise<boolean | null> => {
      const res = await rpc("eth_getTransactionReceipt", [hash]);
      if (res.error || !res.result) return null;
      return res.result.status === "0x1";
    };
    const perSelector = await mapLimit(wanted, 4, async (rec) => {
      const hashes = rec.txHashes.slice(0, 12);
      const statuses = await mapLimit(hashes, 4, receiptOf);
      const known = statuses.filter((s): s is boolean => s !== null);
      return {
        selector: rec.selector,
        read: known.length,
        reverted: known.filter((ok) => !ok).length,
        unknown: hashes.length - known.length,
      };
    });
    for (const r of perSelector) {
      const row = calls.find((c) => c.selector === r.selector);
      if (!row) continue;
      row.receiptsRead = r.read;
      row.reverted = r.read ? r.reverted : null;
    }
    if (perSelector.some((r) => r.unknown > 0)) {
      out.notes.push("some receipts were unavailable — the revert count is a floor, not a total");
    }
  }

  out.calls = calls;
  out.elapsedMs = Date.now() - started;

  if (missing) {
    out.notes.push(
      `${missing} of ${numbers.length} block(s) were not served${firstError ? ` (${firstError})` : ""} — ` +
        `the window is what was actually read`
    );
  }
  if (!calls.length && scanned) {
    out.notes.push("nobody called this contract in the window — an empty tally is not a broken probe");
  }
  out.notes.push("top-level transactions only: calls routed through a router, paymaster or multicall are invisible here");
  return out;
}

/** Print the section that goes under a selector report. */
export function printCallActivity(
  activity: CallActivity,
  log: (line: string) => void,
  nameOf?: (selector: string) => string | null
): void {
  const window =
    activity.newestBlock != null && activity.oldestBlock != null
      ? `blocks ${activity.oldestBlock}–${activity.newestBlock}`
      : "no blocks read";
  log(
    `\n  What the chain called in this window (${window}): ` +
      `${activity.scanned}/${activity.requested} block(s), ${activity.txsScanned} tx(s), ` +
      `${(activity.bytes / 1e6).toFixed(1)} MB, ${activity.elapsedMs} ms`
  );
  if (!activity.calls.length) {
    // The printer says this itself rather than trusting a producer to have said
    // it: an empty table read as "no data" is how a quiet contract looks broken.
    log(
      activity.scanned
        ? "    · nobody called this contract in the window — an empty tally is not a broken probe"
        : "    · no blocks were read, so nothing can be said about who calls it"
    );
    // The producer records the same sentence in `notes`; printing both would
    // repeat the one line that explains the empty table.
    for (const n of activity.notes) {
      if (n.startsWith("nobody called this contract")) continue;
      log(`    · ${n}`);
    }
    return;
  }
  log("  # | selector   | function                                   | calls | senders | value | reverted | last block");
  activity.calls.slice(0, 10).forEach((c, i) => {
    const name = (nameOf?.(c.selector) ?? "unknown").slice(0, 42).padEnd(42);
    const reverted = c.reverted == null ? "?" : `${c.reverted}/${c.receiptsRead}`;
    log(
      `  ${String(i + 1).padStart(2)} | ${c.selector} | ${name} | ` +
        `${String(c.txs).padStart(5)} | ${String(c.senders).padStart(7)} | ` +
        `${String(c.valueBearing).padStart(5)} | ${reverted.padStart(8)} | ${c.lastBlock}`
    );
  });
  for (const n of activity.notes) log(`    · ${n}`);
}
