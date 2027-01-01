// `--hot` — find contracts with recent mint activity, then optionally target one
// or several of the numbered results (serially).
//
// Read-only scanner first, targeting second. The scanner builds its own ranking
// from ranged logs: there is no explorer endpoint that ranks contracts by mint
// activity. Rank by DISTINCT MINTERS, not raw event count — a batch minter or an
// airdrop claim can produce hundreds of events from one address.
//
// Honesty rules that shape this file:
//   - long windows (4h/6h/12h) are chunked, and a truncated read is reported as
//     partial/UNKNOWN, never as a complete "no hot contracts" verdict.
//   - a refused log scan is UNKNOWN, never "no hot contracts".
//   - a price that could not be read is `unknown`, never `0` and never `free`.
//   - a hot contract is NOT a safety signal; the full pre-mint screen runs
//     again immediately before any send.
//   - no TTY and no --target means refuse, never block on a picker.
import chalk from "chalk";
import { noTargetLine, windowDriven } from "./gui-driven";
import { keySource } from "./key-source";
import { resolveDeployAges, describeAges } from "./deploy-age";
import { fetchExplorerLogs } from "./explorer-logs";
import { JsonRpcProvider, Wallet, formatEther, id as keccakId, Interface } from "ethers";
import { CHAINS, explorerTx, resolveChain, type ChainProfile } from "./chains";
import { resolveRpcsForChain } from "./rpc-resolver";
import { askText, askYesNo } from "./prompt";
import { createRbfMonitor, type RbfOptions } from "./rbf";
import { parseRpcEndpoints, waitForReceipt } from "./rpc-blast";
import { screenMintContract, detectPrice, buildGenericMintTx, isPlanBroadcastable } from "./mint-generic";
import { fetchPublicDrop, buildLocalMintPlanOnAnyRpc, SEADROP_ADDRESS } from "./seadrop-public";
import { probeHotLimit, UNKNOWN_HOT_LIMIT, type HotLimit } from "./hot-limits";
import { readHotRowBatch } from "./hot-multicall";
import { DEFAULT_READ_TIMEOUT_MS } from "./rpc-timeout";
import { localPublicSnipe } from "./local-mint";
import { fetchAbi, deriveMintCandidates } from "./abi-mint";
import { planLogPages, planLogSlices, fallbackUrlsFor, fetchLogsWithRetry } from "./log-caps";
import {
  loadEnvKeys, promptWalletPassphrase, refuseLockedWallet, selectFromLoaded, walletFileLocked, walletFilePath,
  type LoadedWallet,
} from "./wizard";
import { walletStopCode } from "./wallet-gate";
import { noStatedChain, statedChain } from "./chain-choice";
import { swallow } from "./swallow";
import { rpcProvider } from "./rpc-provider";
import { WINDOW_LIST, WINDOW_SECONDS } from "./windows";
import { scanProgress } from "./scan-progress";

const ZERO_TOPIC = "0x" + "0".repeat(64);
const ERC721_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

// The ERC-1155 topic0 values are computed from the canonical signatures rather
// than typed from memory: a typo in a literal would silently scan nothing.
// `fromTopic` is the indexed topic that must be the zero address for a mint:
// ERC-721 Transfer(from,to,tokenId) has from at topic1; ERC-1155
// TransferSingle/Batch(operator,from,to,…) has from at topic2. `minterTopic` is
// the recipient (to) — the account that actually received the NFT.
const LOG_SHAPES = [
  { sig: ERC721_TRANSFER, label: "erc721", fromTopic: 1, minterTopic: 2, idTopic: 3 },
  {
    sig: keccakId("TransferSingle(address,address,address,uint256,uint256)"),
    label: "erc1155-single",
    fromTopic: 2,
    minterTopic: 3,
    idTopic: null, // id/value are non-indexed data; do not guess a topic
  },
  {
    sig: keccakId("TransferBatch(address,address,address,uint256[],uint256[])"),
    label: "erc1155-batch",
    fromTopic: 2,
    minterTopic: 3,
    idTopic: null,
  },
] as const;

/** eth_getLogs topic filter for a mint: from = zero, at the shape's position. */
function mintTopics(shape: (typeof LOG_SHAPES)[number]): (string | null)[] {
  const topics: (string | null)[] = [shape.sig, null, null, null];
  topics[shape.fromTopic] = ZERO_TOPIC;
  return topics;
}


const CHUNK_BLOCKS = 2000;
// A 12h window on a sub-second-finality chain needs tens of chunks. Cap the
// work, but high enough that every supported chain can cover 12h; an overrun is
// reported as UNKNOWN rather than silently truncating the window.
const MAX_CHUNKS = 150;
// Use the same configurable budget as every other RPC read. This used to be a
// hardcoded 8000 that ignored RPC_TIMEOUT_MS entirely — a node that answered
// in 9s was dropped, leaving every enriched row `unknown`. Wide eth_getLogs
// pages get at least 30s: they are the heaviest read in the whole tool.
const LOG_SCAN_TIMEOUT_MS = Math.max(DEFAULT_READ_TIMEOUT_MS, 30_000);
// Small enough that a dead getter cannot stall a 100-row scan, but no longer
// 2.5s: a busy node needs a few seconds to answer even a view call. Honours a
// user-supplied RPC_TIMEOUT_MS when it is lower than this ceiling.
const HOT_PROBE_TIMEOUT_MS = Math.min(DEFAULT_READ_TIMEOUT_MS, 6000);
const HOT_DROP_TIMEOUT_MS = Math.min(DEFAULT_READ_TIMEOUT_MS, 10_000);
const ETHERSCAN_BASE = "https://api.etherscan.io/v2/api";

export interface HotArgs {
  windows: string[];
  chains: string[];
  /** Raw --target spec: N, N,M, N-M or all. Ranks resolve after the scan. */
  target: string | null;
  top: number;
  newHours: number | null;
  yes: boolean;
  /** Which loaded wallets may send; multiple ones are used round-robin. */
  wallets: string | null;
  /** Opt-in replace-by-fee during the receipt wait. */
  rbf: boolean | null;
  rpc: string[];
}

/** A loaded wallet plus its index in the full wallet file (for RBF logs). */
interface HotWallet {
  key: string;
  address: string;
  index: number;
}

/** Parse --hot flags. Throws on a malformed numeric value, never coerce to 0. */
export function parseHotArgs(argv: string[]): HotArgs {
  const out: HotArgs = {
    windows: ["15m"],
    chains: [],
    target: null,
    top: 10,
    newHours: null,
    yes: false,
    wallets: null,
    rbf: null,
    rpc: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (flag: string): string => {
      const raw = argv[++i];
      if (raw === undefined || raw === "" || raw.startsWith("-")) {
        throw new Error(`${flag} requires a value.`);
      }
      return raw;
    };
    if (a === "--window") out.windows = value(a).split(",").map((s) => s.trim().toLowerCase());
    else if (a === "--chain" || a === "--chains") {
      // Accept every natural multi-chain form: `--chain bnb,ethereum`,
      // `--chain bnb ethereum`, and repeated `--chain bnb --chain ethereum`.
      // Values run until the next flag; this parser has no positional args.
      if (i + 1 >= argv.length || argv[i + 1].startsWith("-")) throw new Error(`${a} requires a value.`);
      const picked: string[] = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        picked.push(...argv[++i].split(","));
      }
      const keys = picked.map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (!keys.length) throw new Error(`${a} requires at least one chain key.`);
      out.chains.push(...keys);
    } else if (a === "--rpc") out.rpc.push(value(a));
    else if (a === "--top") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error(`--top must be 1..100 (got "${argv[i]}").`);
      out.top = n;
    } else if (a === "--target" || a === "--targets") {
      const spec = value(a).trim();
      // A window sends addresses: a rank is a position in one report, and the run
      // that acts builds its own. So the flag takes either spelling — `0x…` for a
      // contract that must be the same one, ranks for a person reading a table —
      // and refuses anything else here rather than at the far end of a scan.
      const parts = spec.split(/[\s,]+/).filter(Boolean);
      const entryOk = (p: string) =>
        /^0x[0-9a-fA-F]{40}$/.test(p) || /^\d+$/.test(p) || /^\d+\s*-\s*\d+$/.test(p);
      const ok = /^(?:all|\*)$/i.test(spec) || (parts.length > 0 && parts.every(entryOk));
      if (!ok) {
        throw new Error(
          `--target must be a rank, a contract address, a list or range of either, or all (got "${spec}").`
        );
      }
      out.target = spec;
    } else if (a === "--new") {
      const h = Number(value(a));
      if (!Number.isFinite(h) || h <= 0) throw new Error(`--new must be a positive number of hours.`);
      out.newHours = h;
    } else if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--wallets" || a === "-w") out.wallets = value(a);
    else if (a === "--rbf") out.rbf = true;
    else throw new Error(`Unknown --hot option: ${a}`);
  }
  for (const w of out.windows) {
    if (!(w in WINDOW_SECONDS)) {
      throw new Error(`Unknown --window "${w}". Use ${WINDOW_LIST}.`);
    }
  }
  return out;
}

/**
 * Resolve a --target spec into the 1-based ranks printed by the scanner.
 * Accepts `N`, `N,M,...`, `N-M` (combinable) and `all`/`*`. Duplicates collapse
 * and ranks come back ascending, so sends follow the order of the printed
 * table. Bounds are checked here because the row count is known only after
 * the scan, not while parsing flags.
 */
