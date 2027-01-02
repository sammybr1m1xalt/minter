// ── Full contract selector report (`--selectors <ca> --chain <key>`) ──────────
//
// This enumerates EVERY function the contract actually dispatches, from bytecode
// (the ground truth), and reconciles it against the published ABI:
//   1. dispatch table — the sorted run of real PUSH4 immediates in the runtime
//      code of the contract or, for a proxy, its EIP-1967 implementation. Only a
//      sorted run is the table: bare PUSH4 constants elsewhere in the code are
//      custom-error selectors (InvalidPermit, Panic, ...) and jump-dest data, and
//      reporting those as functions is how a selector report grows phantoms.
//   2. published ABI (Sourcify / Etherscan V2) — exact names for selectors that
//      are dispatched, AND a third bucket for ABI functions whose selector is
//      absent from the table (a stale ABI publishes signatures the chain rejects).
// Rows are therefore bucketed: matched / deployed-but-unnamed /
// published-but-not-dispatched. Nothing is signed or broadcast.

import chalk from "chalk";
import { ErrorFragment, FunctionFragment, Interface, id } from "ethers";
import type { ChainProfile } from "./chains";
import { firstAnsweringUrl, resolveRpcsForChain } from "./rpc-resolver";
import { minimalProxyTarget } from "./proxy-code";
import { fetchAbi } from "./abi-mint";
import { swallow } from "./swallow";

const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
const IMPL_SELECTOR = "0x5c60da1b"; // implementation()
const CALL_TIMEOUT_MS = Math.min(10_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));

/**
 * Standard ERC / Ownable / proxy function signatures, hashed at runtime (never
 * hardcoded selector hex). Used ONLY to label bytecode candidates when no
 * verified ABI exists; every label still says its provenance.
 */
const STANDARD_SIGNATURES = [
  "name()", "symbol()", "decimals()", "totalSupply()", "balanceOf(address)",
  "allowance(address,address)", "approve(address,uint256)", "transfer(address,uint256)",
  "transferFrom(address,address,uint256)", "ownerOf(uint256)", "getApproved(uint256)",
  "setApprovalForAll(address,bool)", "isApprovedForAll(address,address)",
  "safeTransferFrom(address,address,uint256)",
  "safeTransferFrom(address,address,uint256,bytes)", "tokenURI(uint256)",
  "supportsInterface(bytes4)", "mint(address,uint256)", "mint(uint256)", "mint()",
  "burn(uint256)", "pause()", "unpause()", "paused()", "owner()",
  "transferOwnership(address)", "renounceOwnership()", "implementation()",
  "upgradeTo(address)", "upgradeToAndCall(address,bytes)", "balanceOf(address,uint256)",
];
const STANDARD_BY_SELECTOR = new Map(
  STANDARD_SIGNATURES.map((sig) => [id(sig).slice(0, 10).toLowerCase(), sig])
);

export interface SelectorRow {
  selector: string;
  signature: string | null;
  source: "verified-abi" | "bytecode-push4";
  probe:
    | "verified-abi" | "revert-data" | "ok" | "empty-revert" | "no-response"
    | "not-dispatched" | "untestable";
  /** Functions and custom errors are both selector-shaped; never conflate them. */
  kind: "function" | "error" | "unknown";
  bucket: "matched" | "deployed-unnamed" | "published-not-dispatched";
  errorName?: string;
  labelNote?: string;
}

export interface SelectorReport {
  address: string;
  implementation: string | null;
  abiSource: string | null;
  coverage: string;
  /** Entries in the dispatch table — the honest count of callable functions. */
  dispatchTableSize: number;
  /**
   * Every distinct PUSH4 constant in the scanned code, whether or not the
   * sorted-run heuristic kept it. A compiler that does not lay the dispatcher out
   * as one ascending run hides real functions from `rows`; this is where they can
   * still be found, and why a catalog selector present here is worth naming.
   */
  bytecodeSelectors: string[];
  /** Table entries named by the published ABI. */
  matched: number;
  /** Table entries the chain dispatches but the ABI does not name. */
  deployedUnnamed: number;
  /**
   * Of `deployedUnnamed`, how many still have a name — from the standard-signature
   * catalog, not an ABI. Without this the report could say "0 named" over a table
   * whose rows read `approve(address,uint256)` and `totalSupply()`.
   */
  namedBySignature: number;
  /** Dispatched entries with no name from any source — the honest "unknown" count. */
  unknownName: number;
  /** Entries that answered a zero-argument call, i.e. proven live on the chain. */
  answered: number;
  /** Published ABI functions whose selector the contract does not dispatch. */
  publishedNotDispatched: number;
  rows: SelectorRow[];
  notes: string[];
}

