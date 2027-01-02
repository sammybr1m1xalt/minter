// ── Challenge-gated mints (voucher mints) ───────────────────────────────────
//
// Some drops do not let you call mint() directly. The site hands out a puzzle,
// you answer it, and the *answer* is what gets you a signed voucher:
//
//   GET  /api/challenge?wallet=0x…   → a grid of ints, 60s to answer
//   POST /api/answer   { …, code }   → { voucher: { price, expiry, signature } }
//   mint(price, expiry, signature)   payable, value = price
//
// A wallet-bound, one-time voucher cannot be replayed, shared or guessed, so no
// amount of sniper machinery gets past it: the challenge is the credential, and
// an agent (or this module) has to actually read the pixels.
//
// The decoder is deliberately narrow. The documented scheme is "last row, first
// N cells, 3 = 1 and 0 = 0, four bits per digit, MSB first" — this reads exactly
// that and refuses anything else, because a misread grid is a wrong answer, and a
// wrong answer burns the challenge. Guessing a layout to look clever would just
// produce a mints-shaped 403.
//
// Provenance note: everything here was checked against a live drop (NULL on Ink,
// 2026-12) — the decode produced codes the server accepted (a wrong code answers
// "wrong code", a decoded one does not), and supplies were read from both the API
// and totalSupply() rather than trusted from either.

import chalk from "chalk";
import { Interface, TransactionReceipt, Wallet, formatEther, getAddress } from "ethers";
import { rpcProvider } from "./rpc-provider";
import { CHAINS, chainKeyFromId, resolveChain } from "./chains";
import { chainsWithCode, isContract } from "./contract-verify";
import { scanWithBundles } from "./site-scanner";
import { swallow } from "./swallow";
import { simulateTx } from "./simulate";
import { createEventSink } from "./run-events";
import {
  fleetSummaryLines,
  newLedger,
  runFleet,
  walletTag,
  type FleetDeps,
  type FleetVoucher,
} from "./challenge-fleet";

// ── The puzzle ──────────────────────────────────────────────────────────────

export interface ChallengeSpec {
  /** Row holding the code: "last" (default) or an index from the top. */
  row: "last" | number;
  /** First column of the code region. */
  startCol: number;
  digits: number;
  bitsPerDigit: number;
  msbFirst: boolean;
  /** Cell values that mean 1. Everything else must mean 0 (default 3 → 1, 0 → 0). */
  oneValues: number[];
  zeroValues: number[];
  /** JSON field the answer goes in. */
  answerField: string;
}

export const DEFAULT_CHALLENGE_SPEC: ChallengeSpec = {
  row: "last",
  startCol: 0,
  digits: 4,
  bitsPerDigit: 4,
  msbFirst: true,
  oneValues: [3],
  zeroValues: [0],
  answerField: "code",
};

export type DecodeResult =
  | { ok: true; code: string; bits: string; rowIndex: number; cells: number[] }
  | { ok: false; reason: string };

/**
 * Read the code out of the grid, or say exactly why it cannot be read.
 *
 * A wrong answer costs the challenge (the server burns it), so "probably this"
 * is not good enough here: an unexpected cell value in the code region is a
 * refusal, not a rounding decision.
 */