/**
 * What an answer typed at a prompt is called when it does not parse.
 *
 * A prompt is not a flag. `parseTargetRanks` builds `invalid <label> "<spec>": …`, and
 * the label defaults to `--target` — so a person who typed `9` at the picker and never
 * typed `--target` in their life was told `invalid --target "9"`. Every interactive
 * caller passes this instead, so the noun cannot drift per surface, and the flag names
 * stay with the flags that are actually on the command line.
 */
export const PROMPT_PICK_LABEL = "pick";

export function parseTargetRanks(spec: string, count: number, label = "--target"): number[] {
  const raw = String(spec ?? "").trim().toLowerCase();
  const bad = (msg: string): never => {
    throw new Error(`invalid ${label} "${spec}": ${msg}`);
  };
  if (raw === "all" || raw === "*") {
    return Array.from({ length: count }, (_, i) => i + 1);
  }
  if (!raw) bad("empty spec");
  const ranks = new Set<number>();
  for (const part of raw.split(/[\s,]+/)) {
    const p = part.trim();
    if (!p) bad("empty entry");
    if (/^\d+$/.test(p)) {
      const n = Number(p);
      if (!Number.isSafeInteger(n) || n < 1) bad(`rank "${p}" must be ≥ 1`);
      if (n > count) bad(`rank ${n} is outside 1..${count}`);
      ranks.add(n);
    } else if (/^\d+\s*-\s*\d+$/.test(p)) {
      const [a, b] = p.split("-").map((s) => Number(s.trim()));
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < a) {
        bad(`invalid range "${p}"`);
      }
      if (b > count) bad(`range ${a}-${b} is outside 1..${count}`);
      for (let n = a; n <= b; n++) ranks.add(n);
    } else {
      bad(`unrecognised entry "${p}" — use N, N-M, a comma/space list in order, or all`);
    }
  }
  // Preserve the exact order the operator typed (Set keeps first-seen order).
  return [...ranks];
}

/**
 * What `--target` names, when the caller is a window rather than a person.
 *
 * A rank is a position in one report, and reports are rebuilt: three scans of the
 * same chain 25s apart had rank 1 and rank 2 swap contracts. So a window cannot
 * safely say "rank 1" — by the time the run acts, rank 1 may be a different
 * contract. It can say `0x…`, which means the same thing in every scan.
 *
 * A token that looks like an address is resolved to its position in the ranking
 * this run just built, and an address that is not there is refused by name rather
 * than skipped: silently dropping it would leave a run that looks like it worked.
 * Ranks, ranges and `all` keep their meaning, so a terminal needs no change.
 */
/**
 * The addresses a `--target` spec names outright, or null when it names ranks too.
 *
 * `--target 0x…` is an operator telling this run which contract to act on — they
 * already picked it out of a table. Re-running the scan to prove the address is
 * still in the ranking spends their time to answer a question they did not ask,
 * and on a long window it spends a lot of it: a 15m xlayer window is 20-100s of
 * RPC before the first useful word, and a pick that was valid when it was made is
 * *refused* once the contract has moved out of the window.
 *
 * So a spec of nothing but addresses goes straight to the contract. Ranks
 * (`1,3`, `1-3`, `all`) still scan, because they only mean something relative to
 * a table, and a spec that mixes the two keeps the old behaviour rather than
 * acting on half of itself.
 */
export function directTargetAddresses(spec: string | null | undefined): string[] | null {
  const raw = String(spec ?? "").trim();
  if (!raw) return null;
  const parts = raw.split(/[\s,]+/).filter(Boolean);
  if (!parts.length) return null;
  const addrs: string[] = [];
  for (const part of parts) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(part)) return null;
    const lower = part.toLowerCase();
    if (!addrs.includes(lower)) addrs.push(lower);
  }
  return addrs.length ? addrs : null;
}

/** A candidate for a named contract: no scan ran, so there are no counts to carry. */
function namedCandidate(address: string): HotCandidate {
  return {
    address,
    mintEvents: 0,
    minters: new Set<string>(),
    tokenIds: new Set<string>(),
    firstBlock: 0,
    shapes: new Set<string>(),
  };
}

export function resolveTargetPicks(spec: string, addresses: string[], label = "--target"): number[] {
  const raw = String(spec ?? "").trim();
  if (!raw) throw new Error(`invalid ${label} "": empty spec`);
  const lower = addresses.map((a) => a.toLowerCase());
  const parts = raw.split(/[\s,]+/).filter(Boolean).map((part) => {
    const p = part.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(p)) return p;
    const at = lower.indexOf(p.toLowerCase());
    if (at === -1) {
      throw new Error(
        `invalid ${label} "${spec}": ${p} is not in this ranking — it may have left the window or never been reported. Re-read the report and pick again; nothing was sent.`
      );
    }
    return String(at + 1);
  });
  return parseTargetRanks(parts.join(","), addresses.length, label);
}

// The window/host distinction lives in one module: `mints` and `snipe` report rows
// too, and each of them had its own copy of "no TTY, refuse".
export { noTargetLine, windowDriven } from "./gui-driven";

/**
 * Resolve --chain keys to unique profiles. `all` expands to every chain;
 * aliases (e.g. bsc→bnb) and repeated keys collapse to one scan each.
 */
export function resolveHotChains(keys: string[]): {
  chains: ChainProfile[];
  unknown: string | null;
} {
  const chains: ChainProfile[] = [];
  const seen = new Set<number>();
  for (const key of keys) {
    if (key === "all") {
      for (const c of CHAINS) {
        if (!seen.has(c.chainId)) {
          seen.add(c.chainId);
          chains.push(c);
        }
      }
      continue;
    }
    const c = resolveChain(key);
    if (!c) return { chains, unknown: key };
    if (!seen.has(c.chainId)) {
      seen.add(c.chainId);
      chains.push(c);
    }
  }
  return { chains, unknown: null };
}

// ── JSON-RPC transport (bounded) ────────────────────────────────────────────

let rpcCounter = 0;

async function rpcCall<T = any>(
  url: string,
  method: string,
  params: any[] = [],
  timeoutMs = DEFAULT_READ_TIMEOUT_MS
): Promise<T> {
  // The scanner uses HTTP POST JSON-RPC. A pasted `wss://` URL is a valid
  // endpoint for ethers, but fetch() cannot POST to it, so it used to be
  // silently skipped — leaving every row unknown. Normalise the scheme for
  // the transport; the provider still gets the original URL.
  const httpUrl = /^wss:\/\//i.test(url)
    ? `https://${url.slice(5)}`
    : /^ws:\/\//i.test(url)
      ? `http://${url.slice(4)}`
      : url;
  const res = await fetch(httpUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcCounter, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${method} HTTP ${res.status}`);
  const body: any = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message ?? "RPC error"}`);
  return body.result as T;
}

const hexNum = (hex: string | undefined): number | null => {
  if (typeof hex !== "string" || !/^0x[0-9a-f]+$/i.test(hex)) return null;
  const n = Number(BigInt(hex));
  return Number.isSafeInteger(n) ? n : null;
};

/**
 * Turn a time window into a block range using the chain's OWN recent block rate.
 * No per-chain block-time constant: a hardcoded 12s is wrong on every L2 here.
 */
export async function deriveBlockRange(
  urls: string[],
  windowSec: number
): Promise<{ from: number; to: number; rate: number; timestampsKnown: boolean }> {
  let to: number | null = null;
  let lastErr: string = "no RPC answered";
  for (const url of urls) {
    try {
      to = hexNum(await rpcCall<string>(url, "eth_blockNumber")) ?? null;
      if (to !== null) break;
    } catch (e: any) {
      lastErr = e?.message ?? String(e);
    }
  }
  if (to === null) throw new Error(`could not read the latest block: ${lastErr}`);

  const sample = Math.min(100, to);
  let fromSample = to - sample;
  let tTo = 0;
  let tFrom = 0;
  for (const url of urls) {
    try {
      const head = await rpcCall<any>(url, "eth_getBlockByNumber", [`0x${to!.toString(16)}`, false]);
      const older = await rpcCall<any>(url, "eth_getBlockByNumber", [`0x${fromSample.toString(16)}`, false]);
      tTo = hexNum(head?.timestamp) ?? 0;
      tFrom = hexNum(older?.timestamp) ?? 0;
      if (tTo && tFrom) break;
    } catch (e) {
      swallow(e, "hot-cli.ts:deriveBlockRange");
      continue;
    }
  }
  const elapsed = tTo - tFrom;
  const rate = elapsed > 0 ? sample / elapsed : 0;
  let from = rate > 0 ? Math.max(0, to - Math.ceil(windowSec * rate)) : to;
  const target = tTo - windowSec;
  // Correct the estimate against the real timestamp at the derived block.
  for (let i = 0; i < 4 && from < to; i++) {
    let tf = 0;
    for (const url of urls) {
      try {
        const blk = await rpcCall<any>(url, "eth_getBlockByNumber", [`0x${from.toString(16)}`, false]);
        tf = hexNum(blk?.timestamp) ?? 0;
        if (tf) break;
      } catch (e) {
        swallow(e, "hot-cli.ts:deriveBlockRange");
        continue;
      }
    }
    if (!tf) break;
    if (tf <= target) break;
    const jump = Math.max(1, Math.ceil((tf - target) * (rate || sample / Math.max(1, elapsed || 1))));
    const next = Math.max(0, from - jump);
    if (next === from) break;
    from = next;
  }
  // Without two readable timestamps the "window -> block range" estimate is a
  // guess of one block. That is NOT a complete scan of the window.
  return { from, to, rate, timestampsKnown: tTo > 0 && tFrom > 0 && tTo > tFrom };
}

export interface RawMintLog {
  address: string;
  topics: string[];
  blockNumber: number;
  shape: string;
}