interface RpcReply {
  ok: boolean;
  result?: string;
  error?: { message?: string; data?: string };
}

async function rpcRaw(
  url: string, method: string, params: unknown[], timeoutMs: number
): Promise<RpcReply> {
  try {
    const res = await fetch(
      url.startsWith("wss://") ? `https://${url.slice(5)}`
        : url.startsWith("ws://") ? `http://${url.slice(4)}` : url,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      }
    );
    if (!res.ok) return { ok: false, error: { message: `HTTP ${res.status}` } };
    const j: any = await res.json();
    if (j?.error) return { ok: false, error: { message: j.error.message, data: j.error.data } };
    return { ok: true, result: j?.result };
  } catch (e: any) {
    return { ok: false, error: { message: e?.message ?? "rpc failed" } };
  }
}

export interface Push4Hit {
  /** Byte offset of the PUSH4 opcode in the runtime code. */
  at: number;
  selector: string;
}

/**
 * Walk EVM opcodes and collect real PUSH4 immediates.
 *
 * A byte-level scan for `63` is wrong: it also matches bytes inside the payload
 * of PUSH5..PUSH32, and it cannot tell the dispatch table apart from the custom
 * error selectors a reverting path pushes. On a real 16.5 KB implementation the
 * naive scan reported 86 "selectors" for 44 functions; this walk reports 44 plus
 * the error constants, which `dispatchTable` then separates.
 */
export function walkPush4(code: string): Push4Hit[] {
  const hex = code.startsWith("0x") ? code.slice(2) : code;
  const hits: Push4Hit[] = [];
  for (let i = 0; i + 10 <= hex.length; i += 2) {
    const op = parseInt(hex.slice(i, i + 2), 16);
    if (Number.isNaN(op)) break;
    if (op === 0x63) {
      hits.push({ at: i / 2, selector: "0x" + hex.slice(i + 2, i + 10) });
      i += 8; // skip the 4-byte immediate
    } else if (op >= 0x60 && op <= 0x7f) {
      i += (op - 0x5f) * 2; // skip PUSHn payload
    }
  }
  return hits;
}

/**
 * The dispatch table is the longest strictly-increasing run of PUSH4 immediates:
 * solc sorts selectors ascending so the dispatcher can binary-search them.
 * Error selectors live outside that run and are therefore never counted as
 * functions.
 */
export function dispatchTable(hits: Push4Hit[]): Push4Hit[] {
  let best: Push4Hit[] = [];
  let cur: Push4Hit[] = [];
  for (const hit of hits) {
    const prev = cur[cur.length - 1];
    if (!prev || BigInt(hit.selector) > BigInt(prev.selector)) {
      cur.push(hit);
    } else {
      if (cur.length > best.length) best = cur;
      cur = [hit];
    }
  }
  return cur.length > best.length ? cur : best;
}

/**
 * Narrow a selector list to the ones whose constant really appears in the code.
 *
 * Needed because the sorted-run heuristic is not universal: solc's layout differs
 * per compiler version and optimisation settings, and a 23 KB ERC-721 on Ink mainnet
 * produced an ascending run of only 4 while all 64 of its ABI functions were
 * present as PUSH4 constants. When names exist, presence is the honest test.
 */
export function presentSelectors(hits: Push4Hit[], selectors: Iterable<string>): string[] {
  const present = new Set(hits.map((h) => h.selector.toLowerCase()));
  return [...selectors].map((s) => s.toLowerCase()).filter((s) => present.has(s)).sort();
}

/** Back-compat helper: unique sorted PUSH4 list from one or more code blobs. */
export function extractPush4(code: string): string[] {
  return [...new Set(walkPush4(code).map((h) => h.selector))].sort();
}