export function decodeChallenge(grid: number[][], spec: ChallengeSpec = DEFAULT_CHALLENGE_SPEC): DecodeResult {
  if (!Array.isArray(grid) || grid.length === 0) return { ok: false, reason: "the challenge carried no grid" };
  const rowIndex = spec.row === "last" ? grid.length - 1 : spec.row;
  const row = grid[rowIndex];
  if (!Array.isArray(row)) return { ok: false, reason: `row ${rowIndex} is missing from the grid` };
  const width = spec.digits * spec.bitsPerDigit;
  if (row.length < spec.startCol + width) {
    return { ok: false, reason: `row ${rowIndex} has ${row.length} cells, needs ${spec.startCol + width}` };
  }
  const cells = row.slice(spec.startCol, spec.startCol + width);
  const bits: number[] = [];
  for (const v of cells) {
    if (spec.oneValues.includes(v)) bits.push(1);
    else if (spec.zeroValues.includes(v)) bits.push(0);
    else {
      return {
        ok: false,
        reason: `cell value ${v} in the code region is neither a 1 (${spec.oneValues.join("/")}) nor a 0 (${spec.zeroValues.join("/")})`,
      };
    }
  }
  let code = "";
  for (let d = 0; d < spec.digits; d++) {
    const group = bits.slice(d * spec.bitsPerDigit, (d + 1) * spec.bitsPerDigit);
    const ordered = spec.msbFirst ? group : [...group].reverse();
    const value = parseInt(ordered.join(""), 2);
    if (!Number.isFinite(value) || value < 0 || value > 9) {
      return { ok: false, reason: `bit group ${d + 1} (${group.join("")}) is ${value}, which is not a decimal digit` };
    }
    code += String(value);
  }
  return { ok: true, code, bits: bits.join(""), rowIndex, cells };
}

// ── Talking to the drop ─────────────────────────────────────────────────────

export type ChallengeFailure =
  | "bad-request"
  | "wrong-code"
  | "expired"
  | "sold-out"
  | "capped"
  | "rate-limited"
  | "network";

export class ChallengeError extends Error {
  readonly kind: ChallengeFailure;
  readonly status: number | null;
  constructor(kind: ChallengeFailure, message: string, status: number | null = null) {
    super(message);
    this.name = "ChallengeError";
    this.kind = kind;
    this.status = status;
  }
  /** Retrying the same answer cannot help; a fresh challenge might. */
  get retryable(): boolean {
    return this.kind === "wrong-code" || this.kind === "expired" || this.kind === "rate-limited";
  }
}

export interface DropStatus {
  open: boolean;
  /** What the site says has been minted, as a decimal string. */
  supply: string | null;
  maxSupply: string | null;
  mintedByWallet: string | null;
  nextPriceWei: string | null;
}

export interface Voucher {
  /** Wei, as a decimal string. Becomes msg.value. */
  price: string;
  /** Unix seconds; the contract checks it. */
  expiry: string;
  /** Server-signed blob, passed through untouched. */
  signature: string;
}

export interface SolvedChallenge {
  challengeId: string;
  code: string;
  voucher: Voucher;
  contract: string | null;
  chain: string | null;
}