/** Group mint logs by contract. Distinct minters is the ranking signal. */
export function rankLogs(logs: RawMintLog[]): HotCandidate[] {
  const byAddress = new Map<string, HotCandidate>();
  for (const log of logs) {
    const address = log.address.toLowerCase();
    let c = byAddress.get(address);
    if (!c) {
      c = {
        address,
        mintEvents: 0,
        minters: new Set<string>(),
        tokenIds: new Set<string>(),
        firstBlock: log.blockNumber,
        shapes: new Set<string>(),
      };
      byAddress.set(address, c);
    }
    c.mintEvents++;
    c.firstBlock = Math.min(c.firstBlock, log.blockNumber);
    c.shapes.add(log.shape);
    const shape = LOG_SHAPES.find((s) => s.sig === log.topics[0] || s.label === log.shape);
    if (shape) {
      const minter = log.topics[shape.minterTopic];
      if (minter) c.minters.add(minter.toLowerCase());
      if (shape.idTopic !== null && log.topics[shape.idTopic]) {
        c.tokenIds.add(log.topics[shape.idTopic]);
      }
    }
  }
  return [...byAddress.values()].sort(
    (a, b) => b.minters.size - a.minters.size || b.mintEvents - a.mintEvents || a.firstBlock - b.firstBlock
  );
}

export interface HotCandidate {
  address: string;
  mintEvents: number;
  minters: Set<string>;
  tokenIds: Set<string>;
  firstBlock: number;
  shapes: Set<string>;
}

export interface ScanResult {
  ok: boolean;
  candidates: HotCandidate[];
  detail: string;
  chunks: number;
  /** True when part of the window could not be read (throttling, page cap). */
  truncated?: boolean;
}