async function firstAnswer(
  urls: string[], method: string, params: unknown[], isGood: (r: RpcReply) => boolean
): Promise<{ reply: RpcReply; url: string } | null> {
  for (const url of urls.slice(0, 4)) {
    const reply = await rpcRaw(url, method, params, CALL_TIMEOUT_MS);
    if (isGood(reply)) return { reply, url };
  }
  return null;
}

export async function inspectAllSelectors(
  address: string,
  chain: ChainProfile,
  opts: {
    rpc?: string[]; apiKey?: string; timeoutMs?: number;
    /** ABI supplied by the caller (--abi-file / --abi-url). Wins over explorer lookups. */
    abi?: any[];
    /** Provenance label for the supplied ABI, shown in the report. */
    abiLabel?: string;
  } = {}
): Promise<SelectorReport> {
  const lower = address.toLowerCase();
  let urls = resolveRpcsForChain(chain.key, opts.rpc ?? []).urls;
  if (!urls.length) throw new Error(`No RPC endpoints for ${chain.name}.`);
  // Prefer an endpoint that can actually serve reads over one that merely knows the
  // chain id — see firstAnsweringUrl.
  const healthy = await firstAnsweringUrl(urls, chain.chainId);
  if (healthy) urls = [healthy, ...urls.filter((u) => u !== healthy)];
  // Verify at least one endpoint serves this chain before reporting selectors.
  const chainCheck = await firstAnswer(
    urls, "eth_chainId", [],
    (r) => r.ok && typeof r.result === "string" && Number(BigInt(r.result)) === chain.chainId
  );
  if (!chainCheck) throw new Error(`No RPC served ${chain.name} (chain id ${chain.chainId}).`);
  urls = [chainCheck.url, ...urls.filter((u) => u !== chainCheck.url)];

  const notes: string[] = [];
  // A supplied ABI is authoritative: it is usually published by the site that
  // owns the contract, which is the only source for an unverified deployment.
  const supplied = Array.isArray(opts.abi) && opts.abi.length ? opts.abi : null;
  const got = supplied
    ? { abi: supplied, source: opts.abiLabel ?? "supplied" }
    : await fetchAbi(chain.chainId, lower, {
        etherscanKey: opts.apiKey, timeoutMs: opts.timeoutMs ?? 8000,
      });
  const abi = got.abi ?? [];
  const iface = abi.length ? new Interface(abi) : null;
  if (supplied) notes.push(`ABI supplied by caller (${opts.abiLabel ?? "supplied"}) — names come from that payload`);
  const sigBySel = new Map<string, string>();
  const errorBySel = new Map<string, string>();
  if (iface) {
    for (const frag of iface.fragments) {
      if (frag.type === "function") {
        const fn = frag as FunctionFragment;
        sigBySel.set(fn.selector.toLowerCase(), fn.format("sighash"));
      } else if (frag.type === "error") {
        // Custom errors are selector-shaped constants too. Keeping them in a
        // separate map is what stops them being reported as callable functions.
        const er = frag as ErrorFragment;
        errorBySel.set(er.selector.toLowerCase(), er.format("sighash"));
      }
    }
  }

  const codeRes = await firstAnswer(urls, "eth_getCode", [lower, "latest"],
    (r) => r.ok && typeof r.result === "string" && r.result.length > 2);
  const code = codeRes?.reply.result ?? "0x";
  if (!codeRes) notes.push("bytecode unreadable — only verified ABI selectors reported");

  // A clone is a proxy too — a 45-byte stub whose implementation is in its own
  // bytecode. Without this, a clone reports "0 dispatcheable selectors" and a
  // collection minted through a clone factory looks like an empty contract.
  let implementation: string | null = null;
  let implCode = "";
  const clone = minimalProxyTarget(code);
  if (clone) {
    const cloneCodeRes = await firstAnswer(urls, "eth_getCode", [clone.implementation, "latest"],
      (r) => r.ok && typeof r.result === "string" && r.result.length > 2);
    if (cloneCodeRes?.reply.result) {
      implementation = clone.implementation;
      implCode = cloneCodeRes.reply.result;
      notes.push(`EIP-1167 minimal proxy → implementation ${clone.implementation} (bytecode scanned)`);
    } else {
      notes.push(`EIP-1167 minimal proxy → ${clone.implementation}, but its code is unreadable`);
    }
  }

  // Follow EIP-1967 implementation / beacon when the address is a proxy.
  const slotAnswer = implementation ? null : await firstAnswer(urls, "eth_getStorageAt", [lower, IMPL_SLOT, "latest"],
    (r) => r.ok && typeof r.result === "string");
  const implWord = slotAnswer?.reply.result;
  if (implWord && /^0x[0-9a-fA-F]{64}$/.test(implWord)) {
    const candidate = "0x" + implWord.slice(-40).toLowerCase();
    if (candidate !== "0x" + "0".repeat(40) && candidate !== lower) {
      const implCodeRes = await firstAnswer(urls, "eth_getCode", [candidate, "latest"],
        (r) => r.ok && typeof r.result === "string" && r.result.length > 2);
      if (implCodeRes?.reply.result) {
        implementation = candidate;
        implCode = implCodeRes.reply.result;
      }
    }
  }
  if (!implementation) {
    const beaconAnswer = await firstAnswer(urls, "eth_getStorageAt", [lower, BEACON_SLOT, "latest"],
      (r) => r.ok && typeof r.result === "string");
    const beaconWord = beaconAnswer?.reply.result;
    if (beaconWord && /^0x[0-9a-fA-F]{64}$/.test(beaconWord)) {
      const beacon = "0x" + beaconWord.slice(-40).toLowerCase();
      if (beacon !== "0x" + "0".repeat(40)) {
        const call = await firstAnswer(urls, "eth_call",
          [{ to: beacon, data: IMPL_SELECTOR }, "latest"],
          (r) => r.ok && typeof r.result === "string" && r.result.length >= 66);
        if (call?.reply.result) {
          const candidate = "0x" + call.reply.result.slice(-40).toLowerCase();
          if (candidate !== "0x" + "0".repeat(40) && candidate !== lower) {
            const implCodeRes = await firstAnswer(urls, "eth_getCode", [candidate, "latest"],
              (r) => r.ok && typeof r.result === "string" && r.result.length > 2);
            if (implCodeRes?.reply.result) {
              implementation = candidate;
              implCode = implCodeRes.reply.result;
              notes.push(`EIP-1967 beacon ${beacon} → implementation ${candidate}`);
            }
          }
        }
      }
    }
  }
  if (implementation) notes.push(`EIP-1967 proxy → implementation ${implementation} (bytecode scanned)`);

  // The implementation's dispatch table is the ground truth: a proxy has no table
  // of its own (its 130 bytes are fallback + admin slots), so scanning it alone
  // reports nothing.
  const scannedCode = implCode || code;
  const hits = scannedCode ? walkPush4(scannedCode) : [];
  const ascending = dispatchTable(hits).filter(
    (h) => h.selector !== "0xffffffff" && h.selector !== "0x00000000"
  );

  // Two sources of truth, used honestly:
  //   * names available → every named selector whose constant exists in the code;
  //   * no names → the sorted-run heuristic, which is exact for the common solc
  //     layout but not for every compiler version (measured: a 23 KB Ink ERC-721
  //     yields a 4-entry run while all 64 of its functions are present).
  let table: { selector: string; at: number }[];
  if (sigBySel.size) {
    table = presentSelectors(hits, sigBySel.keys()).map((selector) => ({ selector, at: -1 }));
    notes.push(
      `names from ABI (${sigBySel.size} functions): ${table.length} selector constant(s) present in the code` +
      (ascending.length ? ` · bytecode sorted-run heuristic found ${ascending.length}` : "")
    );
  } else {
    table = ascending.map((h) => ({ selector: h.selector, at: h.at }));
    if (table.length) {
      notes.push(
        `dispatch table (bytecode heuristic): ${table.length} entr${table.length === 1 ? "y" : "ies"} between byte ` +
        `${table[0].at} and ${table[table.length - 1].at}`
      );
    } else if (scannedCode) {
      notes.push("no sorted PUSH4 run found and no ABI names — supply --abi-file / --abi-from-site for a full report");
    }
  }
  const dispatched = new Set(table.map((h) => h.selector));

  const rows: SelectorRow[] = [];
  const toProbe: string[] = [];
  for (const hit of table) {
    const sel = hit.selector;
    const sig = sigBySel.get(sel);
    const errSig = errorBySel.get(sel);
    if (sig) {
      rows.push({
        selector: sel, signature: sig, source: "verified-abi", probe: "verified-abi",
        kind: "function", bucket: "matched",
      });
    } else if (errSig) {
      // A selector inside the table that the ABI only declares as an error: report
      // it, but never as a function.
      rows.push({
        selector: sel, signature: null, source: "verified-abi", probe: "verified-abi",
        kind: "error", bucket: "matched", errorName: errSig,
        labelNote: "declared as an error in the ABI yet present in the dispatch table",
      });
    } else if (scannedCode) {
      toProbe.push(sel);
    } else {
      rows.push({
        selector: sel, signature: null, source: "bytecode-push4", probe: "no-response",
        kind: "unknown", bucket: "deployed-unnamed", labelNote: "bytecode unreadable — name unknown",
      });
    }
  }

  // Third bucket: the published ABI claims these, the chain does not dispatch them.
  // A stale ABI (tuple component types drift, selectors move) produces exactly this.
  const notDispatched = [...sigBySel.entries()].filter(([sel]) => !dispatched.has(sel));
  for (const [sel, sig] of notDispatched) {
    rows.push({
      selector: sel, signature: sig, source: "verified-abi", probe: "not-dispatched",
      kind: "function", bucket: "published-not-dispatched",
      labelNote: "published in the ABI but absent from the deployed dispatch table",
    });
  }
  if (notDispatched.length) {
    notes.push(
      `${notDispatched.length} ABI function(s) are NOT dispatched by this contract — the published ` +
      `ABI is stale for those signatures; calling them would hit the fallback`
    );
  }
  const labelCandidate = (sel: string): { signature: string | null; labelNote: string } => {
    const standard = STANDARD_BY_SELECTOR.get(sel);
    return standard
      ? { signature: standard, labelNote: "standard interface signature (no verified ABI)" }
      : { signature: null, labelNote: "" };
  };

  // Zero-filled calldata probe distinguishes a selector that reverts with data
  // (custom error / reason — the function exists) from an empty revert (usually
  // no such function). A contract with a catch-all fallback can still behave
  // differently; this is reported honestly as a probe result, not a proof.
  // A catch-all fallback answers every selector, so one positive probe proves
  // nothing. Probe a selector that cannot possibly exist first; if that answers,
  // every per-selector result below is untestable and is reported as such.
  const controlSelector = id("arena-selector-probe-control").slice(0, 10).toLowerCase();
  let fallbackDetected = false;
  for (const url of urls.slice(0, 3)) {
    const r = await rpcRaw(url, "eth_call",
      [{ to: lower, data: controlSelector + "0".repeat(128) }, "latest"], CALL_TIMEOUT_MS);
    if (r.ok || (r.error?.data && r.error.data !== "0x")) { fallbackDetected = true; break; }
  }
  if (fallbackDetected) {
    notes.push(
      `control selector ${controlSelector} was answered too — the contract has a catch-all fallback ` +
      `or a global revert, so probes below cannot prove a selector exists`
    );
  }

  const probeOne = async (sel: string): Promise<SelectorRow> => {
    const data = sel + "0".repeat(128);
    const { signature, labelNote } = labelCandidate(sel);
    const base = {
      selector: sel, signature, source: "bytecode-push4" as const,
      kind: "unknown" as const, bucket: "deployed-unnamed" as const,
    };
    if (fallbackDetected) {
      return { ...base, probe: "untestable", labelNote: labelNote || "fallback answers every selector" };
    }
    let lastError = "";
    let sawEmptyRevert = false;
    for (const url of urls.slice(0, 3)) {
      const r = await rpcRaw(url, "eth_call", [{ to: lower, data }, "latest"], CALL_TIMEOUT_MS);
      if (r.ok && typeof r.result === "string") {
        return { ...base, probe: "ok", labelNote };
      }
      const errData = r.error?.data;
      if (errData && errData !== "0x") {
        let errorName: string | undefined;
        try { errorName = iface?.parseError(errData)?.name; } catch (e) { swallow(e, "selector-inspect.ts:probeOne");}
        return { ...base, probe: "revert-data", errorName, labelNote };
      }
      if (!r.ok) {
        lastError = r.error?.message ?? "";
        if (/revert/i.test(lastError)) sawEmptyRevert = true;
      }
    }
    return { ...base, probe: sawEmptyRevert ? "empty-revert" : "no-response", labelNote };
  };
  // Bounded concurrency preserves deterministic row order.
  const batchSize = 10;
  for (let i = 0; i < toProbe.length; i += batchSize) {
    const batch = await Promise.all(toProbe.slice(i, i + batchSize).map(probeOne));
    rows.push(...batch);
  }

  const rank: Record<SelectorRow["probe"], number> = {
    "verified-abi": 0, "revert-data": 1, ok: 2, "empty-revert": 3,
    "not-dispatched": 4, untestable: 5, "no-response": 6,
  };
  rows.sort((a, b) =>
    a.bucket.localeCompare(b.bucket) || rank[a.probe] - rank[b.probe] ||
    a.selector.localeCompare(b.selector)
  );

  const matched = rows.filter((r) => r.bucket === "matched" && r.kind === "function").length;
  const deployedUnnamed = rows.filter((r) => r.bucket === "deployed-unnamed").length;
  const unnamedRows = rows.filter((r) => r.bucket === "deployed-unnamed" && r.kind !== "error");
  const namedBySignature = unnamedRows.filter((r) => Boolean(r.signature)).length;
  const unknownName = unnamedRows.length - namedBySignature;
  const answered = rows.filter((r) => r.probe === "ok").length;
  const publishedNotDispatched = rows.filter((r) => r.bucket === "published-not-dispatched").length;
  const coverage = `ABI ${abi.length ? got.source ?? "verified" : "none"} · code ` +
    `${(code.length - 2) / 2}${implementation ? ` + impl ${(implCode.length - 2) / 2}` : ""} bytes · ` +
    `dispatch table ${table.length} · ${matched} named by ABI · ` +
    `${namedBySignature} by standard signature · ${unknownName} unknown · ` +
    `${answered} answered${publishedNotDispatched ? ` · ABI-not-dispatched ${publishedNotDispatched}` : ""}`;
  return {
    address: lower, implementation, abiSource: got.source, coverage,
    dispatchTableSize: table.length, matched, deployedUnnamed,
    bytecodeSelectors: [...new Set(hits.map((h) => h.selector.toLowerCase()))].sort(),
    namedBySignature, unknownName, answered, publishedNotDispatched,
    rows, notes,
  };
}

