// ── ABI-driven mint discovery ───────────────────────────────────────────────
//
// The selector registry in mint-generic.ts is a fixed list of signatures.
// That caps coverage: Milady's real mint is `mintMiladys(uint256 numberOfTokens)`
// and appears in no registry. The ABI is the truth.
//
// This module fetches a contract's verified ABI and derives mint candidates
// from it, so coverage is bounded by what the contract actually exposes rather
// than by a hand-maintained list.
//
// Sources, in order:
//   1. Sourcify — open, no API key, covers most verified mainnet contracts.
//      https://sourcify.dev/server/v2/contract/{chainId}/{address}?fields=abi
//   2. Etherscan V2 — requires ETHERSCAN_API_KEY, covers chains Sourcify misses.
//      https://api.etherscan.io/v2/api?chainid={id}&module=contract&action=getabi
//
// Both are read-only public lookups. Nothing here signs or broadcasts.

import { Interface, JsonRpcProvider } from "ethers";
import { withRpcTimeout, DEFAULT_READ_TIMEOUT_MS } from "./rpc-timeout";
import { isIndeterminateRpcError } from "./simulate";
import { decodeRevertData } from "./mint-generic";
import { priceNameScore } from "./price-readers";
import { swallow } from "./swallow";

// ── ABI sources ─────────────────────────────────────────────────────────────

export interface AbiFetchResult {
  abi: any[] | null;
  source: "sourcify" | "etherscan" | null;
  error?: string;
}

/**
 * Fetch the verified ABI from Sourcify. Returns null when not verified.
 *
 * The chain id IS the path segment (`/server/v2/contract/{chainId}/{address}`),
 * so there is no chain map to maintain. A hardcoded identity map silently
 * excluded every chain added after it — arc (5042) was missing. Verified live:
 * an unknown chain returns HTTP 400 `unsupported_chain`, surfaced below.
 */
export async function fetchAbiFromSourcify(
  chainId: number,
  address: string,
  timeoutMs = 15_000
): Promise<AbiFetchResult> {
  const url = `https://sourcify.dev/server/v2/contract/${chainId}/${address}?fields=abi`;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as any;
      return { abi: null, source: null, error: `sourcify: ${body?.message ?? `HTTP ${res.status}`}` };
    }
    const json = (await res.json()) as any;
    if (!Array.isArray(json.abi) || json.abi.length === 0) {
      return { abi: null, source: null, error: "sourcify returned no abi" };
    }
    return { abi: json.abi, source: "sourcify" };
  } catch (e: any) {
    return { abi: null, source: null, error: `sourcify: ${e?.message ?? "fetch failed"}` };
  }
}