/** Scan one chain's RPCs. A scan that cannot reach logs is UNKNOWN, not empty. */
export async function scanChainRpc(
  urls: string[],
  windowSec: number,
  chainKey: string,
  /** Called once per page: the scan prints nothing until it ends otherwise. */
  onProgress?: (done: number, total: number) => void
): Promise<ScanResult> {
  const { from, to, rate, timestampsKnown } = await deriveBlockRange(urls, windowSec);
  if (!timestampsKnown) {
    return {
      ok: false,
      candidates: [],
      detail: "UNKNOWN — no RPC returned usable block timestamps for this window",
      chunks: 0,
    };
  }
  const callLogs = (url: string, a: number, b: number, topics: (string | null)[]) =>
    rpcCall<any[]>(url, "eth_getLogs", [
      { fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}`, topics },
    ], LOG_SCAN_TIMEOUT_MS);
  const plan = await planLogPages({
    urls, toBlock: to,
    topics: mintTopics(LOG_SHAPES[0]),
    witnessTopics: [ERC721_TRANSFER],
    call: callLogs,
    blockNumber: (url) => rpcCall<string>(url, "eth_blockNumber", [], DEFAULT_READ_TIMEOUT_MS)
      .then((h) => hexNum(h) ?? 0),
  });
  if (!plan.chunkBlocks) {
    return { ok: false, candidates: [], detail: plan.detail, chunks: 0 };
  }
  const checkLogs = (logs: any[], url: string) =>
    !(logs.length === 0 && plan.demotedUrls.includes(url));
  const slices = planLogSlices(plan, from, to, MAX_CHUNKS);
  if (!slices) {
    const bestCap = Math.max(...plan.caps.map((c) => c.maxBlocks));
    return {
      ok: false,
      candidates: [],
      detail:
        `window needs more than ${MAX_CHUNKS} pages even using the fastest cap (${bestCap} blocks) at ${rate.toFixed(2)} blocks/s ` +
        `on ${chainKey} — refused rather than truncated; use a shorter window or an RPC with a higher ` +
        `eth_getLogs range (${plan.detail})`,
      chunks: 0,
    };
  }
  const urlsForSlice = (s: { from: number; to: number; url: string }) => {
    const span = s.to - s.from + 1;
    return [s.url, ...fallbackUrlsFor(plan, span).filter((u) => u !== s.url)];
  };
  const raw: RawMintLog[] = [];
  const errors: string[] = [];
  const shape0 = LOG_SHAPES.find((s) => s.sig === ERC721_TRANSFER)!;
  // Two passes over the same pages (ERC-721's `from` position, then the ERC-1155
  // shapes), so the count is honest about the work rather than pretending the second
  // pass is free.
  let paged = 0;
  const pagesTotal = slices.length * LOG_SHAPES.length;
  for (const slice of slices) {
    onProgress?.(++paged, pagesTotal);
    const topics = mintTopics(shape0);
    const { logs: got, error: lastErr } = await fetchLogsWithRetry(
      urlsForSlice(slice), slice.from, slice.to, topics, callLogs, 400, checkLogs
    );
    if (!got) {
      errors.push(`blocks ${slice.from}-${slice.to}: ${lastErr || "no RPC answered"}`);
      continue;
    }
    for (const l of got) {
      const bn = hexNum(l.blockNumber);
      raw.push({
        address: l.address ?? "",
        topics: Array.isArray(l.topics) ? l.topics : [],
        blockNumber: bn ?? 0,
        shape: shape0.label,
      });
    }
  }
  // ERC-1155 uses a different indexed position for `from`; scan those too.
  for (const shape of LOG_SHAPES.slice(1)) {
    const topics = mintTopics(shape);
    for (const slice of slices) {
      onProgress?.(++paged, pagesTotal);
      const { logs: all } = await fetchLogsWithRetry(
        urlsForSlice(slice), slice.from, slice.to, topics, callLogs, 400, checkLogs
      );
      if (!all) continue;
      for (const l of all) {
        const bn = hexNum(l.blockNumber);
        raw.push({
          address: l.address ?? "",
          topics: Array.isArray(l.topics) ? l.topics : [],
          blockNumber: bn ?? 0,
          shape: shape.label,
        });
      }
    }
  }
  const chunks = slices.length;
  if (errors.length && !raw.length) {
    return { ok: false, candidates: [], detail: `log scan refused: ${errors[0]}`, chunks };
  }
  return {
    ok: true,
    candidates: rankLogs(raw),
    detail: errors.length
      ? `${errors.length} of ${chunks} log pages refused (first: ${errors[0]})`
      : "ok",
    chunks,
  };
}

// ── Etherscan V2 fallback (Ethereum only on the free tier) ───────────────────

function etherscanKey(): string | null {
  const key = process.env.ETHERSCAN_API_KEY;
  return key && key.trim() ? key.trim() : null;
}

async function etherscan(params: Record<string, string>): Promise<any> {
  const key = etherscanKey();
  if (!key) {
    const s = keySource("ETHERSCAN_API_KEY");
    throw new Error(
      `ETHERSCAN_API_KEY is not usable — environment: ${s.fromEnv ? "set" : "not set"}, ` +
        `${s.envPath}: ${s.fromFile ? "set" : "absent"}` +
        (s.shadowedByEmpty ? " (an empty export in the environment wins over .env)" : "")
    );
  }
  const q = new URLSearchParams({ ...params, apikey: key });
  let last: any;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 400 * attempt));
    const res = await fetch(`${ETHERSCAN_BASE}?${q.toString()}`, {
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      last = `HTTP ${res.status}`;
      continue;
    }
    last = await res.json();
    if (last?.status === "1") return last.result;
    // Transient throttling and empty error results are both common here; a
    // bounded retry is the only way to tell a bad minute from a real refusal.
    continue;
  }
  // An error result can be an object or an empty string; String() keeps the
  // reason in the message instead of throwing an Error with no text.
  throw new Error(
    `Etherscan refused ${params.module}/${params.action}: ${String(last?.result ?? last?.message ?? last ?? "unknown")}`
  );
}

export async function scanEtherscan(chainId: number, windowSec: number): Promise<ScanResult> {
  const now = Math.floor(Date.now() / 1000);
  const toStr = await etherscan({
    chainid: String(chainId),
    module: "block",
    action: "getblocknobytime",
    timestamp: String(now),
    closest: "before",
  });
  const fromStr = await etherscan({
    chainid: String(chainId),
    module: "block",
    action: "getblocknobytime",
    timestamp: String(now - windowSec),
    closest: "before",
  });
  const to = Number(toStr);
  const from = Number(fromStr);
  if (!Number.isFinite(to) || !Number.isFinite(from)) throw new Error("bad block range from Etherscan");
  const raw: RawMintLog[] = [];
  let pages = 0;
  const truncations: string[] = [];
  for (const shape of LOG_SHAPES) {
    const indexedFrom = shape.label === "erc721" ? "topic1" : "topic2";
    // Etherscan caps getLogs at 1000 rows per page. The old code asked once and
    // treated a full page as "truncated" — a partial answer with no way to get
    // the remainder, and a throttled minute read as an empty chain. Paging with
    // backoff either completes or reports WHY it did not.
    const page = await fetchExplorerLogs({
      url: ETHERSCAN_BASE,
      params: {
        chainid: String(chainId),
        module: "logs",
        action: "getLogs",
        fromBlock: String(from),
        toBlock: String(to),
        topic0: shape.sig,
        [indexedFrom]: ZERO_TOPIC,
        apikey: etherscanKey() ?? "",
      },
      pageSize: 1000,
      maxPages: 10,
      deadlineMs: 45_000,
    });
    pages += page.pages;
    if (page.truncated) truncations.push(`${shape.label}: ${page.reason}`);
    for (const l of page.logs) {
      raw.push({
        address: l.address ?? "",
        topics: Array.isArray(l.topics) ? l.topics : [],
        blockNumber: Number(l.blockNumber) || 0,
        shape: shape.label,
      });
    }
  }
  return {
    ok: true,
    candidates: rankLogs(raw),
    detail: truncations.length
      ? `etherscan partial — ${truncations.join("; ")}`
      : "etherscan",
    chunks: Math.max(pages, 1),
    truncated: truncations.length > 0,
  };
}

// ── Deploy-time filter (--new) ───────────────────────────────────────────────

/**
 * Deployment timestamps from Etherscan's contract-creation index. The index
 * gives the creator + tx hash, not a time, so the time is read from the block
 * that mined the creation tx. An unanswered lookup is UNKNOWN, not "old".
 */
export async function creationTimes(addresses: string[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
  if (!unique.length) return out;
  const created: any[] = await etherscan({
    chainid: "1",
    module: "contract",
    action: "getcontractcreation",
    contractaddresses: unique.join(","),
  });
  for (const entry of Array.isArray(created) ? created : [created]) {
    const addr = String(entry?.contractAddress ?? "").toLowerCase();
    if (!addr) continue;
    try {
      const tx: any = await etherscan({
        chainid: "1",
        module: "proxy",
        action: "eth_getTransactionByHash",
        txhash: entry.txHash,
      });
      const blockTag = tx?.blockNumber;
      if (!blockTag) {
        out.set(addr, null);
        continue;
      }
      const blk: any = await etherscan({
        chainid: "1",
        module: "proxy",
        action: "eth_getBlockByNumber",
        tag: blockTag,
        boolean: "false",
      });
      const ts = hexNum(blk?.timestamp);
      out.set(addr, ts ?? null);
    } catch (e) {
      swallow(e, "hot-cli.ts:creationTimes");
      out.set(addr, null);
    }
  }
  return out;
}

// ── Enrichment and display ──────────────────────────────────────────────────

export interface Enriched {
  address: string;
  name: string;
  type: string;
  minters: number;
  mints: number;
  cost: string;
  /** Per-wallet limit for the wallet loaded at scan time, shown in the table. */
  limit: HotLimit;
  /** SeaDrop's authoritative cap, reused for the target-time re-check. */
  seadropCap: number | null;
  flags: string[];
  /**
   * Definite non-NFT (an ERC-20 mint). A *label*, not a filter: the row is
   * reported and it can be targeted like any other, because the ranking is the
   * scan's answer and the operator asked for all of it. Whether anything can be
   * minted there is decided later, by the pre-mint contract screen — an answer
   * from the chain, not a judgement made while printing a table.
   */
  tokenLike: boolean;
  candidate: HotCandidate;
}

/** Walk the RPC list until one actually serves this chain — never pin [0]. */
export async function pickReadableRpc(urls: string[], chainId: number): Promise<string | null> {
  for (const url of urls) {
    try {
      if (hexNum(await rpcCall<string>(url, "eth_chainId")) === chainId) return url;
    } catch (e) {
      swallow(e, "hot-cli.ts:pickReadableRpc");
      continue;
    }
  }
  return null;
}

/**
 * Most ERC-20s do NOT implement ERC-165, so screenMintContract's interface
 * probe reports them as "unknown". Decimals + balanceOf is the generic read
 * that separates a token mint from an NFT mint in raw Transfer logs.
 */
async function looksErc20(provider: JsonRpcProvider, address: string): Promise<boolean> {
  const iface = new Interface([
    "function decimals() view returns (uint8)",
    "function balanceOf(address) view returns (uint256)",
  ]);
  try {
    const d = await provider.call({ to: address, data: iface.encodeFunctionData("decimals") });
    iface.decodeFunctionResult("decimals", d);
    const b = await provider.call({
      to: address,
      data: iface.encodeFunctionData("balanceOf", [address]),
    });
    iface.decodeFunctionResult("balanceOf", b);
    return true;
  } catch (e) {
    swallow(e, "hot-cli.ts:balanceOf");
    return false;
  }
}

async function encodeName(provider: JsonRpcProvider, address: string): Promise<string | null> {
  try {
    const iface = new Interface(["function name() view returns (string)"]);
    const raw = await provider.call({ to: address, data: iface.encodeFunctionData("name") });
    const v = iface.decodeFunctionResult("name", raw)[0];
    return typeof v === "string" && v.trim() ? v.trim().slice(0, 40) : null;
  } catch (e) {
    swallow(e, "hot-cli.ts:name");
    return null;
  }
}

export function formatCost(wei: bigint | null, symbol: string, authoritative: boolean, reader?: string): string {
  if (wei === null) return "unknown";
  if (!authoritative && reader) {
    return `${formatEther(wei)} ${symbol} (guess: ${reader})`;
  }
  if (wei === 0n) return "free";
  return `${formatEther(wei)} ${symbol}`;
}

export async function enrich(
  candidate: HotCandidate,
  chain: ChainProfile,
  rpcUrls: string[],
  from: string | null = null
): Promise<Enriched> {
  // One batched read for all view getters this row needs, fanned out to every
  // endpoint. If Multicall3 is unavailable the caller below falls back to the
  // original per-getter path on the pinned provider.
  const batch = await readHotRowBatch(candidate.address, from, rpcUrls, {
    timeoutMs: HOT_DROP_TIMEOUT_MS,
  });
  const rpc = await pickReadableRpc(rpcUrls, chain.chainId);
  if (!rpc) {
    return {
      address: candidate.address,
      name: "unknown",
      type: "unknown",
      minters: candidate.minters.size,
      mints: candidate.mintEvents,
      cost: "unknown",
      limit: UNKNOWN_HOT_LIMIT,
      seadropCap: null,
      flags: ["enrich-unknown:no RPC served this chain"],
      tokenLike: false,
      candidate,
    };
  }
  const provider = rpcProvider(rpc, chain.chainId, { staticNetwork: true });
  let name = batch.ok && batch.name ? batch.name : "unknown";
  let type = "unknown";
  let cost = "unknown";
  let seadropCap: number | null = batch.ok ? batch.seadropCap : null;
  let limit: HotLimit = batch.ok ? batch.limit : UNKNOWN_HOT_LIMIT;
  let flags: string[] = [];
  let tokenLike = false;
  try {
    if (!batch.ok) name = (await encodeName(provider, candidate.address)) ?? "unknown";
    const screen = await screenMintContract(candidate.address, provider, { timeoutMs: 8000 });
    type = screen.erc721 ? (screen.erc1155 ? "721/1155" : "erc721")
      : screen.erc1155 ? "erc1155"
      : screen.erc20 ? "erc20-like"
      : screen.erc165Supported ? "unknown-nft"
      : "unknown";
    flags = screen.findings.filter((f) => f.level !== "info").map((f) => `${f.level}:${f.code}`).slice(0, 3);
    if (screen.verdict !== "pass" && screen.verdict !== "warn") flags.unshift(`screen:${screen.verdict}`);
    if (batch.ok) {
      flags.push(`rpc:${batch.coverage}`);
      if (batch.disagreement) flags.push("rpc-disagreement");
    }
    // An ERC-20 mint is a token mint, not an NFT drop — the "shared address"
    // failure mode, where a stablecoin's Transfer-from-zero events look exactly
    // like an NFT mint in raw logs. It is named (type + flag) and left in the
    // table: every row the scan found is reported and targetable. If a target is
    // not mintable, that is the pre-mint screen's call, with findings, later.
    const isToken = !screen.erc721 && !screen.erc1155 && (screen.erc20 || (await looksErc20(provider, candidate.address)));
    tokenLike = isToken;
    if (isToken) {
      // The type column is how a row says what it is, so it says this: a contract
      // that merely supports ERC-165 and answers decimals() is a token, and
      // "unknown-nft" next to info:erc20-mint was the table contradicting itself
      // (seen live on Ink Sepolia: "Equinur USD Vault").
      type = "erc20-like";
      flags.push("info:erc20-mint");
    }

    // SeaDrop is the ONLY authoritative cost source. A name-matched getter is
    // a guess and is labelled as such; a missed probe is unknown, never free.
    let price: bigint | null = batch.ok ? batch.dropPrice : null;
    let authoritative = batch.ok && price != null;
    let reader: string | undefined;
    if (!batch.ok) {
      try {
        const drop = await fetchPublicDrop(rpc, candidate.address, HOT_DROP_TIMEOUT_MS);
        if (drop) {
          price = drop.mintPrice;
          seadropCap = drop.maxTotalMintableByWallet;
          authoritative = true;
        }
      } catch (e) {
        swallow(e, "hot-cli.ts:enrich");
        // no SeaDrop public drop — fall through to the labelled getter
      }
    }
    if (price === null) {
      const guessed = await detectPrice(candidate.address, provider, 1n);
      if (guessed) {
        price = guessed.price;
        reader = guessed.reader;
      }
    }
    cost = formatCost(price, chain.nativeSymbol, authoritative, reader);
    // The batched read already produced this row's allowance. Only probe the
    // getters individually when Multicall3 was unavailable. A failed getter is
    // `unknown`, never a licence to treat the drop as open.
    if (!batch.ok) {
      limit = await probeHotLimit(candidate.address, provider, from, {
        seadropCap,
        timeoutMs: HOT_PROBE_TIMEOUT_MS,
      });
    }
  } catch (e: any) {
    flags.push(`enrich-unknown:${e?.message ?? "error"}`);
  } finally {
    provider.destroy();
  }
  return {
    address: candidate.address,
    name,
    type,
    minters: candidate.minters.size,
    mints: candidate.mintEvents,
    cost,
    limit,
    seadropCap,
    flags,
    tokenLike,
    candidate,
  };
}

function printTable(
  chainKey: string,
  window: string,
  rows: Enriched[],
  probeFrom: string | null
): void {
  console.log(chalk.bold.white(`\n${chainKey} — ${window} — top ${rows.length} by distinct minters`));
  console.log(chalk.gray("  #  contract                                        name                  type       mints  minters  cost                 limit"));
  console.log(
    chalk.gray(
      probeFrom
        ? `     limit = remaining/cap for ${probeFrom.slice(0, 8)}… · EXHAUSTED = 0 left · unknown = no getter`
        : "     limit = cap only (no wallet loaded, so minted count cannot be read)"
    )
  );
  rows.forEach((r, i) => {
    const cell = r.limit.exhausted
      ? chalk.red(r.limit.text)
      : r.limit.limit == null || r.limit.minted == null
        ? chalk.gray(r.limit.text)
        : r.limit.text;
    console.log(
      `  ${String(i + 1).padStart(2)} ${r.address.padEnd(44)} ${r.name.padEnd(20)} ` +
        `${r.type.padEnd(10)} ${String(r.mints).padStart(5)} ${String(r.minters).padStart(8)}  ` +
        `${r.cost.padEnd(18)} ${cell}`
    );
    if (r.flags.length) console.log(chalk.yellow(`     flags: ${r.flags.join(", ")}`));
  });
}

/**
 * The one-line note that says some rows are token mints — printed above a table,
 * never in place of a row.
 *
 * It exists because the table cannot carry the whole story by itself: `erc20-like`
 * in the type column is accurate but easy to skim past, and the operator is about
 * to read a numbered list they may target by rank.
 */
export function describeTokenMints(rows: Array<{ tokenLike: boolean; type: string }>): string | null {
  const tokens = rows.filter((r) => r.tokenLike);
  if (!tokens.length) return null;
  const kinds = [...new Set(tokens.map((r) => r.type))].join("/");
  const one = tokens.length === 1;
  return one
    ? `1 row here is ${kindArticle(kinds)} mint — a token mint, not an NFT drop. It is ranked and targetable like ` +
        `any other row; the pre-mint screen decides whether a mint can be built there. --tokens-hot ranks tokens as tokens.`
    : `${tokens.length} rows here are ${kinds} mints — token mints, not NFT drops. They are ranked and targetable ` +
        `like any other row; the pre-mint screen decides whether a mint can be built there. --tokens-hot ranks tokens as tokens.`;
}

/** "an erc20-like" / "an unknown" / "a erc721". Small, but the sentence reads it. */
function kindArticle(kind: string): string {
  return /^[aeiou]/i.test(kind) ? `an ${kind}` : `a ${kind}`;
}

// ── Targeting ───────────────────────────────────────────────────────────────

/**
 * "No buildable mint" is too thin a diagnosis for a struct/invite mint. Read
 * the verified ABI and name the blocker: a wallet-specific merkle proof or a
 * struct argument cannot be derived from a scalar quantity, and fabricating
 * one is exactly the failure this tool refuses.
 */
export function describeUnbuildable(abi: any[]): string {
  const candidates = deriveMintCandidates(abi);
  // Prefer the simplest signature when several struct mints exist — an
  // owner-only batchMintTo must not shadow the public mint() for diagnostics.
  const structured = candidates
    .filter((c) =>
      c.inputs.some(
        (i) => i.type.startsWith("tuple") || i.type === "bytes32[]" || i.type === "bytes"
      )
    )
    .sort((a, b) => a.signature.length - b.signature.length);
  if (!structured.length) {
    return `No scalar mint signature matched ${candidates.length} verified ABI candidate(s).`;
  }
  const c = structured[0];
  const args = c.inputs.map((i) => `${i.name || "?"}: ${i.type}`).join(", ");
  return (
    `Verified ABI exposes ${c.signature} (${args}). ` +
    "It takes an invite key / wallet-specific proof or a struct the chain cannot supply, " +
    "so no calldata can be built without fabricating a proof."
  );
}

async function explainUnbuildable(chain: ChainProfile, address: string): Promise<string> {
  const got = await fetchAbi(chain.chainId, address, {
    etherscanKey: process.env.ETHERSCAN_API_KEY,
    timeoutMs: 8000,
  });
  if (!got.abi) return "No verified ABI was reachable, so the blocker could not be named.";
  return describeUnbuildable(got.abi);
}

/**
 * Load the wallets allowed to send. With no --wallets, only the first wallet
 * is used, preserving the old single-sender behaviour. With a spec, the shared
 * wizard selector applies (all/N/1,3,4) and several wallets are used in turn.
 */
export async function loadHotWallets(spec?: string | null): Promise<HotWallet[] | null> {
  // Use the wizard's loader, not a parallel copy of it. promptWalletPassphrase
  // stores the typed passphrase in the wizard's session state; passing only
  // process.env.WALLETS_PASSPHRASE here made every interactive entry fail.
  await promptWalletPassphrase();
  const loaded = loadEnvKeys();
  if (!loaded.length) {
    // A locked file is not an empty one: name the fix that works. Reached by the
    // window (no stdin to answer a prompt on) every time it runs before unlocking.
    if (walletFileLocked()) return refuseLockedWallet();
    console.error(
      chalk.red(
        `\n❌ No usable wallet key from ${walletFilePath()} or the environment. ` +
          `Keys from the environment are still accepted; nothing was sent.\n`
      )
    );
    return null;
  }
  let picked: LoadedWallet[];
  if (spec) {
    try {
      picked = selectFromLoaded(loaded, spec);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.`));
      return null;
    }
    if (!picked.length) {
      console.error(chalk.red(`\n❌ --wallets "${spec}" selected no wallet. Nothing was sent.`));
      return null;
    }
  } else {
    picked = loaded.slice(0, 1);
  }
  // indexOf works on object identity: the selector returns the same objects.
  return picked.map((w) => ({ key: w.privateKey, address: w.address, index: loaded.indexOf(w) }));
}

