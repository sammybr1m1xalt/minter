// ── Full contract selector report (`--selectors <ca> --chain <key>`) ──────────
//
// Unlike --mints (which reports only the mint-focused catalog), this enumerates
// EVERY function selector the contract exposes, from two honest sources:
//   1. verified ABI (Sourcify / Etherscan V2) — exact function signatures;
//   2. bytecode PUSH4 constants on the contract and its EIP-1967 implementation
//      (for proxies) — candidates, probed with zero-filled calldata so we can
//      report whether the contract answered with revert data or an empty revert.
// Nothing is signed or broadcast; read-only eth_call probes only.

import chalk from "chalk";
import { FunctionFragment, Interface, id } from "ethers";
import type { ChainProfile } from "./chains";
import { resolveRpcsForChain } from "./rpc-resolver";
import { fetchAbi } from "./abi-mint";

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
  probe: "verified-abi" | "revert-data" | "ok" | "empty-revert" | "no-response";
  errorName?: string;
  labelNote?: string;
}

export interface SelectorReport {
  address: string;
  implementation: string | null;
  abiSource: string | null;
  coverage: string;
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

/** Extract PUSH4 immediate values (4-byte selector-shaped constants) from bytecode. */
export function extractPush4(code: string): string[] {
  const hex = code.slice(2).toLowerCase();
  const found = new Set<string>();
  for (let i = 0; i + 10 <= hex.length; i += 2) {
    if (hex.slice(i, i + 2) !== "63") continue;
    const sel = "0x" + hex.slice(i + 2, i + 10);
    if (sel === "0xffffffff" || sel === "0x00000000") continue;
    found.add(sel);
  }
  return [...found].sort();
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
  opts: { rpc?: string[]; apiKey?: string; timeoutMs?: number } = {}
): Promise<SelectorReport> {
  const lower = address.toLowerCase();
  let urls = resolveRpcsForChain(chain.key, opts.rpc ?? []).urls;
  if (!urls.length) throw new Error(`No RPC endpoints for ${chain.name}.`);
  // Verify at least one endpoint serves this chain before reporting selectors.
  const chainCheck = await firstAnswer(
    urls, "eth_chainId", [],
    (r) => r.ok && typeof r.result === "string" && Number(BigInt(r.result)) === chain.chainId
  );
  if (!chainCheck) throw new Error(`No RPC served ${chain.name} (chain id ${chain.chainId}).`);
  urls = [chainCheck.url, ...urls.filter((u) => u !== chainCheck.url)];

  const notes: string[] = [];
  const got = await fetchAbi(chain.chainId, lower, {
    etherscanKey: opts.apiKey, timeoutMs: opts.timeoutMs ?? 8000,
  });
  const abi = got.abi ?? [];
  const iface = abi.length ? new Interface(abi) : null;
  const sigBySel = new Map<string, string>();
  if (iface) {
    for (const frag of iface.fragments) {
      if (frag.type === "function") {
        const fn = frag as FunctionFragment;
        sigBySel.set(fn.selector.toLowerCase(), fn.format("sighash"));
      }
    }
  }

  const codeRes = await firstAnswer(urls, "eth_getCode", [lower, "latest"],
    (r) => r.ok && typeof r.result === "string" && r.result.length > 2);
  const code = codeRes?.reply.result ?? "0x";
  if (!codeRes) notes.push("bytecode unreadable — only verified ABI selectors reported");

  // Follow EIP-1967 implementation / beacon when the address is a proxy.
  let implementation: string | null = null;
  let implCode = "";
  const slotAnswer = await firstAnswer(urls, "eth_getStorageAt", [lower, IMPL_SLOT, "latest"],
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

  const push4 = new Set<string>([
    ...(codeRes ? extractPush4(code) : []),
    ...(implCode ? extractPush4(implCode) : []),
  ]);
  for (const sel of sigBySel.keys()) push4.add(sel);

  const rows: SelectorRow[] = [];
  const candidates = [...push4].sort();
  const toProbe: string[] = [];
  for (const sel of candidates) {
    const sig = sigBySel.get(sel) ?? null;
    if (sig) {
      rows.push({ selector: sel, signature: sig, source: "verified-abi", probe: "verified-abi" });
    } else if (codeRes) {
      toProbe.push(sel);
    }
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
  const probeOne = async (sel: string): Promise<SelectorRow> => {
    const data = sel + "0".repeat(128);
    const { signature, labelNote } = labelCandidate(sel);
    let lastError = "";
    let sawEmptyRevert = false;
    for (const url of urls.slice(0, 3)) {
      const r = await rpcRaw(url, "eth_call", [{ to: lower, data }, "latest"], CALL_TIMEOUT_MS);
      if (r.ok && typeof r.result === "string") {
        return { selector: sel, signature, source: "bytecode-push4", probe: "ok", labelNote };
      }
      const errData = r.error?.data;
      if (errData && errData !== "0x") {
        let errorName: string | undefined;
        try { errorName = iface?.parseError(errData)?.name; } catch {}
        return {
          selector: sel, signature, source: "bytecode-push4",
          probe: "revert-data", errorName, labelNote,
        };
      }
      if (!r.ok) {
        lastError = r.error?.message ?? "";
        if (/revert/i.test(lastError)) sawEmptyRevert = true;
      }
    }
    return {
      selector: sel, signature, source: "bytecode-push4",
      probe: sawEmptyRevert ? "empty-revert" : "no-response", labelNote,
    };
  };
  // Bounded concurrency preserves deterministic row order.
  const batchSize = 10;
  for (let i = 0; i < toProbe.length; i += batchSize) {
    const batch = await Promise.all(toProbe.slice(i, i + batchSize).map(probeOne));
    rows.push(...batch);
  }

  const rank: Record<SelectorRow["probe"], number> = {
    "verified-abi": 0, "revert-data": 1, ok: 2, "empty-revert": 3, "no-response": 4,
  };
  rows.sort((a, b) => rank[a.probe] - rank[b.probe] || a.selector.localeCompare(b.selector));

  const covered = rows.filter((r) => r.probe === "verified-abi" || r.probe === "revert-data" || r.probe === "ok").length;
  const coverage = `ABI ${abi.length ? got.source ?? "verified" : "none"} · bytecode ` +
    `${(code.length - 2) / 2}${implementation ? ` + impl ${(implCode.length - 2) / 2}` : ""} bytes · ` +
    `${rows.length} selector candidate(s), ${covered} answered with data/success`;
  return { address: lower, implementation, abiSource: got.source, coverage, rows, notes };
}

export function printSelectorReport(report: SelectorReport, chain: ChainProfile): void {
  console.log(chalk.bold.white(`\nAll selectors on ${chain.name} (${chain.key}) · ${report.address}`));
  console.log(chalk.gray(`  ${report.coverage}`));
  for (const n of report.notes) console.log(chalk.gray(`  ${n}`));
  console.log(chalk.gray("  # | selector   | function | source | probe | note"));
  report.rows.forEach((r, i) => {
    const sig = r.signature ?? "unknown (unverified ABI)";
    const note = r.errorName ? `error ${r.errorName}${r.labelNote ? ` · ${r.labelNote}` : ""}` :
      r.probe === "empty-revert" ? "empty revert — likely not a selector"
        : r.probe === "no-response" ? "rpc did not answer"
          : r.probe === "ok" ? `call succeeded with zero args${r.labelNote ? ` · ${r.labelNote}` : ""}`
            : r.probe === "verified-abi" ? "exact from verified ABI"
              : r.labelNote ?? "";
    console.log(
      `  ${String(i + 1).padStart(3)} | ${r.selector} | ${sig.slice(0, 64).padEnd(64)} | ` +
      `${r.source.padEnd(14)} | ${r.probe.padEnd(12)} | ${note}`
    );
  });
  console.log(chalk.gray(
    "\n  Verified ABI signatures are exact; bytecode PUSH4 candidates are opcode constants probed\n" +
    "  with zero-filled calldata (a catch-all fallback can still behave differently). Read-only —\n" +
    "  nothing was signed or broadcast. For a mint-targetable subset use --mints.\n"
  ));
}

export async function runSelectorCli(args: string[]): Promise<number> {
  let address = "";
  let chainKey: string | null = null;
  const rpc: string[] = [];
  let apiKey: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const val = (flag: string): string => {
      const v = args[++i];
      if (!v || v.startsWith("-")) throw new Error(`${flag} requires a value.`);
      return v;
    };
    if (a === "--chain") chainKey = val(a).toLowerCase();
    else if (a === "--rpc") rpc.push(val(a));
    else if (a === "--etherscan-key") apiKey = val(a);
    else if (a === "--help" || a === "-h") {
      console.log("Usage: minter --selectors <ca> --chain <key> [--rpc <url>] [--etherscan-key <key>]");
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
  const report = await inspectAllSelectors(address, chain, {
    rpc, apiKey: apiKey ?? process.env.ETHERSCAN_API_KEY,
  });
  printSelectorReport(report, chain);
  return report.rows.some((r) => r.probe === "verified-abi" || r.probe === "revert-data" || r.probe === "ok") ? 0 : 1;
}