/**
 * Selectors the contract actually dispatches, derived from a finished report.
 * Feeds --mints so a catalog entry the contract does not implement is called
 * out instead of being probed and reported as an unknown stage.
 */
export function dispatchedSelectors(report: SelectorReport): Set<string> {
  return new Set(
    report.rows
      .filter((r) => r.bucket !== "published-not-dispatched")
      .map((r) => r.selector.toLowerCase())
  );
}

export function printSelectorReport(report: SelectorReport, chain: ChainProfile): void {
  console.log(chalk.bold.white(`\nAll selectors on ${chain.name} (${chain.key}) · ${report.address}`));
  console.log(chalk.gray(`  ${report.coverage}`));
  for (const n of report.notes) console.log(chalk.gray(`  ${n}`));
  console.log(chalk.gray("  # | selector   | function | bucket | source | probe | note"));
  report.rows.forEach((r, i) => {
    const sig = r.signature ?? "unknown";
    const note = r.kind === "error" ? `custom error ${r.errorName ?? ""}`.trim() :
      r.probe === "empty-revert"
        // These rows come FROM the dispatch table, so existence is proven; an
        // empty revert just means the zero-arg call failed to decode.
        ? "dispatched; reverts without data on a zero-arg call (expected with parameters)"
        : r.probe === "no-response" ? "rpc did not answer"
          : r.probe === "untestable" ? "fallback answers every selector — unprovable"
            : r.probe === "not-dispatched" ? "ABI says it exists; the chain does not dispatch it"
              : r.probe === "ok" ? `call succeeded with zero args${r.labelNote ? ` · ${r.labelNote}` : ""}`
                : r.probe === "verified-abi" ? "exact from verified ABI"
                  : r.labelNote ?? "";
    console.log(
      `  ${String(i + 1).padStart(3)} | ${r.selector} | ${sig.slice(0, 56).padEnd(56)} | ` +
      `${r.bucket.padEnd(24)} | ${r.source.padEnd(14)} | ${r.probe.padEnd(13)} | ${note}`
    );
  });
  // Three kinds of name, counted separately: an ABI names a function, the standard
  // catalog names a signature, and the rest are unknown. One "named" total over both
  // sources is what let the report say "0 named" over rows reading approve(address,
  // uint256) — the number has to add up to what the table above shows.
  console.log(chalk.gray(
    `\n  ${report.dispatchTableSize} dispatcheable selector(s): ` +
    `${report.matched} named by an ABI, ${report.namedBySignature} by standard signature, ` +
    `${report.unknownName} unknown · ${report.answered} answered a zero-arg call` +
    (report.publishedNotDispatched
      ? ` · ${report.publishedNotDispatched} ABI function(s) the chain does NOT dispatch`
      : "") +
    ".\n  The dispatch table is the ground truth; the ABI only supplies names. Read-only —\n" +
    "  nothing was signed or broadcast. For a mint-targetable subset use --mints.\n"
  ));
  return;
}