/** Back-compat wrapper for callers that only need the first wallet. */
export async function loadFirstWalletKey(): Promise<{ key: string; address: string } | null> {
  const wallets = await loadHotWallets(null);
  return wallets ? { key: wallets[0].key, address: wallets[0].address } : null;
}

type TargetOutcome =
  | { status: "sent"; txHash: string }
  | { status: "cancelled"; reason?: string }
  | { status: "failed"; reason: string };

async function targetOne(
  row: Enriched,
  chain: ChainProfile,
  rpcUrls: string[],
  args: HotArgs,
  wallet: HotWallet,
  rbfOpts: RbfOptions
): Promise<TargetOutcome> {
  const rpc = await pickReadableRpc(rpcUrls, chain.chainId);
  if (!rpc) {
    console.error(chalk.red(`\n❌ No RPC served ${chain.name} — cannot screen or send. Nothing was sent.\n`));
    return { status: "failed", reason: `No RPC served ${chain.name}` };
  }
  const provider = rpcProvider(rpc, chain.chainId, { staticNetwork: true });

  // Re-read the allowance for the ACTUAL sending wallet. The table's limit was
  // probed before the wallet file was unlocked, so it is a hint, not the
  // decision. An exhausted allowance is a skip, not a failed send: nothing is
  // built or broadcast for this target and the remaining ranks still run.
  let freshCap = row.seadropCap;
  try {
    const drop = await fetchPublicDrop(rpc, row.address, HOT_DROP_TIMEOUT_MS);
    freshCap = drop?.maxTotalMintableByWallet ?? null;
  } catch (e) {
    swallow(e, "hot-cli.ts:targetOne");
    // No SeaDrop drop — the getter-based limit below still applies.
  }
  const limitCheck = await probeHotLimit(row.address, provider, wallet.address, {
    seadropCap: freshCap,
    timeoutMs: HOT_PROBE_TIMEOUT_MS,
  });
  if (limitCheck.exhausted) {
    provider.destroy();
    console.error(chalk.yellow(`\n⚠ ${row.address} skipped — ${limitCheck.detail}. Nothing was sent.`));
    return { status: "cancelled", reason: limitCheck.detail };
  }

  // The full screen runs AGAIN on the chosen target. Scanner output is not a
  // safety signal; a hot contract is exactly where rugs live.
  const plan = await buildGenericMintTx(row.address, provider, wallet.address, 1n);
  provider.destroy();
  if (!plan) {
    console.error(chalk.red(`\n❌ No buildable mint found on ${row.address}. Nothing was sent.`));
    const reason = await explainUnbuildable(chain, row.address);
    console.error(chalk.yellow(`   ${reason}`));
    console.error("");
    return { status: "failed", reason: `No buildable mint found on ${row.address}` };
  }
  if (!isPlanBroadcastable(plan)) {
    console.error(chalk.red(`\n❌ Pre-mint screen blocked ${row.address}: nothing was sent.`));
    if (plan.screenRefused) {
      for (const f of plan.screen.findings) {
        console.error(chalk.yellow(`   ${f.level}: ${f.code} — ${f.detail}`));
      }
    }
    if (plan.simulationReverted) {
      console.error(chalk.yellow(`   simulation reverted: ${plan.simulationError ?? "unknown"}`));
    } else if (plan.simulationError) {
      console.error(chalk.yellow(`   could not determine a safe mint plan: ${plan.simulationError}`));
    }
    console.error("");
    return { status: "failed", reason: `Pre-mint screen blocked ${row.address}` };
  }

  // A SeaDrop public stage is the one target where the fast local executor is
  // both safe and available: mintPublic's calldata is identical for every
  // wallet and needs no OpenSea signature. buildGenericMintTx already built
  // that exact plan through buildSeaDropGenericTx, so we know the selector and
  // destination here. Pre-sign and blast rather than asking ethers to resolve
  // a nonce and broadcast at T-0 — two sequential RPC round trips, ~600ms on a
  // public endpoint where the pre-signed blast is single-digit ms.
  // Legacy-gas chains stay on the ethers sender: localPublicSnipe signs EIP-1559.
  const seaDropPublic =
    plan.to.toLowerCase() === SEADROP_ADDRESS.toLowerCase() &&
    plan.selector === "mintPublic(address,address,address,uint256)" &&
    plan.gas.maxFeePerGas != null &&
    plan.gas.maxPriorityFeePerGas != null;
  const localAttempt = seaDropPublic
    ? await buildLocalMintPlanOnAnyRpc(rpcUrls, row.address, 1)
    : null;
  if (seaDropPublic && !localAttempt?.plan) {
    const reason = localAttempt?.reason ?? "unknown";
    console.error(
      chalk.red(`\n❌ Could not rebuild the local SeaDrop plan: ${reason}. Nothing was sent.`)
    );
    return { status: "failed", reason: `Could not rebuild the local SeaDrop plan: ${reason}` };
  }

  console.log(chalk.bold.white("\nReady to send"));
  console.log(`  recipient : ${plan.to}`);
  console.log(`  from      : ${wallet.address}`);
  console.log(`  chain     : ${chain.name} (${chain.chainId})`);
  console.log(`  limit     : ${limitCheck.text}`);
  console.log(`  value     : ${formatEther(plan.value)} ${chain.nativeSymbol}`);
  console.log(`  selector  : ${plan.selector}`);
  console.log(`  calldata  : ${plan.data.slice(0, 66)}${plan.data.length > 66 ? "…" : ""}`);
  console.log(`  gasLimit  : ${plan.gas.gasLimit.toString()}`);
  console.log(
    chalk.yellow(
      seaDropPublic
        ? "  Source: SeaDrop public calldata read on-chain, pre-signed and blasted (no OpenSea)."
        : "  Source: locally built calldata from the contract's own ABI/price reads."
    )
  );

  const ok = args.yes || (process.stdin.isTTY && (await askYesNo("Broadcast this transaction?", false)));
  if (!ok) {
    console.log(chalk.gray("\nCancelled — nothing was sent."));
    return { status: "cancelled" };
  }

  if (seaDropPublic && localAttempt?.plan) {
    // The same executor the wizard's public path uses: warm sockets, resolve
    // nonces across every endpoint, pre-sign, then write bytes to all of them.
    // Receipt polling and RBF are handled inside localPublicSnipe.
    const results = await localPublicSnipe({
      nftContract: row.address,
      quantity: 1,
      walletKeys: [wallet.key],
      rpcUrls,
      maxFeePerGas: plan.gas.maxFeePerGas!,
      maxPriorityFee: plan.gas.maxPriorityFeePerGas!,
      gasLimit: Number(plan.gas.gasLimit) || 250_000,
      targetStart: null,
      plan: localAttempt.plan,
      rbf: rbfOpts,
    });
    const r = results[0];
    if (!r) return { status: "failed", reason: "no result from the local mint" };
    if (r.status === "SUCCESS" && r.txHash) return { status: "sent", txHash: r.txHash };
    if (r.status === "PENDING" || r.status === "TIMEOUT") {
      // The transaction IS broadcast — only its receipt is missing. Reporting
      // this as failed invites a retry and a second mint, so keep the hash.
      console.log(
        chalk.yellow(
          `  ⚠ ${r.status} — ${r.txHash ?? "no hash"} was broadcast; check the explorer before any retry.`
        )
      );
      return r.txHash
        ? { status: "sent", txHash: r.txHash }
        : { status: "failed", reason: `mint ${r.status} with no tx hash` };
    }
    return {
      status: "failed",
      reason: `mint ${r.status}${r.txHash ? ` — ${r.txHash}` : ""}`,
    };
  }

  const sendProvider = rpcProvider(rpc, chain.chainId, { staticNetwork: true });
  try {
    const signer = new Wallet(wallet.key, sendProvider);
    const tx = await signer.sendTransaction({
      to: plan.to,
      data: plan.data,
      value: plan.value,
      gasLimit: plan.gas.gasLimit,
      ...(plan.gas.maxFeePerGas !== undefined ? { maxFeePerGas: plan.gas.maxFeePerGas } : {}),
      ...(plan.gas.maxPriorityFeePerGas !== undefined
        ? { maxPriorityFeePerGas: plan.gas.maxPriorityFeePerGas }
        : {}),
      ...(plan.gas.gasPrice !== undefined ? { gasPrice: plan.gas.gasPrice } : {}),
    });
    console.log(chalk.green(`\n✓ sent ${tx.hash}`));
    console.log(`  ${explorerTx(chain.chainId, tx.hash)}`);

    // RBF needs EIP-1559 fee fields to re-sign at a higher tip. Legacy-priced
    // plans are left alone rather than re-signed with a bogus zero cap.
    const canRbf =
      rbfOpts.enabled &&
      plan.gas.maxFeePerGas !== undefined &&
      plan.gas.maxPriorityFeePerGas !== undefined;
    if (rbfOpts.enabled && !canRbf) {
      console.log(chalk.gray("  RBF unavailable: this plan uses legacy gas pricing."));
    }
    const monitor = canRbf
      ? createRbfMonitor(rbfOpts, {
          walletIndex: wallet.index,
          address: wallet.address,
          wallet: new Wallet(wallet.key),
          txHash: tx.hash,
          nonce: tx.nonce,
          to: plan.to,
          data: plan.data,
          value: plan.value,
          gasLimit: Number(plan.gas.gasLimit),
          maxFeePerGas: plan.gas.maxFeePerGas!,
          maxPriorityFeePerGas: plan.gas.maxPriorityFeePerGas!,
          chainId: chain.chainId,
          endpoints: parseRpcEndpoints(rpcUrls),
          rpcUrls,
        })
      : null;

    // Poll every endpoint, not just the one that accepted the send. The stall
    // hook lets the monitor re-sign and switches the watched hash to the
    // replacement — the same pattern as the other spend paths.
    const ordered = [rpc, ...rpcUrls.filter((u) => u !== rpc)];
    const receipt = await waitForReceipt(tx.hash, ordered, 60_000, {
      onStalled: monitor ? (elapsed) => monitor.onStalled(elapsed) : undefined,
      stallAfterMs: rbfOpts.triggerMs ?? 2500,
    });
    const finalHash = monitor?.currentHash() ?? tx.hash;
    if (monitor && monitor.rounds() > 0) {
      console.log(chalk.yellow(`  RBF: ${monitor.rounds()} replacement(s), final tx ${finalHash}`));
      console.log(`  ${explorerTx(chain.chainId, finalHash)}`);
    }
    if (!receipt) {
      return { status: "failed", reason: `no receipt in 60s — check: ${explorerTx(chain.chainId, finalHash)}` };
    }
    console.log(`  receipt status: ${receipt.status === "REVERTED" ? "reverted" : "success"}`);
    return receipt.status === "REVERTED"
      ? { status: "failed", reason: "mint reverted" }
      : { status: "sent", txHash: finalHash };
  } catch (e: any) {
    const reason = e?.shortMessage ?? e?.message ?? String(e);
    console.error(chalk.red(`\n❌ send failed: ${reason}\n`));
    return { status: "failed", reason };
  } finally {
    sendProvider.destroy();
  }
}