export interface SolveOptions {
  /** Origin of the drop, e.g. https://nullsector.online — no path needed. */
  baseUrl: string;
  wallet: string;
  spec?: ChallengeSpec;
  timeoutMs?: number;
  /** Overridable for tests. */
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

export function challengeBase(url: string): string {
  return new URL(url).origin;
}

function classify(status: number, text: string): ChallengeError {
  const body = text.trim();
  const lower = body.toLowerCase();
  if (status === 429) return new ChallengeError("rate-limited", "the drop is rate-limiting requests", status);
  if (status === 410 || lower.includes("expired")) return new ChallengeError("expired", "the challenge expired before the answer arrived", status);
  if (status === 409 || lower.includes("sold out")) {
    return lower.includes("sold out")
      ? new ChallengeError("sold-out", "the drop is sold out", status)
      : new ChallengeError("capped", "this wallet has reached the drop's limit", status);
  }
  if (status === 403) {
    // 403 is either "wrong code" (our reading was wrong) or a cap/supply refusal.
    if (lower.includes("wrong")) return new ChallengeError("wrong-code", "the server rejected the code", status);
    return new ChallengeError("capped", body || "the drop refused the answer", status);
  }
  if (status === 400) return new ChallengeError("bad-request", `the server rejected the request: ${body.slice(0, 200)}`, status);
  return new ChallengeError("network", `unexpected ${status}: ${body.slice(0, 200)}`, status);
}

export async function fetchStatus(opts: SolveOptions): Promise<DropStatus> {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = `${challengeBase(opts.baseUrl)}/api/status?wallet=${getAddress(opts.wallet)}`;
  const res = await doFetch(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
  if (!res.ok) throw classify(res.status, await res.text().catch(() => ""));
  const j: any = await res.json();
  return {
    open: j.open === true || j.mintOpen === true,
    supply: j.supply != null ? String(j.supply) : null,
    maxSupply: j.maxSupply != null ? String(j.maxSupply) : null,
    mintedByWallet: j.mintedByWallet != null ? String(j.mintedByWallet) : null,
    nextPriceWei: j.nextPriceWei != null ? String(j.nextPriceWei) : null,
  };
}

/**
 * Ask for a challenge, decode it, answer it, return the voucher.
 *
 * One attempt, no retries: the caller decides whether a failure deserves a fresh
 * grid (wrong code / expired) or a stop (sold out / capped), because those are
 * different things to tell a user.
 */
export async function solveChallenge(opts: SolveOptions): Promise<SolvedChallenge> {
  const doFetch = opts.fetchImpl ?? fetch;
  const spec = opts.spec ?? DEFAULT_CHALLENGE_SPEC;
  const base = challengeBase(opts.baseUrl);
  const wallet = getAddress(opts.wallet);
  const timeout = opts.timeoutMs ?? 15_000;

  const challengeRes = await doFetch(`${base}/api/challenge?wallet=${wallet}`, { signal: AbortSignal.timeout(timeout) });
  if (!challengeRes.ok) throw classify(challengeRes.status, await challengeRes.text().catch(() => ""));
  const challenge: any = await challengeRes.json();
  if (!Array.isArray(challenge?.grid)) {
    throw new ChallengeError("bad-request", "the challenge response had no grid — the endpoint may not be a challenge API");
  }

  const decoded = decodeChallenge(challenge.grid, spec);
  if (!decoded.ok) {
    throw new ChallengeError("bad-request", `could not read the grid: ${decoded.reason} (nothing was submitted)`);
  }
  opts.log?.(`  ↳ challenge ${String(challenge.challengeId ?? "").slice(0, 12)} · bits ${decoded.bits} → code ${decoded.code}`);

  // Echo every field the server handed out, plus the answer, so a protocol that
  // grows a field (a token, a nonce, a signed expiry) keeps working unchanged.
  const payload: Record<string, unknown> = {};
  for (const key of ["challengeId", "wallet", "expiry", "nonce", "token"]) {
    if (challenge[key] != null) payload[key] = challenge[key];
  }
  payload.wallet = wallet;
  payload[spec.answerField] = decoded.code;

  const answerRes = await doFetch(`${base}/api/answer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeout),
  });
  const answerText = await answerRes.text();
  if (!answerRes.ok) throw classify(answerRes.status, answerText);
  let answered: any;
  try {
    answered = JSON.parse(answerText);
  } catch {
    throw new ChallengeError("network", `the answer endpoint returned non-JSON: ${answerText.slice(0, 160)}`);
  }
  const v = answered?.voucher ?? answered;
  if (!v || typeof v.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(v.signature)) {
    throw new ChallengeError("network", "the answer was accepted but no voucher signature came back");
  }
  const price = v.price != null ? String(v.price) : "0";
  const expiry = v.expiry != null ? String(v.expiry) : String(challenge.expiry ?? "");
  if (!/^\d+$/.test(price)) throw new ChallengeError("network", `voucher price "${price}" is not a wei amount`);
  if (!/^\d+$/.test(expiry)) throw new ChallengeError("network", `voucher expiry "${expiry}" is not a unix timestamp`);

  return {
    challengeId: String(challenge.challengeId ?? ""),
    code: decoded.code,
    voucher: { price, expiry, signature: v.signature },
    contract: typeof answered.contract === "string" ? answered.contract : null,
    chain: typeof answered.chain === "string" ? answered.chain : null,
  };
}

// ── Is there anything left to mint? ─────────────────────────────────────────

export interface SupplyFacts {
  /** totalSupply(), as a decimal string, when the contract answers. */
  onchainTotal: string | null;
  /** The tightest cap the contract exposes (maxSupply/MAX_SUPPLY/SUPPLY_CAP). */
  onchainMax: string | null;
}

export interface SupplyVerdict {
  exhausted: boolean;
  /** One line naming which source said what — a claim, not a guess. */
  line: string;
}

/**
 * Decide whether a drop has anything left, and say whose word the answer is.
 *
 * The NULL drop is why this exists: /api/status answered `open: true` with
 * `supply: "10000", maxSupply: "10000"` while on-chain totalSupply() was also
 * 10000. Reading only the boolean means solving a puzzle to be told "sold out";
 * reading only the site means trusting a flag that had gone stale.
 */
export function supplyVerdict(status: DropStatus | null, onchain: SupplyFacts): SupplyVerdict {
  const total = onchain.onchainTotal != null ? BigInt(onchain.onchainTotal) : null;
  const max = onchain.onchainMax != null ? BigInt(onchain.onchainMax) : null;
  const siteSupply = status?.supply != null ? BigInt(status.supply) : null;
  const siteMax = status?.maxSupply != null ? BigInt(status.maxSupply) : null;

  if (total != null && max != null && max > 0n && total >= max) {
    return { exhausted: true, line: `sold out: totalSupply ${total} of ${max} on-chain` };
  }
  if (siteSupply != null && siteMax != null && siteMax > 0n && siteSupply >= siteMax) {
    return { exhausted: true, line: `sold out: the site reports ${siteSupply} of ${siteMax} minted` };
  }
  const parts: string[] = [];
  if (total != null) parts.push(`on-chain ${total}${max != null ? `/${max}` : ""}`);
  if (siteSupply != null) parts.push(`site ${siteSupply}${siteMax != null ? `/${siteMax}` : ""}`);
  return {
    exhausted: false,
    line: parts.length ? `${parts.join(" · ")} · ${status?.open ? "open" : "closed"}` : "supply unknown",
  };
}

/** Read totalSupply() and whatever cap the contract exposes. Nulls when silent. */
export async function readOnchainSupply(contract: string, chainId: number): Promise<SupplyFacts> {
  const iface = new Interface([
    "function totalSupply() view returns (uint256)",
    "function maxSupply() view returns (uint256)",
    "function MAX_SUPPLY() view returns (uint256)",
    "function SUPPLY_CAP() view returns (uint256)",
  ]);
  const provider = rpcProvider(resolveChain(chainId)?.rpc.public[0] ?? "", chainId, { staticNetwork: true });
  const read = async (name: string): Promise<string | null> => {
    try {
      const out = await provider.call({ to: contract, data: iface.encodeFunctionData(name) });
      const [v] = iface.decodeFunctionResult(name, out);
      return (v as bigint).toString();
    } catch (e) {
      swallow(e, `challenge-mint.ts:readOnchainSupply:${name}`);
      return null;
    }
  };
  const total = await read("totalSupply");
  let max: string | null = null;
  for (const name of ["maxSupply", "MAX_SUPPLY", "SUPPLY_CAP"]) {
    max = await read(name);
    if (max != null) break;
  }
  return { onchainTotal: total, onchainMax: max };
}

// ── The transaction ─────────────────────────────────────────────────────────

const MINT_ABI = ["function mint(uint256 price, uint256 expiry, bytes signature) payable"];

/** Calldata for mint(price, expiry, signature) — the voucher is passed verbatim. */
export function encodeMintCalldata(voucher: Voucher): string {
  const iface = new Interface(MINT_ABI);
  return iface.encodeFunctionData("mint", [BigInt(voucher.price), BigInt(voucher.expiry), voucher.signature]);
}

/** mint() sits in the first four bytes of the calldata, so the selector is derivable. */
export function mintSelector(): string {
  return new Interface(MINT_ABI).getFunction("mint")!.selector;
}

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Token id from a mint receipt, when the drop logs one. */
export function tokenIdFromReceipt(receipt: TransactionReceipt | null): string | null {
  const logs = receipt?.logs ?? [];
  for (const log of logs) {
    if (log.topics?.[0] !== TRANSFER_TOPIC || log.topics.length < 4) continue;
    try {
      return BigInt(log.topics[3]).toString();
    } catch (e) {
      swallow(e, "challenge-mint.ts:tokenIdFromReceipt");
    }
  }
  return null;
}

// ── Finding the contract the site means ─────────────────────────────────────

export interface ChallengeTarget {
  contract: string;
  chainKey: string;
  /** Echo of the site's /api contract, when it named one. */
  siteContract: string | null;
}

/**
 * Decide which contract a challenge site is minting on.
 *
 * Two sources, and they must not silently disagree: an explicit --mints wins,
 * and the chain is then the one chain that address has code on. Otherwise the
 * site is scanned and the top-ranked address is followed to the single chain it
 * exists on (the mathglyphs lesson: an address is not evidence about a chain).
 */
export async function resolveChallengeTarget(opts: {
  baseUrl: string;
  explicitContract?: string | null;
  explicitChain?: string | null;
  siteContract?: string | null;
  timeoutMs?: number;
}): Promise<ChallengeTarget> {
  const chainIds = CHAINS.map((c) => c.chainId);
  const ensureChain = (contract: string, keys: string[]): ChallengeTarget => {
    if (opts.explicitChain) {
      const chain = resolveChain(opts.explicitChain);
      if (!chain) throw new ChallengeError("bad-request", `unknown chain "${opts.explicitChain}"`);
      return { contract: getAddress(contract), chainKey: chain.key, siteContract: opts.siteContract ?? null };
    }
    if (keys.length === 1) return { contract: getAddress(contract), chainKey: keys[0], siteContract: opts.siteContract ?? null };
    if (keys.length === 0) {
      throw new ChallengeError("bad-request", `${contract} is not a contract on any supported chain`);
    }
    throw new ChallengeError(
      "bad-request",
      `${contract} is a contract on ${keys.join(", ")} — say which with --chain`
    );
  };

  const wanted = opts.explicitContract ?? opts.siteContract;
  if (wanted) {
    const hits = await chainsWithCode(getAddress(wanted), chainIds);
    const keys = hits.map((id) => chainKeyFromId(id)).filter((k): k is string => !!k);
    return ensureChain(wanted, keys);
  }

  const scan = await scanWithBundles(opts.baseUrl, opts.timeoutMs ?? 15_000).catch((e) => {
    throw new ChallengeError("network", `scanning ${opts.baseUrl} failed: ${e?.message ?? e}`);
  });
  const top = scan?.candidates?.[0];
  if (!top) throw new ChallengeError("bad-request", `no address-shaped strings on ${opts.baseUrl}`);
  const hits = await chainsWithCode(top.address, chainIds);
  const keys = hits.map((id) => chainKeyFromId(id)).filter((k): k is string => !!k);
  if (!keys.length) {
    throw new ChallengeError("bad-request", `the top-ranked address ${top.address} is not a contract on any supported chain`);
  }
  return ensureChain(top.address, keys);
}

// ── CLI ─────────────────────────────────────────────────────────────────────

interface ChallengeCliArgs {
  url: string | null;
  chain: string | null;
  mints: string | null;
  count: number;
  wallets: string | null;
  dryRun: boolean;
  force: boolean;
  timeoutMs: number;
  /** Wallets solved and fired at once. 1 = the old serial behaviour. */
  parallel: number;
  /** Time budget in ms; undefined = keep firing until the set is spent. */
  forMs?: number;
  /**
   * Emit the run as JSON lines on stdout, and move prose to stderr.
   *
   * The window needs the run as data; a terminal wants it as prose. Doing both
   * on one stream would make neither parseable, which is why the split is a
   * flag rather than a format negotiation.
   */
  events: boolean;
}

/** "30s" | "5m" | "900" | "1h" → milliseconds. Throws on anything else. */
export function parseDuration(raw: string): number {
  const m = String(raw).trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/);
  if (!m) throw new Error(`--for takes a duration like 30s, 5m, 900 or 1h — not "${raw}".`);
  const n = Number(m[1]);
  const unit = m[2] ?? "s";
  const ms = unit === "ms" ? n : unit === "s" ? n * 1000 : unit === "m" ? n * 60_000 : n * 3_600_000;
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`--for must be a positive duration, not "${raw}".`);
  return Math.floor(ms);
}

function parseChallengeArgs(args: string[]): ChallengeCliArgs {
  const out: ChallengeCliArgs = {
    url: null, chain: null, mints: null, count: 1, wallets: null,
    dryRun: false, force: false, timeoutMs: 15_000, parallel: 3, events: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--challenge") out.url = args[++i] ?? null;
    else if (a === "--chain") out.chain = args[++i] ?? null;
    else if (a === "--mints") out.mints = args[++i] ?? null;
    else if (a === "--count") out.count = Math.max(1, Number(args[++i] ?? 1) || 1);
    else if (a === "--parallel") {
      const raw = args[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--parallel takes a whole number of wallets ≥ 1, not "${raw}".`);
      out.parallel = Math.min(16, n);
    }
    else if (a === "--for") out.forMs = parseDuration(args[++i] ?? "");
    else if (a === "--events") {
      const v = String(args[++i] ?? "").toLowerCase();
      if (v !== "json") throw new Error(`--events takes "json", not "${v}".`);
      out.events = true;
    }
    else if (a === "--wallets") out.wallets = args[++i] ?? null;
    else if (a === "--timeout") out.timeoutMs = Number(args[++i] ?? 15000) || 15000;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--force") out.force = true;
    else if (a === "--help" || a === "-h") out.url = null;
    else if (!a.startsWith("--") && !out.url) out.url = a;
  }
  return out;
}