export async function runSelectorCli(args: string[]): Promise<number> {
  let address = "";
  let chainKey: string | null = null;
  const rpc: string[] = [];
  let apiKey: string | undefined;
  let abiFile: string | undefined;
  let abiUrl: string | undefined;
  let abiContract: string | undefined;
  let abiFromSite: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const val = (flag: string): string => {
      const v = args[++i];
      if (!v || v.startsWith("-")) throw new Error(`${flag} requires a value.`);
      return v;
    };
    if (a === "--chain") chainKey = val(a).toLowerCase();
    else if (a === "--abi-file") abiFile = val(a);
    else if (a === "--abi-url") abiUrl = val(a);
    else if (a === "--abi-contract") abiContract = val(a);
    else if (a === "--abi-from-site") abiFromSite = val(a);
    else if (a === "--rpc") rpc.push(val(a));
    else if (a === "--etherscan-key") apiKey = val(a);
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: minter --selectors <ca> --chain <key> [--rpc <url>] [--etherscan-key <key>]\n" +
        "       [--abi-file <path> | --abi-url <url> | --abi-from-site <origin>] [--abi-contract <name>]"
      );
      return 0;
    } else if (!a.startsWith("-") && !address) address = a;
    else throw new Error(`Unknown --selectors option: ${a}`);
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error("--selectors requires a contract address (0x + 40 hex).");
  }
  chainKey ??= process.env.CHAIN?.trim().toLowerCase() || null;
  if (!chainKey) throw new Error("--selectors requires --chain <key>.");
  const chain = (await import("./chains")).resolveChain(chainKey);
  if (!chain) throw new Error(`Unknown chain "${chainKey}".`);
  let supplied: { abi: any[]; label: string } | null = null;
  if (abiFile || abiUrl) {
    const { loadSuppliedAbi } = await import("./abi-source");
    supplied = await loadSuppliedAbi({ file: abiFile, url: abiUrl, contract: abiContract });
    console.log(chalk.gray(`  ABI: ${supplied.label} (${supplied.abi.length} fragments)`));
  } else if (abiFromSite) {
    const { resolveSiteAbi } = await import("./abi-source");
    supplied = await resolveSiteAbi(abiFromSite, address);
    console.log(chalk.gray(`  ABI: ${supplied.label} (${supplied.abi.length} fragments)`));
  }
  const report = await inspectAllSelectors(address, chain, {
    rpc, apiKey: apiKey ?? process.env.ETHERSCAN_API_KEY,
    abi: supplied?.abi, abiLabel: supplied?.label,
  });
  printSelectorReport(report, chain);
  return report.dispatchTableSize || report.publishedNotDispatched ? 0 : 1;
}