/** Public endpoints reject wide eth_getLogs ranges; say what fixes it. */
function logRpcHint(chain: ChainProfile, detail: string): void {
  if (/refused|cap|limit|403/i.test(detail)) {
    console.log(
      chalk.gray(
        `  → Set RPC_URL_${chain.key.toUpperCase()} in .env to a private/keyed endpoint; ` +
          `public nodes reject wide log scans.` +
          (chain.key === "bnb" || chain.key === "base"
            ? ` For ERC-20 discovery on ${chain.key}, --tokens-hot also has an address-scoped factory fallback.`
            : "")
      )
    );
  }
}

/** One contract, as the loop needs it: what to probe, and what to call it. */
interface TargetPick {
  row: Enriched;
  chain: ChainProfile;
  rpc: string[];
  /** How a tally line names it: `target 3`, or `target 0x…`. */
  label: string;
  /** How the pre-screen note names it: `rank 3 (0x…)`, or `0x…`. */
  note: string;
  /** Prefix for the per-target header when several are run; empty for a named pick. */
  header: string;
}

/**
 * Probe each pick, in order, and say what happened to each.
 *
 * This is the part of `--hot` that runs *after* the report — the SeaDrop cap for the
 * sending wallet, `probeHotLimit`, the generic mint builder's full screen, the
 * simulation — and it is deliberately its own function. The CLI reaches it after a
 * pick; the window reaches it directly, on the contracts that were picked, without
 * re-running the command that produced them (docs/tui-flow.md §16).
 *
 * One failure never aborts the rest: a blocked contract is reported and the next one
 * is probed.
 */