/** Fetch the verified ABI from Etherscan V2. Requires ETHERSCAN_API_KEY. */
export async function fetchAbiFromEtherscan(
  chainId: number,
  address: string,
  apiKey: string | undefined,
  timeoutMs = 15_000
): Promise<AbiFetchResult> {
  if (!apiKey) return { abi: null, source: null, error: "no ETHERSCAN_API_KEY" };

  const url = `https://api.etherscan.io/v2/api?chainid=${chainId}&module=contract&action=getabi&address=${address}&apikey=${apiKey}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { abi: null, source: null, error: `etherscan HTTP ${res.status}` };
    const json = (await res.json()) as any;
    if (json.status !== "1") {
      return { abi: null, source: null, error: `etherscan: ${json.result ?? json.message}` };
    }
    const abi = JSON.parse(json.result);
    if (!Array.isArray(abi)) return { abi: null, source: null, error: "etherscan returned a non-array" };
    return { abi, source: "etherscan" };
  } catch (e: any) {
    return { abi: null, source: null, error: `etherscan: ${e?.message ?? "fetch failed"}` };
  }
}

/**
 * Fetch the ABI, trying Sourcify first then Etherscan.
 * Returns the first success; error reports the last failure.
 */
export async function fetchAbi(
  chainId: number,
  address: string,
  opts: { etherscanKey?: string; timeoutMs?: number } = {}
): Promise<AbiFetchResult> {
  // One budget for BOTH sources. Handing the full timeoutMs to each spent it
  // twice: a 15 s Sourcify stall followed by a 15 s Etherscan stall cost 30 s
  // with no overall ceiling.
  const deadline = Date.now() + (opts.timeoutMs ?? 15000);
  const share = () => Math.max(500, deadline - Date.now());

  const sourcify = await fetchAbiFromSourcify(chainId, address, share());
  if (sourcify.abi) return sourcify;

  if (opts.etherscanKey) {
    const etherscan = await fetchAbiFromEtherscan(chainId, address, opts.etherscanKey, share());
    if (etherscan.abi) return etherscan;
    return { abi: null, source: null, error: `sourcify: ${sourcify.error}; etherscan: ${etherscan.error}` };
  }

  return { abi: null, source: null, error: sourcify.error ?? "no abi source available" };
}

// ── Mint-function derivation ────────────────────────────────────────────────

/**
 * Heuristic: does this function look like a mint?
 *
 * Deliberately broad — the cost of a false positive is one extra eth_call, while
 * the cost of a false negative is a mint we never find. Excludes view/pure
 * functions (they cannot mint) and obvious non-mints.
 */
export function looksLikeMint(name: string, stateMutability: string): boolean {
  if (stateMutability === "view" || stateMutability === "pure") return false;
  if (!/mint|claim|purchase|buy|publicsale|presale|whitelist|allowlist/i.test(name)) return false;
  // Exclude setters and config — they are not user-facing mints.
  if (/^set|^configure|^flip|^toggle|^withdraw|^pause|^unpause|^renounce|^transfer|^approve/i.test(name)) {
    return false;
  }
  // Exclude owner-only helpers. These are real mints but not callable by us, and
  // probing them wastes calls and produces misleading "exists" results.
  if (/^reserve|^edit|^admin|^owner|^team|^founder|^dao|^airdrop/i.test(name)) return false;
  return true;
}

export interface AbiMintCandidate {
  name: string;
  signature: string;
  selector: string;
  inputs: { name: string; type: string; internalType?: string }[];
  stateMutability: string;
  payable: boolean;
}

/**
 * Derive mint candidates from an ABI.
 *
 * Each candidate carries its real parameter names and types, which is what makes
 * argument synthesis possible: `mintMiladys(uint256 numberOfTokens)` tells us the
 * parameter is a token count, whereas a bare `uint256` does not.
 */
export function deriveMintCandidates(abi: any[]): AbiMintCandidate[] {
  const iface = new Interface(abi as any);
  const out: AbiMintCandidate[] = [];

  for (const fragment of iface.fragments) {
    if (fragment.type !== "function") continue;
    const fn = fragment as any;
    if (!looksLikeMint(fn.name, fn.stateMutability)) continue;

    const inputs = (fn.inputs ?? []).map((i: any) => ({
      name: i.name ?? "",
      type: i.type,
      internalType: i.internalType,
    }));

    out.push({
      name: fn.name,
      signature: fn.format("sighash"),
      selector: fn.selector,
      inputs,
      stateMutability: fn.stateMutability,
      payable: fn.payable,
    });
  }

  // Most specific first: functions with fewer parameters are more likely to be
  // the simple public mint, and are cheaper to probe.
  return out.sort((a, b) => a.inputs.length - b.inputs.length);
}

// ── Argument synthesis from ABI ─────────────────────────────────────────────

/** Coerce an operator-supplied string to the ABI type, or refuse it. */
function coerceExplicit(value: string, type: string): any | undefined {
  const v = value.trim();
  if (/^u?int\d*$/.test(type)) {
    try {
      const n = BigInt(v);
      if (n < 0n && type.startsWith("uint")) return undefined;
      return n;
    } catch (e) {
      swallow(e, "abi-mint.ts:coerceExplicit");
      return undefined;
    }
  }
  if (type === "address") return /^0x[0-9a-fA-F]{40}$/.test(v) ? v : undefined;
  if (type === "bool") return v === "true" ? true : v === "false" ? false : undefined;
  if (/^bytes\d*$/.test(type)) {
    if (!/^0x([0-9a-fA-F]{2})*$/.test(v)) return undefined;
    if (/^bytes\d+$/.test(type)) {
      const want = 2 * Number(type.slice(5));
      if (v.length - 2 !== want) return undefined;
    }
    return v;
  }
  if (type === "string") return value;
  if (/\[\]$/.test(type)) {
    // Comma-separated list of the element type.
    const elem = type.replace(/\[\]$/, "");
    const parts = v.split(",").map((x) => x.trim()).filter((x) => x.length > 0);
    if (!parts.length) return undefined;
    const out: any[] = [];
    for (const part of parts) {
      const c = coerceExplicit(part, elem);
      if (c === undefined) return undefined;
      out.push(c);
    }
    return out;
  }
  return undefined;
}

export interface SynthContext {
  to: string;
  amount: bigint;
  /** Optional off-chain data, keyed by role. */
  proof?: string[];
  signature?: string;
  /** Token id, when the contract exposes one. */
  tokenId?: bigint;
  /**
   * Values the operator supplied for parameters this tool cannot derive —
   * keyed by parameter name, exactly as the ABI spells it.
   *
   * Some mints take arguments that exist only off-chain: ScrapCage's
   * buy(termsId, count, maxTotal, oddsVersion, permit, expiry, signature) needs
   * a server-issued permit id and its signature. Without a way to hand those
   * over, such a call was always "unclassifiable parameter" — the tool could
   * describe it but never simulate it, so it could never fire it either.
   * Nothing here is invented: a value present in this map is used verbatim,
   * a value absent from it still refuses.
   */
  explicitArgs?: Record<string, string>;
}

export interface SynthResult {
  ok: boolean;
  args?: any[];
  reason?: string;
}

/**
 * Classify an ABI parameter by its name and type.
 *
 * This is the core of argument synthesis. Parameter NAMES are the signal:
 * `numberOfTokens` is a quantity, `to` is a recipient, `merkleProof` is a proof.
 * Types alone are ambiguous — `uint256` could be a quantity, a price, or an id.
 */
export type ParamRole =
  | "recipient"
  | "quantity"
  | "tokenId"
  | "proof"
  | "signature"
  | "data"
  | "unknown";

export function classifyParam(name: string, type: string): ParamRole {
  const n = name.toLowerCase().replace(/_/g, "");
  const t = type.toLowerCase();

  // Addresses: recipient unless the name says otherwise.
  if (t === "address") {
    if (/referr|fee|royalt|payable|payment|commission/i.test(n)) return "unknown";
    return "recipient";
  }

  // bytes32[] is almost always a merkle proof.
  if (t === "bytes32[]") return "proof";

  // bytes / bytes4 / string: signature or arbitrary data.
  if (t === "bytes" || t.startsWith("bytes")) {
    if (/sign|sig|signature/i.test(n)) return "signature";
    if (/proof|merkle/i.test(n)) return "proof";
    return "data";
  }
  if (t === "string") {
    if (/uri|tokenuri|metadata/i.test(n)) return "unknown";
    return "data";
  }

  // Array and tuple types are excluded first: `uint256[] ids` matched
  // /^u?int/, so it was classified "quantity", a scalar bigint was pushed for an
  // array parameter, ethers threw at encode time, and every ERC1155 batch
  // candidate was silently skipped.
  if (t.includes("[") || t.startsWith("tuple")) return "unknown";

  // uint / int: quantity, token id, or something we cannot know.
  if (/^u?int/.test(t)) {
    if (/proof|merkle|index|stage|round|phase|nonce|salt/i.test(n)) return "unknown";
    if (/tokenid|token_id|tokenids/i.test(n)) return "tokenId";
    if (/referr|fee|price|cost|amountpaid|value/i.test(n)) return "unknown";
    if (/number|quantity|qty|count|amount|num|supply|limit|max/i.test(n)) return "quantity";
    // A bare uint256 with no informative name: assume quantity. This is the
    // common case for `mint(uint256)`, and the simulation gate catches errors.
    return "quantity";
  }

  return "unknown";
}

/**
 * A type-correct zero value for a parameter we cannot derive, or undefined when
 * the type has no safe zero. "0x" is only valid for dynamic `bytes`; for a
 * `bytes32` it throws at encode time and the probe then reports a real mint as
 * "selector absent", and for a `string` it encodes the literal text "0x".
 */
function zeroValueFor(type: string): string | undefined {
  if (type === "bytes") return "0x";
  if (type === "string") return "";
  if (/^bytes\d+$/.test(type)) return "0x" + "00".repeat(Number(type.slice(5)));
  return undefined;
}

/**
 * Build calldata arguments from an ABI candidate and a synthesis context.
 *
 * Returns { ok: false, reason } when a parameter cannot be filled safely — the
 * caller must SKIP rather than guess. This is the guard that prevents encoding a
 * fabricated proof, a wrong price, or a referral address.
 */
export function synthFromAbi(
  candidate: AbiMintCandidate,
  ctx: SynthContext
): SynthResult {
  const args: any[] = [];

  const explicit = ctx.explicitArgs ?? {};
  const explicitFor = (name: string): string | undefined => {
    if (Object.prototype.hasOwnProperty.call(explicit, name)) return explicit[name];
    const key = Object.keys(explicit).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? explicit[key] : undefined;
  };

  for (const input of candidate.inputs) {
    // An operator-supplied value always wins: it is the only source for
    // permit-style arguments, and it lets a derived argument be overridden when
    // the operator knows better (a specific token id, a different recipient).
    const given = explicitFor(input.name);
    if (given !== undefined) {
      const coerced = coerceExplicit(given, input.type);
      if (coerced === undefined) {
        return { ok: false, reason: `supplied value for ${input.name} is not a ${input.type}: ${given}` };
      }
      args.push(coerced);
      continue;
    }
    const role = classifyParam(input.name, input.type);

    switch (role) {
      case "recipient":
        if (!ctx.to || /^0x0+$/.test(ctx.to)) return { ok: false, reason: "no recipient address" };
        args.push(ctx.to);
        break;

      case "quantity":
        // Refuse rather than substitute 1: the caller asked for a quantity and
        // inventing one mints the wrong amount.
        if (!(ctx.amount > 0n)) return { ok: false, reason: "no quantity supplied" };
        args.push(ctx.amount);
        break;

      case "tokenId":
        // Refuse rather than invent 0. An ERC1155 id the caller did not supply
        // was encoded as 0 and could mint a different token than intended;
        // proof and signature already refuse, so this guard now agrees with them.
        if (ctx.tokenId == null) return { ok: false, reason: "no token id supplied" };
        args.push(ctx.tokenId);
        break;

      case "proof":
        if (!ctx.proof || ctx.proof.length === 0) {
          return { ok: false, reason: `needs a merkle proof (${input.name})` };
        }
        args.push(ctx.proof);
        break;

      case "signature":
        if (!ctx.signature) {
          return { ok: false, reason: `needs a signature (${input.name})` };
        }
        args.push(ctx.signature);
        break;

      case "data": {
        const zero = zeroValueFor(input.type);
        if (zero === undefined) {
          return { ok: false, reason: `cannot synthesize a zero value for ${input.type} (${input.name})` };
        }
        args.push(zero);
        break;
      }

      case "unknown":
        // A parameter we cannot classify. Refuse rather than guess — a wrong
        // value here is a silent failure that costs gas to discover.
        return { ok: false, reason: `unclassifiable parameter ${input.name}:${input.type}` };
    }
  }

  return { ok: true, args };
}

// ── Probing ─────────────────────────────────────────────────────────────────

export interface ProbeResult {
  candidate: AbiMintCandidate;
  /** True when the call reverted WITH data — the selector exists. */
  exists: boolean;
  /** True when the call succeeded (would have minted, if broadcast). */
  wouldSucceed: boolean;
  error?: string;
  /**
   * True when the call reverted with NO data. That is ambiguous between
   * "selector absent" and "selector exists but reverted on state", so it must
   * not be reported as proof the selector is missing.
   */
  revertedWithoutData?: boolean;
  /**
   * Raw revert payload, when the node returned one. The generic decoder in
   * mint-generic only knows a handful of names; a caller holding the contract's
   * real ABI can decode this properly (e.g. AccessControlUnauthorizedAccount).
   */
  revertData?: string;
}

/**
 * Probe an ABI-derived candidate against the chain.
 *
 * Distinguishes:
 *   - exists: false            → selector absent, skip
 *   - exists: true, wouldSucceed: false → present but reverting (needs payment,
 *     proof, allowlist, or the sale is closed)
 *   - exists: true, wouldSucceed: true  → the mint would go through
 */
/**
 * Ask the contract what it charges for THIS calldata.
 *
 * A contract-wide price getter (readPriceFromAbi) can only answer for the one
 * function it was written for, and returns null for contracts that use another
 * name — which is how every row of a report ended up showing 0.0. The contract
 * will state the price itself if the call underpays: PressINK answers
 * WrongPayment(630000000000000, 620000000000000).
 *
 * Error names are not portable, so the evidence used is the shape plus a
 * consistency check: probe twice with different msg.value (0 and 1 wei). A
 * payment error reports how much arrived, so the second word tracks the value
 * sent while the first stays fixed. Anything else (a role check, an ERC-721
 * error) fails that test and is rejected — no name list to maintain.
 */
export async function readPaymentFromRevert(
  contract: string,
  provider: JsonRpcProvider,
  data: string,
  from: string,
  opts: { abi?: any[] } = {}
): Promise<{ price: bigint; error: string | null } | null> {
  const probe = async (value: bigint): Promise<string | null> => {
    try {
      await withRpcTimeout(
        callWithBalanceOverride(provider, { to: contract, from, data, value }),
        DEFAULT_READ_TIMEOUT_MS,
        `readPaymentFromRevert(${value})`
      );
      return null;
    } catch (e: any) {
      if (isIndeterminateRpcError(e)) return null;
      const raw = e?.data ?? e?.info?.error?.data ?? e?.error?.data;
      return typeof raw === "string" && raw.length >= 2 + 8 + 128 ? raw : null;
    }
  };

  const wordsOf = (raw: string): bigint[] | null => {
    const hex = raw.slice(2 + 8);
    if (hex.length < 128) return null;
    const out: bigint[] = [];
    for (let i = 0; i + 64 <= hex.length && out.length < 2; i += 64) {
      try {
        out.push(BigInt("0x" + hex.slice(i, i + 64)));
      } catch (e) {
        swallow(e, "abi-mint.ts:wordsOf");
        return null;
      }
    }
    return out.length === 2 ? out : null;
  };

  const zero = await probe(0n);
  if (!zero) return null;
  const one = await probe(1n);
  if (!one) return null;
  const a = wordsOf(zero);
  const b = wordsOf(one);
  if (!a || !b) return null;
  // Expected amount identical in both runs, "amount received" tracking what we
  // actually sent — that is a payment error and nothing else.
  if (a[0] !== b[0] || a[0] === 0n) return null;
  if (a[1] !== 0n || b[1] !== 1n) return null;

  let error: string | null = null;
  if (opts.abi?.length) {
    try {
      error = new Interface(opts.abi as any).parseError(zero)?.name ?? null;
    } catch (e) {
      swallow(e, "abi-mint.ts:wordsOf");
      error = null;
    }
  }
  return { price: a[0], error };
}

/**
 * eth_call with a temporary balance override.
 *
 * A payable probe from a wallet that holds nothing fails with OutOfFunds — which
 * carries no revert data, so a live mint reads as "UNKNOWN / selector absent".
 * Overriding the caller's balance for the simulation is the difference between
 * "cannot afford to find out" and an actual answer. Nodes that do not support the
 * override simply fall through to the plain call.
 */
export async function callWithBalanceOverride(
  provider: JsonRpcProvider,
  tx: { to: string; from: string; data: string; value: bigint }
): Promise<string> {
  const override = {
    [tx.from.toLowerCase()]: { balance: "0x" + (10n ** 22n).toString(16) },
  };
  return provider.send("eth_call", [
    { from: tx.from, to: tx.to, data: tx.data, value: "0x" + tx.value.toString(16) },
    "latest",
    override,
  ]);
}

export async function probeAbiCandidate(
  contract: string,
  provider: JsonRpcProvider,
  candidate: AbiMintCandidate,
  args: any[],
  from: string,
  value: bigint
): Promise<ProbeResult> {
  const iface = new Interface([`function ${candidate.signature}${candidate.payable ? " payable" : ""}`]);
  let data: string;
  try {
    data = iface.encodeFunctionData(candidate.name, args);
  } catch (e: any) {
    return { candidate, exists: false, wouldSucceed: false, error: `encode failed: ${e?.message}` };
  }

  /** Turn any thrown RPC error into a ProbeResult, honestly. */
  const failure = (e: any): ProbeResult => {
    // A timeout or transport failure is neither "exists" nor "absent".
    if (isIndeterminateRpcError(e)) {
      return {
        candidate, exists: false, wouldSucceed: false,
        error: `indeterminate: ${e?.shortMessage ?? e?.message ?? "rpc did not answer"}`,
        revertedWithoutData: true,
      };
    }
    // Revert data arrives in more than one shape depending on the provider;
    // reading only e.data / e.info.error.data reported an {error:{data}} revert
    // as "selector absent".
    const errData = e?.data ?? e?.info?.error?.data ?? e?.error?.data;
    if (errData && errData !== "0x") {
      // Decode named custom errors (e.g. WrongPhase()) instead of emitting
      // ethers' "execution reverted (unknown custom error)". The status and
      // scheduling logic both key off this string.
      // An unnamed custom error still names its selector, and that selector is the
      // only handle an operator has on a contract with no ABI: 0x589ed34b is
      // "Minting is not open yet" on a site whose own table says so. Reporting
      // ethers' "unknown custom error" threw that handle away.
      const rawSel =
        typeof errData === "string" && errData.startsWith("0x") && errData.length >= 10
          ? errData.slice(0, 10)
          : null;
      return {
        candidate, exists: true, wouldSucceed: false,
        error:
          decodeRevertData(errData) ??
          (rawSel ? `execution reverted (custom error ${rawSel})` : null) ??
          e?.reason ??
          e?.shortMessage ??
          "reverted",
        revertData: typeof errData === "string" ? errData : undefined,
      };
    }
    // No revert data: the selector may be absent OR the call may have reverted
    // on state (a bare require(false)). Flag the ambiguity rather than
    // declaring the selector missing.
    return {
      candidate, exists: false, wouldSucceed: false,
      error: e?.reason ?? e?.shortMessage ?? "reverted with no data",
      revertedWithoutData: true,
    };
  };

  // A payable probe needs spendable balance to mean anything: from an empty
  // wallet the node answers OutOfFunds with no revert data, and a live mint is
  // then reported as an unknown selector. Override the caller's balance for the
  // simulation only; nodes that reject overrides fall through to the plain call.
  if (value > 0n) {
    try {
      await withRpcTimeout(
        callWithBalanceOverride(provider, { to: contract, from, data, value }),
        DEFAULT_READ_TIMEOUT_MS,
        `probeAbiCandidate(${candidate.name}) [balance override]`
      );
      return { candidate, exists: true, wouldSucceed: true };
    } catch (e: any) {
      const errData = e?.data ?? e?.info?.error?.data ?? e?.error?.data;
      const msg = String(e?.shortMessage ?? e?.message ?? "");
      const overrideUnsupported = !errData && /state override|not supported|unsupported|invalid argument/i.test(msg);
      if (!overrideUnsupported) return failure(e);
    }
  }

  try {
    // Bounded: this loop probes every candidate sequentially, and ethers has no
    // provider timeout of its own.
    await withRpcTimeout(
      provider.call({ to: contract, from, data, value }),
      DEFAULT_READ_TIMEOUT_MS,
      `probeAbiCandidate(${candidate.name})`
    );
    return { candidate, exists: true, wouldSucceed: true };
  } catch (e: any) {
    return failure(e);
  }
}

// ── Price reading from ABI ──────────────────────────────────────────────────

/**
 * Find a price by reading the contract's own price getter.
 *
 * Prefers getters whose name mentions mint/price/cost/sale. Returns null when
 * none exists — a free mint is a legitimate outcome, but the caller should
 * confirm via simulation rather than assume.
 */
export async function readPriceFromAbi(
  contract: string,
  provider: JsonRpcProvider,
  abi: any[],
  amount: bigint = 1n
): Promise<{ price: bigint; getter: string } | null> {
  const iface = new Interface(abi as any);
  const getters = iface.fragments.filter(
    (f) =>
      f.type === "function" &&
      ((f as any).stateMutability === "view" || (f as any).stateMutability === "pure")
  ) as any[];
  // A price getter has to be asked for by name, because a name-only match on
  // "mint" also catches LIMITS. On ScrapCage's packs contract this read
  // MAX_MINT() = 50 as the mint price (0.00000000000000005 ETH) while the real
  // price was priceOf(1) = 6470412003285672 wei.
  //
  // The rules now live in price-readers.ts so this path and the no-ABI probe
  // agree. Sharing them also fixed a bug here: the old LIMIT regex rejected any
  // name containing "total", which threw away `totalPrice(uint256)` — the very
  // batch quote this function exists to read.
  const ranked = getters
    .map((g) => ({
      g,
      score: priceNameScore(g.name, g.inputs?.length ?? 0),
    }))
    .filter((e) => e.score !== null)
    .filter((e) => /^u?int/.test(e.g.outputs?.[0]?.type ?? ""))
    .filter((e) => (e.g.inputs?.length ?? 0) <= 2)
    .filter((e) => e.g.inputs.every((i: any) => /^u?int/.test(i.type)));
  const viewGetters = ranked.sort((a, b) => (a.score! - b.score!) || a.g.name.length - b.g.name.length).map((e) => e.g);

  for (const g of viewGetters) {
    try {
      // (id, quantity): 1 is the conventional first pack/terms id. The label
      // records which arguments were used, so the number is never mistaken for
      // something the contract stated about a specific id it was not asked about.
      const args =
        g.inputs.length === 2 ? [1n, amount] : g.inputs.length === 1 ? [amount] : [];
      const data = iface.encodeFunctionData(g.name, args);
      const raw = await withRpcTimeout(
        provider.call({ to: contract, data }),
        DEFAULT_READ_TIMEOUT_MS,
        `readPriceFromAbi(${g.name})`
      );
      const decoded = iface.decodeFunctionResult(g.name, raw);
      const v = decoded[0];
      if (typeof v === "bigint") {
        // A getter that takes no quantity returns a PER-UNIT price; one that
        // takes uint256 (e.g. totalPrice(uint256)) returns the total. Using the
        // per-unit value as msg.value underpaid by `amount ×`, so scale it.
        // Arity decides what the answer means. A (id, quantity) quote is
        // already the batch total; a zero-arg or one-arg getter is asked with 1
        // and therefore answers per unit, so it is scaled by `amount`.
        // totalPrice(1) is the unit price, priceOf(1) is the price of pack 1 —
        // scaling is correct for both readings.
        const label =
          g.inputs.length === 2 ? `${g.name}(1,${amount})` : g.inputs.length === 1 ? `${g.name}(1)` : g.name;
        return { price: g.inputs.length === 2 ? v : v * amount, getter: label };
      }
    } catch (e) {
      swallow(e, "abi-mint.ts:exists");
      continue;
    }
  }
  return null;
}