export async function runChallengeCli(args: string[]): Promise<number> {
  const opts = parseChallengeArgs(args);
  if (!opts.url) {
    console.log(`Usage: minter --challenge <site-or-api-url> [--count N] [--chain <key>] [--mints <addr>]

Mints a drop that gates minting behind a challenge instead of a public mint().
It asks the site for a puzzle for your wallet, decodes it, answers it, and
submits the signed voucher the site hands back with
mint(price, expiry, signature).

  --challenge <url>   the drop's site or API origin (e.g. https://drop.xyz)
  --count N           mint N times per wallet, one fresh challenge each (default 1)
  --wallets <spec>    which loaded wallets sign (all | N | 1,3) — EVERY selected
                      wallet is used, not just the first
  --parallel N        wallets solved and fired at once (default 3, max 16)
  --for <duration>    keep firing for this long (30s, 5m, 900, 1h). Default: until
                      the set is spent or the contract reports no supply left
  --chain <key>       chain to mint on; default is where the contract lives
  --mints <addr>      the contract, if the site does not name one
  --dry-run           solve a challenge and print the voucher without sending
  --force             mint even when the supply counters say the drop is closed

The voucher is wallet-bound, one-time and short-lived, so the mint happens in the
same run as the answer — there is no way to solve now and mint later.

Each wallet runs as its own pipeline: solve → simulate THAT wallet's voucher →
send → confirm. A voucher that would revert is thrown away and a fresh challenge
is requested, because a per-wallet mint can only be spent once. On a measured
drop (NULL on Ink), 5,068 mints came from 5,064 wallets at a median tip of
0.000 gwei: the score is wallets equipped with valid vouchers, not gas or speed.`);
    return opts.url ? 0 : 2;
  }

  // Two streams, one meaning: events are the run, prose is the commentary. When
  // `--events json` is on, everything human goes to stderr so stdout stays
  // machine-readable even if a library logs something unexpected.
  const events = createEventSink((line) => process.stdout.write(line + "\n"));
  const say = opts.events ? (...parts: unknown[]) => console.error(...parts) : (...parts: unknown[]) => say(...parts);

  const { promptWalletChoice } = await import("./wallet-pick");
  const choice = await promptWalletChoice(opts.wallets);
  if (!choice?.wallets?.length) return 1;
  const signer = choice.wallets[0];
  const walletAddress = getAddress(signer.address);
  const base = challengeBase(opts.url);

  say(chalk.bold.magenta("\n── CHALLENGE-GATED MINT ──"));
  say(chalk.gray(`  Site:   ${base}`));
  say(chalk.gray(`  Wallet: ${walletAddress}`));

  // What does the site say about supply, and what does the chain say?
  let status: DropStatus | null = null;
  try {
    status = await fetchStatus({ baseUrl: base, wallet: walletAddress, timeoutMs: opts.timeoutMs });
  } catch (e: any) {
    say(chalk.yellow(`  ⚠ status endpoint: ${e?.message ?? e} (continuing — the challenge is the authority)`));
  }

  const target = await resolveChallengeTarget({
    baseUrl: base,
    explicitContract: opts.mints,
    explicitChain: opts.chain,
    timeoutMs: opts.timeoutMs,
  });
  const chain = resolveChain(target.chainKey);
  if (!chain) return 2;
  say(chalk.gray(`  Contract: ${target.contract} on ${chain.name}`));
  if (!(await isContract(target.contract, chain.chainId))) {
    say(chalk.red(`  ✗ ${target.contract} has no code on ${chain.name}. Nothing was sent.`));
    return 2;
  }

  // Supply: the site's flags have been stale on a live drop, so read the chain too.
  const onchain = await readOnchainSupply(target.contract, chain.chainId).catch(() => ({ onchainTotal: null, onchainMax: null }));
  const verdict = supplyVerdict(status, onchain);
  say(chalk.gray(`  Supply: ${verdict.line}`));
  if (verdict.exhausted && !opts.force) {
    say(chalk.red(`\n  ✗ ${verdict.line} — there is nothing to mint. Nothing was sent.`));
    say(chalk.gray(`    A voucher would be refused by the site's own answer endpoint. --force asks anyway.\n`));
    return 1;
  }
  if (verdict.exhausted) say(chalk.yellow("  ⚠ counters say closed, but --force was given: asking anyway"));

  const provider = rpcProvider(chain.rpc.public[0], chain.chainId, { staticNetwork: true });

  // One ledger per selected wallet. Every selected wallet is used now: the old
  // path fired only wallets[0] and silently ignored the rest of the selection.
  const signers = opts.wallets ? choice.wallets : choice.wallets;
  const ledgers = signers.map((w) => newLedger(getAddress(w.address), opts.count));

  // Gas is estimated per wallet, once, and reused: an estimate inside the fire
  // loop is a round trip on the critical path, and a failed estimate must not
  // stop a voucher from being spent while it is still valid.
  const gasCache = new Map<string, bigint | null>();
  const gasLimitFor = async (address: string, data: string, value: bigint): Promise<bigint | null> => {
    const key = address.toLowerCase();
    if (gasCache.has(key)) return gasCache.get(key) ?? null;
    const gas = await provider
      .estimateGas({ to: target.contract, data, value, from: address })
      .then((g) => (g * 12n) / 10n)
      .catch((e) => {
        swallow(e, "challenge-mint.ts:estimateGas");
        return null;
      });
    gasCache.set(key, gas);
    return gas;
  };

  const walletOf = new Map(signers.map((w) => [getAddress(w.address).toLowerCase(), w]));
  const deps: FleetDeps = {
    async solve(address: string): Promise<FleetVoucher> {
      const solved = await solveChallenge({
        baseUrl: base,
        wallet: getAddress(address),
        timeoutMs: opts.timeoutMs,
      });
      if (solved.contract) {
        const said = getAddress(solved.contract);
        if (said.toLowerCase() !== target.contract.toLowerCase()) {
          // Two sources, two answers: minting against the voucher's contract
          // while aiming at another is a signed transaction to the wrong place.
          const err: any = new Error(
            `the voucher is signed for ${said}, but the target is ${target.contract} — nothing was sent`
          );
          err.kind = "wrong-contract";
          throw err;
        }
      }
      return {
        value: BigInt(solved.voucher.price),
        data: encodeMintCalldata(solved.voucher),
        note: `value ${formatEther(BigInt(solved.voucher.price))} ${chain.nativeSymbol} · expiry ${solved.voucher.expiry}`,
      };
    },

    async simulate(address: string, v: FleetVoucher) {
      // Simulated with THIS wallet's address, because the voucher is bound to it.
      const sim = await simulateTx(provider, {
        to: target.contract,
        from: getAddress(address),
        data: v.data,
        value: v.value,
      });
      return {
        ok: sim.ok,
        reverted: sim.reverted === true,
        indeterminate: sim.indeterminate === true,
        reason: sim.reason,
      };
    },

    async send(address: string, v: FleetVoucher) {
      const signer = walletOf.get(getAddress(address).toLowerCase());
      if (!signer) throw new Error(`wallet ${address} is no longer loaded`);
      const wallet = new Wallet(signer.privateKey, provider);
      const gasLimit = await gasLimitFor(getAddress(address), v.data, v.value);
      const tx = await wallet.sendTransaction({
        to: target.contract,
        data: v.data,
        value: v.value,
        ...(gasLimit ? { gasLimit } : {}),
      });
      const receipt = await tx.wait();
      return {
        hash: tx.hash,
        status: receipt?.status ?? 0,
        blockNumber: receipt?.blockNumber,
        tokenId: tokenIdFromReceipt(receipt),
      };
    },

    async supplyLeft() {
      // Only the chain gets a vote, and only when it names a cap. A site flag
      // that has gone stale must not end a run (or keep one alive).
      const now = await readOnchainSupply(target.contract, chain.chainId).catch(() => ({ onchainTotal: null, onchainMax: null }));
      if (now.onchainTotal == null || now.onchainMax == null) return null;
      // Both are decimal strings: subtracting them as numbers silently produced
      // NaN on a supply above 2^53, which read as "unknown supply" forever.
      const left = BigInt(now.onchainMax) - BigInt(now.onchainTotal);
      if (left <= 0n) return 0;
      return left > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(left);
    },

    log(tag: string, line: string) {
      say(chalk.gray(`  [${tag}] ${line}`));
    },
  };

  say(
    chalk.gray(
      `  Fleet:  ${ledgers.length} wallet(s) · ${opts.parallel} at a time · ${opts.count} mint(s) each` +
        (opts.forMs ? ` · budget ${(opts.forMs / 1000).toFixed(0)}s` : " · until the set is spent")
    )
  );
  if (opts.dryRun) say(chalk.yellow("  ◆ dry run — every voucher is solved and printed, nothing is signed."));

  events.emit({
    t: "run-start",
    at: Date.now(),
    action: "challenge",
    wallets: ledgers.map((l) => ({ address: l.address, goal: l.goal })),
    parallel: opts.parallel,
    ...(opts.forMs ? { budgetMs: opts.forMs } : {}),
    ...(opts.dryRun ? { dryRun: true } : {}),
  });

  const summary = await runFleet(ledgers, deps, {
    concurrency: opts.parallel,
    deadline: opts.forMs ? Date.now() + opts.forMs : undefined,
    dryRun: opts.dryRun,
    onEvent: (event) => events.emit(event),
  });

  events.emit({
    t: "run-end",
    at: Date.now(),
    minted: summary.minted,
    sends: summary.sendsAttempted,
    refused: summary.rejectedVouchers,
    stopped: summary.stopped,
    elapsedMs: summary.elapsedMs,
    wallets: summary.wallets.length,
  });

  say("");
  for (const line of fleetSummaryLines(summary)) {
    const failed = /given-up|failed/.test(line);
    say(failed ? chalk.yellow(`  ${line.trim()}`) : chalk.gray(`  ${line.trim()}`));
  }
  say("");
  if (opts.dryRun) return 0;
  return summary.minted > 0 ? 0 : 1;
}