export async function runTargets(
  selected: TargetPick[],
  wallets: HotWallet[],
  args: HotArgs,
  rbfOpts: RbfOptions,
  stop?: () => boolean
): Promise<{ sent: number; cancelled: number; failed: number }> {
  let sent = 0;
  let cancelled = 0;
  let failed = 0;
  for (let i = 0; i < selected.length; i++) {
    if (stop?.()) {
      // Stopped by the operator: what was not reached is not a failure.
      cancelled += selected.length - i;
      console.log(chalk.gray(`  – stopped: ${selected.length - i} of ${selected.length} not probed.`));
      break;
    }
    const t = selected[i];
    if (t.row.tokenLike) {
      // Reported means targetable: the row is sent to like any other. It is a token
      // mint, so the pre-mint screen is what decides — and it says so, with findings,
      // rather than this loop guessing on the table's behalf.
      console.log(
        chalk.gray(
          `  note: ${t.note} is ${kindArticle(t.row.type)} mint — the pre-mint screen decides whether a mint can be built.`
        )
      );
    }
    if (selected.length > 1) {
      console.log(
        chalk.bold.white(`\n── target ${i + 1}/${selected.length}: ${t.header}${t.row.address} (${t.chain.key}) ──`)
      );
    }
    const wallet = wallets[i % wallets.length];
    const outcome = await targetOne(t.row, t.chain, t.rpc, args, wallet, rbfOpts);
    if (outcome.status === "sent") {
      sent++;
      console.log(chalk.green(`  ✓ ${t.label} sent — ${outcome.txHash}`));
    } else if (outcome.status === "cancelled") {
      cancelled++;
      console.log(
        chalk.gray(`  – ${t.label} cancelled${outcome.reason ? `: ${outcome.reason}` : ""} — moving on.`)
      );
    } else {
      failed++;
      console.log(chalk.yellow(`  ⚠ ${t.label} failed: ${outcome.reason} — moving on.`));
    }
  }
  if (selected.length > 1) {
    console.log(
      chalk.bold.white(`\n${sent} sent, ${cancelled} cancelled, ${failed} failed of ${selected.length} targets.`)
    );
  }
  return { sent, cancelled, failed };
}

/** What a window needs to probe the contracts someone picked, and nothing else. */
export interface ProbePickedOptions {
  addresses: string[];
  /** Chain key (`xlayer`), not an id: the same string the form holds. */
  chain: string;
  rpc?: string[];
  wallets?: string | null;
  newHours?: number | null;
  rbf?: boolean;
  yes?: boolean;
  /** Asked between contracts: a window's Stop must not wait for the whole list. */
  stop?: () => boolean;
}

/**
 * Probe the picked contracts — the step a terminal reaches by continuing after a
 * report, reached here on its own.
 *
 * The window must not spawn `--hot` again to act on a pick: that is the command that
 * *birthed* the pick, and running it again is a scan the operator did not ask for (and,
 * before §12, a table they had already read). What a terminal does after a pick is not
 * a command at all — it is the probe below, in the process that already ran. So the
 * probe is exported, and the window imports it: `fetchPublicDrop` for the sending
 * wallet, `probeHotLimit`, the generic mint builder's full pre-mint screen, the
 * simulation. The screen is what decides; the print says what it is doing.
 *
 * Returns counts and an exit code rather than calling `finish()`: the caller owns the
 * process (the CLI's own runs still exit through it).
 */
export async function probePickedContracts(
  o: ProbePickedOptions
): Promise<{ sent: number; cancelled: number; failed: number; code: number }> {
  const addresses = (o.addresses || []).map((a) => String(a).trim().toLowerCase()).filter(Boolean);
  if (!addresses.length) return { sent: 0, cancelled: 0, failed: 0, code: 2 };

  const chain = resolveChain(o.chain);
  if (!chain) {
    // Never assume a chain: an unknown key is a refusal, not a default.
    console.log(chalk.red(`\n❌ Unknown chain "${o.chain}". Nothing was sent.`));
    return { sent: 0, cancelled: 0, failed: addresses.length, code: 2 };
  }
  const urls = resolveRpcsForChain(chain.key, o.rpc ?? []).urls;
  if (!urls.length) {
    console.log(chalk.yellow(`\n${chain.key}: UNKNOWN — no RPC configured.`));
    return { sent: 0, cancelled: 0, failed: addresses.length, code: 2 };
  }

  // A pick is a contract, not a ranking: nothing to tabulate, so the row carries the
  // address and nothing else. Everything the probe reads, it reads again itself.
  const rows: Enriched[] = addresses.map((address) => ({
    address,
    name: "",
    type: "unknown",
    minters: 0,
    mints: 0,
    cost: "unknown",
    limit: UNKNOWN_HOT_LIMIT,
    seadropCap: null,
    flags: [],
    tokenLike: false,
    candidate: namedCandidate(address),
  }));
  const kept = o.newHours !== null && o.newHours !== undefined
    ? await filterByDeployAge(rows, chain, urls, o.newHours)
    : rows;
  if (!kept.length) return { sent: 0, cancelled: 0, failed: 0, code: 0 };

  console.log(
    chalk.bold.white(
      `\n${chain.key} — probing ${kept.length === 1 ? "the picked contract" : `${kept.length} picked contracts`} ` +
        `${kept.map((r) => r.address).join(", ")}`
    )
  );
  console.log(
    chalk.gray(
      "  no scan, no table: the pre-mint screen and the simulation run here, on what was picked."
    )
  );

  const wallets = await loadHotWallets(o.wallets ?? null);
  if (!wallets) {
    // Locked, not broken: the window turns this into an offer of the passphrase.
    console.log(chalk.red("\n❌ Could not unlock a wallet to probe as. Nothing was sent.\n"));
    return { sent: 0, cancelled: 0, failed: kept.length, code: 3 };
  }
  const args: HotArgs = {
    windows: [],
    chains: [chain.key],
    target: null,
    top: kept.length,
    newHours: o.newHours ?? null,
    yes: !!o.yes,
    wallets: o.wallets ?? null,
    rbf: o.rbf ?? false,
    rpc: o.rpc ?? [],
  };
  const tally = await runTargets(
    kept.map((row) => ({ row, chain, rpc: urls, label: `target ${row.address}`, note: row.address, header: "" })),
    wallets,
    args,
    { enabled: !!o.rbf },
    o.stop
  );
  return { ...tally, code: tally.failed > 0 ? 2 : 0 };
}

/** Interactive multi-select over the numbered rows the scan already printed. */
async function askTargetRanks(
  targets: Array<{ row: Enriched; chain: ChainProfile; rpc: string[] }>
): Promise<number[]> {
  console.log(chalk.bold.white("\nTarget which contracts? (numbered above; NOT a safety signal)"));
  targets.forEach((x, i) => {
    console.log(
      `    ${chalk.bold.cyan(`${i + 1})`)} ${x.row.address} ${x.row.name} — ` +
        `${x.row.minters} minters, ${x.row.cost}` +
        (x.row.tokenLike ? chalk.gray(`  (${x.row.type} mint)`) : "")
    );
  });
  for (;;) {
    const raw = (await askText("ranks (e.g. 1,3,5 / 1-3 / all), blank = none", "")).trim();
    if (!raw || raw.toLowerCase() === "none") return [];
    try {
      return parseTargetRanks(raw, targets.length, PROMPT_PICK_LABEL);
    } catch (e: any) {
      console.log(chalk.red(`  ✗ ${e?.message ?? e}`));
    }
  }
}

/**
 * Drop the rows `--new` did not ask for, saying where each deploy time came from.
 *
 * A function because two callers need it now: the scan, and a `--target 0x…` that
 * never scans. The age of a named contract is still worth checking — the operator
 * asked for it, and it costs two calls rather than two minutes.
 */
async function filterByDeployAge(
  rows: Enriched[],
  chain: ChainProfile,
  urls: string[],
  newHours: number
): Promise<Enriched[]> {
  if (!rows.length) return rows;
  const before = rows.length;
  const ages = await resolveDeployAges(rows.map((r) => r.address), {
    chainId: chain.chainId,
    rpcs: urls,
    nowSec: Math.floor(Date.now() / 1000),
    newHours,
    // Etherscan covers every contract, not just verified ones, so it is the best
    // exact source where a key can reach the chain — a source, never a gate:
    // everything here still answers when it is absent or silent.
    etherscanCreated: chain.chainId === 1 && etherscanKey() ? creationTimes : undefined,
  });
  const summary = describeAges(ages);
  rows = rows.filter((r) => ages.get(r.address.toLowerCase())?.keep === true);
  const from = Object.entries(summary.counts)
    .map(([how, n]) => `${n} ${how}`)
    .join(", ");
  console.log(
    chalk.gray(
      `  --new ${newHours}h: kept ${summary.kept} of ${before}` +
        (from ? ` (deploy time from ${from})` : "") +
        (summary.unknown ? `; ${summary.unknown} unknown, excluded not guessed` : "")
    )
  );
  if (summary.unknown) {
    // A chain where no endpoint serves historical state explains itself once,
    // with the node's own words, instead of dropping rows silently.
    const why = [...ages.values()].find((a) => a.how === null && a.why.length)?.why ?? [];
    for (const line of why.slice(0, 2)) console.log(chalk.gray(`    unknown: ${line}`));
  }
  return rows;
}

export async function runHotCli(args: string[]): Promise<number> {
  const opts = parseHotArgs(args);
  // No chain is invented here. `--hot` scans logs on a specific network, so it has
  // to be told which: --chain, or CHAIN in .env, or nothing runs.
  // (--chain / --chains feed opts.chains directly; anything else falls to CHAIN.)
  const stated = statedChain(null);
  const chainKeys = opts.chains.length ? opts.chains : stated.key ? [stated.key] : [];
  if (!chainKeys.length) {
    console.error(chalk.red(`\n❌ ${noStatedChain("--hot")}\n`));
    return 2;
  }
  const { chains: resolved, unknown } = resolveHotChains(chainKeys);
  if (unknown) {
    console.error(chalk.red(`❌ Unknown chain "${unknown}". Known: ${CHAINS.map((x) => x.key).join(", ")}`));
    return 2;
  }
  if (resolved.length > 1) {
    console.log(chalk.gray(`scanning ${resolved.length} chains: ${resolved.map((c) => c.key).join(", ")}`));
  }

  // `--new` needs no key and no particular chain: the question it asks ("was this
  // contract on the chain before the cutoff?") is answered by one historical
  // eth_getCode on the chain's own endpoints. See deploy-age.ts for why the chain
  // is tried first and what each source can be trusted to know.

  // The ranking table shows a per-wallet allowance, so pick the wallet the
  // scan will probe with BEFORE the scan. No passphrase prompt here: the real
  // sender is loaded again at target time, where an encrypted file is asked
  // for. With no key loaded the table honestly shows cap-only/unknown.
  const scanWallets = loadEnvKeys();
  let probeFrom: string | null = null;
  try {
    const picked = opts.wallets
      ? selectFromLoaded(scanWallets, opts.wallets)
      : scanWallets.slice(0, 1);
    probeFrom = picked[0]?.address ?? null;
  } catch (e) {
    swallow(e, "hot-cli.ts:runHotCli");
    probeFrom = scanWallets[0]?.address ?? null;
  }

  const allRows: Array<{ chain: ChainProfile; rows: Enriched[]; rpc: string[] }> = [];

  // ── A named contract is not a ranking ────────────────────────────────────
  // `--target 0x…` used to fall through the scan and then look the address up in
  // the table it had just built, which meant picking a row and then paying for the
  // whole window again — on xlayer, 20-100s of silence before the first line, and a
  // refusal if the contract had left the window in the meantime. The operator
  // picked the contract; the scan was already done by the run that showed it to
  // them. So the name goes straight in, exactly as the table would have enriched it.
  const namedAddresses = directTargetAddresses(opts.target ?? null);
  if (namedAddresses) {
    for (const chain of resolved) {
      const rpcs = resolveRpcsForChain(chain.key, opts.rpc);
      const urls = rpcs.urls;
      if (!urls.length) {
        console.log(chalk.yellow(`\n${chain.key}: UNKNOWN — no RPC configured.`));
        continue;
      }
      console.log(
        chalk.gray(
          `\n${chain.key} — ${namedAddresses.length === 1 ? "the picked contract" : `${namedAddresses.length} picked contracts`}: probed, not scanned or tabulated`
        )
      );
      // The probe for a picked contract is the one the core already runs on a target
      // after a report — `targetOne`: a fresh SeaDrop cap, `probeHotLimit` against the
      // wallet that will send, the full pre-mint screen, then a simulation. Building a
      // table row first (`enrich`) answered a question nobody asked — the row's name,
      // minters and limit-for-a-probe-wallet — and cost 11s on xlayer to do it, while
      // `targetOne` re-read the same allowance again a moment later.
      //
      // So a named pick gets a bare row: everything `targetOne` reads is the address.
      const rows: Enriched[] = namedAddresses.map((address) => ({
        address,
        name: "",
        type: "unknown",
        minters: 0,
        mints: 0,
        cost: "unknown",
        limit: UNKNOWN_HOT_LIMIT,
        seadropCap: null,
        flags: [],
        tokenLike: false,
        candidate: namedCandidate(address),
      }));
      const kept = opts.newHours !== null ? await filterByDeployAge(rows, chain, urls, opts.newHours) : rows;
      if (!kept.length) continue;
      allRows.push({ chain, rows: kept, rpc: urls });
    }
  } else for (const window of opts.windows) {
    for (const chain of resolved) {
      const rpcs = resolveRpcsForChain(chain.key, opts.rpc);
      const urls = rpcs.urls;
      if (!urls.length) {
        console.log(chalk.yellow(`\n${chain.key} / ${window}: UNKNOWN — no RPC configured.`));
        continue;
      }
      let result: ScanResult | null = null;
      try {
        const progress = scanProgress(`${chain.key} / ${window}`);
        try {
          result = await scanChainRpc(urls, WINDOW_SECONDS[window], chain.key, progress.tick);
        } finally {
          // Always cleared, including on a throw: a half-drawn bar above a table is
          // worse than no bar.
          progress.done();
        }
        if (!result.ok && (chain.chainId === 1 || chain.chainId === 56) && etherscanKey()) {
          try {
            const fallback = await scanEtherscan(chain.chainId, WINDOW_SECONDS[window]);
            if (fallback.ok) result = fallback;
          } catch (e: any) {
            console.log(chalk.gray(`  Etherscan fallback also failed: ${e?.message ?? e}`));
          }
        }
      } catch (e: any) {
        console.log(chalk.yellow(`\n${chain.key} / ${window}: UNKNOWN — ${e?.message ?? e}`));
        continue;
      }
      if (!result.ok) {
        console.log(chalk.yellow(`\n${chain.key} / ${window}: UNKNOWN — ${result.detail}`));
        logRpcHint(chain, result.detail);
        continue;
      }
      if (!result.candidates.length) {
        console.log(chalk.yellow(`\n${chain.key} / ${window}: no mint activity found (scan ok, ${result.chunks} pages).`));
        continue;
      }
      if (result.detail !== "ok" && result.detail !== "etherscan") {
        console.log(chalk.yellow(`\n${chain.key} / ${window}: partial scan — ${result.detail}`));
        logRpcHint(chain, result.detail);
      }
      let rows = await Promise.all(
        result.candidates.slice(0, opts.top).map((c) => enrich(c, chain, urls, probeFrom))
      );
      // Every kind of mint is reported. A row that is an ERC-20 mint says so in
      // its type column and is refused at targeting time with the same words —
      // dropping it here hid real activity and made the ranking depend on a
      // judgement the operator never saw.
      const tokenNote = describeTokenMints(rows);
      if (tokenNote) console.log(chalk.gray(`  ${tokenNote}`));
      if (!rows.length) continue;
      if (opts.newHours !== null) {
        rows = await filterByDeployAge(rows, chain, urls, opts.newHours);
        if (!rows.length) continue;
      }
      if (rows.every((r) => r.flags.includes("enrich-unknown:no RPC served this chain"))) {
        console.error(
          chalk.yellow(
            `\n⚠ ${chain.key}: no RPC endpoint answered eth_chainId — names, types, costs ` +
              `and limits will all read unknown (the candidates came from Etherscan). ` +
              `Set RPC_URL_${chain.key.toUpperCase()} to a working HTTP(S) endpoint.`
          )
        );
      }
      printTable(`${chain.key}${resolved.length > 1 ? ` (${chain.chainId})` : ""}`, window, rows, probeFrom);
      allRows.push({ chain, rows, rpc: urls });
    }
  }

  if (!allRows.length) {
    console.log(chalk.yellow("\nNo chain produced a usable ranking. Nothing was targeted."));
    return 2;
  }
  if (!opts.target && !process.stdin.isTTY) {
    const cue = noTargetLine(
      allRows.reduce((n, g) => n + g.rows.length, 0),
      windowDriven(),
      "contracts",
      "--target <rank|0x…> (or 1,3 / 1-3 / all)"
    );
    if (cue.refusal) {
      console.error(chalk.red(`\n${cue.line}`));
      return 2;
    }
    // The window holds the menu: the rows above are the picker, so this run did
    // exactly what was asked. Saying "refused" here painted a working flow red.
    console.log(chalk.gray(`\n${cue.line}`));
    return 0;
  }
  const flat = allRows.flatMap((g) => g.rows.map((r) => ({ row: r, chain: g.chain, rpc: g.rpc })));

  let ranks: number[];
  if (opts.target) {
    try {
      ranks = resolveTargetPicks(opts.target, flat.map((x) => x.row.address));
    } catch (e: any) {
      console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.`));
      return 2;
    }
  } else {
    ranks = await askTargetRanks(flat);
  }
  if (!ranks.length) {
    console.log(chalk.gray("\nNo target selected. Nothing was sent."));
    return 0;
  }

  const rbfEnabled =
    opts.rbf ??
    (process.stdin.isTTY
      ? await askYesNo("Enable replace-by-fee if a mint has no receipt after 2.5s?", false)
      : false);
  const rbfOpts: RbfOptions = { enabled: rbfEnabled };
  if (rbfEnabled) {
    console.log(chalk.gray("  RBF on: a pending mint will be re-signed at a higher tip after 2.5s."));
  }

  // With no --wallets the first wallet sends every target (old behaviour);
  // with a multi-wallet spec they are assigned round-robin. Each target is
  // screened, confirmed and reported in full before the next begins; one
  // failure never aborts the rest.
  const wallets = await loadHotWallets(opts.wallets);
  // 3 when the wallet was locked, so the window can offer the passphrase instead
  // of reporting a bare failure (see src/wallet-gate.ts).
  if (!wallets) return walletStopCode();
  if (wallets.length > 1) {
    console.log(chalk.gray(`  ${wallets.length} wallets selected — assigned round-robin to targets.`));
  }

  // The loop is `runTargets` so that a window can reach it with the same code: the
  // probe a terminal runs after a report and the probe a pick runs are one function.
  const selected = ranks.map((rank) => {
    const hit = flat[rank - 1];
    return {
      row: hit.row,
      chain: hit.chain,
      rpc: hit.rpc,
      // A named contract has no rank: it was not in a table, so "rank 1" would be a
      // number the operator never saw. Same message, honest noun.
      label: namedAddresses ? `target ${hit.row.address}` : `target ${rank}`,
      note: namedAddresses ? hit.row.address : `rank ${rank} (${hit.row.address})`,
      header: namedAddresses ? "" : `rank ${rank} · `,
    };
  });
  const tally = await runTargets(selected, wallets, opts, rbfOpts);
  return tally.failed > 0 ? 2 : 0;
}
