// ── Generic descriptor-driven site mint plans (`--site-plan <file.json>`) ────
//
// Data, not per-site code: a local JSON descriptor declares the ABI function,
// RPC/API steps, a strict `bind` map, `msgValue` and optional SIWE auth. This
// turns the typed GateSolution, strict ABI-position/type binder, preSend
// revalidation and credential invalidation into an EXECUTABLE path without
// shipping any site-specific branch or local testnet chain config.
//
// Every unbound or type-mismatched ABI param, missing step result, expired
// permit or moved quote is a refusal — never a zero, never a guess.

import { Interface, JsonRpcProvider } from "ethers";
import chalk from "chalk";
import fs from "fs";
import type { ChainProfile } from "./chains";
import { resolveChain } from "./chains";
import { resolveRpcsForChain } from "./rpc-resolver";
import { bindAbiArgs, type Binder, type BindContext } from "./abi-binder";
import { cookieHeader, findPermitGate, type GateSolution } from "./mint-gate";
import { discoverSiteGate, type SiteSession } from "./site-auth";
import { simulateTx } from "./simulate";
import type { UniversalMintPlan } from "./universal-mint";
import { loadHotWallets } from "./hot-cli";
import { executeUniversalMint, walletFileLocked, walletFilePath } from "./wizard";
import { askYesNo } from "./prompt";
import { closePrompts } from "./prompt";
import { swallow } from "./swallow";
import { rpcProvider } from "./rpc-provider";

export interface SitePlanStep {
  id: string;
  via: "rpc" | "api";
  /** RPC function signature, e.g. "quoteOf(uint64,uint8)". */
  call?: string;
  args?: unknown[];
  /** API path relative to descriptor.origin (absolute http(s) URLs also allowed). */
  path?: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  /** Require the authenticated session cookie on this step. */
  authenticated?: boolean;
}

export interface SitePlanDescriptor {
  version: 1;
  origin?: string;
  chain: string;
  contract: string;
  abi: any[];
  function: string;
  values?: Record<string, string | number>;
  steps?: SitePlanStep[];
  auth?: {
    noncePath?: string;
    verifyPath?: string;
    allowConstructedSiweMessage?: boolean;
  };
  gate?: "permit" | "none";
  /** ABI param name → "$values.x" | "$steps.y" | "$steps.y.field" | "$gate.field". */
  bind: Record<string, string>;
  /** Final native value expression, separate from any static price field. */
  msgValue?: string;
  /** Optional descriptor-level ceiling (wei). */
  maxPriceWei?: string;
}

export function loadSitePlanDescriptor(file: string): SitePlanDescriptor {
  let raw: any;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e: any) { throw new Error(`cannot read --site-plan "${file}": ${e?.message ?? e}`); }
  if (raw?.version !== 1) throw new Error("--site-plan requires version: 1");
  if (typeof raw.chain !== "string" || !resolveChain(raw.chain)) {
    throw new Error(`--site-plan has unknown chain "${raw.chain}"`);
  }
  if (typeof raw.contract !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(raw.contract)) {
    throw new Error("--site-plan requires a full 0x contract address");
  }
  if (!Array.isArray(raw.abi) || typeof raw.function !== "string") {
    throw new Error("--site-plan requires abi[] and function signature");
  }
  if (!raw.bind || typeof raw.bind !== "object") throw new Error("--site-plan requires bind{}");
  return raw as SitePlanDescriptor;
}

interface StepContext {
  values: Record<string, unknown>;
  steps: Record<string, unknown>;
  gate: GateSolution;
  wallet: string;
  chainId: number;
  session?: SiteSession;
}

function resolveRef(expr: unknown, ctx: StepContext): unknown {
  if (typeof expr !== "string" || !expr.startsWith("$")) return expr;
  const parts = expr.slice(1).split(".");
  const root = parts.shift()!;
  let cur: any;
  if (root === "values") cur = ctx.values;
  else if (root === "steps") cur = ctx.steps;
  else if (root === "gate") cur = ctx.gate;
  else if (root === "wallet") cur = ctx.wallet;
  else if (root === "chainId") cur = ctx.chainId;
  else throw new Error(`unknown reference "$${root}"`);
  for (const part of parts) {
    if (cur == null || typeof cur !== "object" || !(part in cur)) {
      throw new Error(`missing reference "${expr}"`);
    }
    cur = cur[part];
  }
  if (cur === undefined || cur === null) throw new Error(`missing reference "${expr}"`);
  return cur;
}

function resolveDeep(obj: unknown, ctx: StepContext): any {
  if (typeof obj === "string") return resolveRef(obj, ctx);
  if (Array.isArray(obj)) return obj.map((v) => resolveDeep(v, ctx));
  if (obj && typeof obj === "object") {
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, resolveDeep(v, ctx)]));
  }
  return obj;
}

async function runSteps(
  d: SitePlanDescriptor, ctx: StepContext, iface: Interface, provider: JsonRpcProvider,
  maxPriceWei?: bigint
): Promise<{ refusals: string[]; msgValue: bigint; gate: GateSolution; args?: unknown[] }> {
  const refusals: string[] = [];
  let gate: GateSolution = ctx.gate;
  for (const step of d.steps ?? []) {
    try {
      if (step.via === "rpc") {
        if (!step.call) throw new Error(`rpc step "${step.id}" lacks call`);
        const fn = iface.getFunction(step.call);
        if (!fn) throw new Error(`rpc step "${step.id}" call "${step.call}" not in descriptor ABI`);
        const args = (step.args ?? []).map((a) => resolveDeep(a, ctx));
        const raw = await provider.call({
          to: d.contract,
          data: iface.encodeFunctionData(fn, args),
        });
        const decoded = iface.decodeFunctionResult(fn, raw);
        ctx.steps[step.id] = decoded.length === 1 ? decoded[0]
          : Object.fromEntries(fn.outputs.map((o, i) => [o.name || String(i), decoded[i]]));
      } else if (step.via === "api") {
        if (!step.path) throw new Error(`api step "${step.id}" lacks path`);
        const url = /^https?:\/\//i.test(step.path) ? step.path
          : `${(d.origin ?? "").replace(/\/$/, "")}${step.path.startsWith("/") ? "" : "/"}${step.path}`;
        const cookie = ctx.session ? cookieHeader(ctx.session.cookies) : "";
        if (step.authenticated && !cookie) throw new Error(`step "${step.id}" requires a session cookie`);
        const body = step.body ? resolveDeep(step.body, ctx) : {};
        if (d.gate === "permit" && /permit/i.test(step.id) && ctx.session) {
          const got = await discoverSiteGate(url, ctx.wallet, ctx.session, body, { timeoutMs: 10_000 });
          if (got.gate.kind !== "permit") {
            throw new Error(got.error ?? "no type-valid permit in response");
          }
          gate = got.gate;
          ctx.gate = gate;
          ctx.steps[step.id] = gate;
        } else {
          const res = await fetch(url, {
            method: step.method ?? (step.body ? "POST" : "GET"),
            headers: {
              accept: "application/json",
              ...(step.body ? { "content-type": "application/json" } : {}),
              ...(cookie ? { cookie } : {}),
              ...(step.headers ?? {}),
            },
            ...(step.body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(10_000),
          });
          const text = await res.text();
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
          let json: any;
          try { json = JSON.parse(text); } catch (e) { swallow(e, "site-plan.ts:args"); throw new Error("endpoint did not return JSON"); }
          ctx.steps[step.id] = json;
          if (d.gate === "permit" && /permit/i.test(step.id)) {
            const got = findPermitGate(json, { cookie });
            if (got.gate.kind !== "permit") {
              throw new Error(got.error ?? "no type-valid permit in response");
            }
            gate = got.gate;
            ctx.gate = gate;
          }
        }
      } else {
        throw new Error(`unknown step via "${(step as any).via}"`);
      }
    } catch (e: any) {
      refusals.push(`step "${step.id}" failed: ${e?.message ?? e}`);
      return { refusals, msgValue: 0n, gate };
    }
  }

  const fn = iface.getFunction(d.function);
  if (!fn) {
    refusals.push(`function "${d.function}" not found in descriptor ABI`);
    return { refusals, msgValue: 0n, gate };
  }
  const bindCtx: BindContext = {
    to: ctx.wallet, amount: 1n, gate,
    steps: ctx.steps, values: ctx.values, maxPriceWei,
  };
  // JSON descriptors express integer constants as numbers/strings; promote only
  // exact safe integers to bigint for declared integer ABI types, then let the
  // strict bindAbiArgs validate everything else (never coerce hex or arrays).
  const coerceForAbi = (v: unknown, abiType: string): unknown => {
    if (!/^u?int\d*$/.test(abiType.toLowerCase())) return v;
    if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
    if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
    return v; // bindAbiArgs will refuse mismatched types
  };
  const binder: Binder = {};
  for (const [param, expr] of Object.entries(d.bind)) {
    const idx = fn.inputs.findIndex((i) => i.name === param);
    const abiType = idx >= 0 ? fn.inputs[idx].type : "";
    binder[param] = (c) => {
      const stepCtx: StepContext = {
        values: c.values ?? ctx.values, steps: c.steps ?? ctx.steps,
        gate: c.gate, wallet: c.to, chainId: ctx.chainId, session: ctx.session,
      };
      return coerceForAbi(resolveRef(expr, stepCtx), abiType);
    };
  }
  const bound = bindAbiArgs(fn.inputs as any, binder, bindCtx);
  if (!bound.ok) {
    refusals.push(bound.reason ?? "ABI binding refused");
    return { refusals, msgValue: 0n, gate };
  }
  let msgValue = d.msgValue != null ? resolveRef(d.msgValue, ctx) : 0n;
  if (typeof msgValue === "number" || typeof msgValue === "string") {
    if (typeof msgValue === "string" && !/^\d+$/.test(msgValue)) {
      refusals.push("msgValue is not an integer wei amount");
      return { refusals, msgValue: 0n, gate };
    }
    msgValue = BigInt(msgValue);
  }
  if (typeof msgValue !== "bigint" || msgValue < 0n) {
    refusals.push("msgValue did not resolve to a non-negative bigint");
    return { refusals, msgValue: 0n, gate };
  }
  return { refusals, msgValue, gate, args: bound.args };
}

/**
 * Build a complete UniversalMintPlan from a local descriptor. Nothing is signed
 * or broadcast here; the returned plan carries msgValue, gate, credentialOwner,
 * preSend and consumeCredential so executeUniversalMint enforces them at send.
 */
export async function buildSitePlan(opts: {
  descriptor: SitePlanDescriptor;
  chain: ChainProfile;
  wallet: string;
  rpcUrl: string;
  session?: SiteSession;
  maxPriceWei?: bigint;
}): Promise<UniversalMintPlan> {
  const { descriptor: d, chain, wallet, rpcUrl } = opts;
  if (d.chain !== chain.key) throw new Error(`descriptor chain "${d.chain}" != selected chain "${chain.key}"`);
  const provider = rpcProvider(rpcUrl, chain.chainId, { staticNetwork: true });
  const iface = new Interface(d.abi);
  const fn = iface.getFunction(d.function);
  if (!fn) throw new Error(`descriptor function "${d.function}" is absent from its ABI`);

  const session = opts.session;
  if (d.gate === "permit" && !session) {
    throw new Error(
      "descriptor requires a server-signed permit but no in-memory SIWE session was supplied — " +
      "log in with loginSiteSiwe(..., { ephemeral: true }) first; never guess a challenge layout"
    );
  }

  const ctx: StepContext = {
    values: { ...(d.values ?? {}) },
    steps: {},
    gate: { kind: "none" },
    wallet, chainId: chain.chainId, session,
  };
  {
    let first = await runSteps(d, ctx, iface, provider, opts.maxPriceWei);
    if (first.refusals.length) {
      throw new Error(first.refusals.join("; "));
    }
    const descriptorCeiling = d.maxPriceWei != null ? BigInt(d.maxPriceWei) : undefined;
    const ceiling = opts.maxPriceWei != null && descriptorCeiling != null
      ? (opts.maxPriceWei < descriptorCeiling ? opts.maxPriceWei : descriptorCeiling)
      : opts.maxPriceWei ?? descriptorCeiling;
    if (ceiling != null && first.msgValue > ceiling) {
      throw new Error(`plan value ${first.msgValue} wei exceeds ceiling ${ceiling} wei`);
    }
    const data = iface.encodeFunctionData(fn, first.args!);
    const sim = await simulateTx(provider, { to: d.contract, from: wallet, data, value: first.msgValue });
    if (!sim.ok) {
      throw new Error(`simulation reverted: ${sim.reason ?? "unknown"}`);
    }

    // Freshness revalidation immediately before broadcast: re-run the read steps
    // and refuse on any moved quote / expired permit rather than guessing.
    const preSend = async (to: string, value: bigint): Promise<string[]> => {
      const freshCtx: StepContext = { ...ctx, steps: { ...ctx.steps }, wallet: to };
      const fresh = await runSteps(d, freshCtx, iface, provider, ceiling);
      const out = [...fresh.refusals];
      if (fresh.msgValue !== value) {
        out.push(`quote/value changed (planned ${value} wei, now ${fresh.msgValue} wei) — re-plan`);
      }
      if (d.gate === "permit" && fresh.gate.kind !== "permit") {
        out.push("permit no longer valid — re-plan");
      }
      return out;
    };
    let credential = first.gate;
    const plan: UniversalMintPlan = {
      adapter: "site-plan",
      to: d.contract,
      data,
      value: first.msgValue,
      msgValue: first.msgValue,
      maxPriceWei: ceiling,
      gate: credential,
      credentialOwner: credential.kind === "permit" ? credential.buyer : undefined,
      preSend,
      consumeCredential: () => { credential = { kind: "none" }; },
      cleanup: () => provider.destroy(),
      description: `${d.function} (site-plan)`,
      signature: d.function,
      simulated: true,
    };
    return plan;
  }
}

function parseMaxPriceWei(spec: string | undefined): bigint | undefined {
  if (!spec) return undefined;
  const s = spec.trim().toLowerCase();
  if (/^\d+$/.test(s)) return BigInt(s); // wei
  if (/^\d+(\.\d+)?$/.test(s)) return BigInt(Math.round(Number(s) * 1e18)); // native units
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(eth|bnb|wei)$/);
  if (!m) throw new Error(`--max-price expects wei or "<n> eth/bnb", got "${spec}"`);
  return BigInt(Math.round(Number(m[1]) * (m[2] === "wei" ? 1 : 1e18)));
}

export async function runSitePlanCli(args: string[]): Promise<number> {
  let file = "";
  let chainKey: string | null = null;
  const rpc: string[] = [];
  let dryRun = false;
  let maxPrice: string | undefined;
  let yes = false;
  const wallets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const val = (flag: string): string => {
      const v = args[++i];
      if (!v || v.startsWith("-")) throw new Error(`${flag} requires a value.`);
      return v;
    };
    if (a === "--chain") chainKey = val(a).toLowerCase();
    else if (a === "--rpc") rpc.push(val(a));
    else if (a === "--max-price") maxPrice = val(a);
    else if (a === "--wallets" || a === "-w") wallets.push(val(a));
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--yes") yes = true;
    else if (a === "--help" || a === "-h") {
      console.log("Usage: minter --site-plan <file.json> --chain <key> [--rpc <url>] [--max-price <n>] [--wallets <spec>] [--dry-run] [--yes]");
      return 0;
    } else if (!a.startsWith("-") && !file) file = a;
    else throw new Error(`Unknown --site-plan option: ${a}`);
  }
  if (!file) throw new Error("--site-plan requires a local JSON descriptor path.");
  chainKey ??= process.env.CHAIN?.trim().toLowerCase() || null;
  const chain = chainKey ? resolveChain(chainKey) : undefined;
  if (!chain) throw new Error("--site-plan requires --chain <key>.");
  const d = loadSitePlanDescriptor(file);
  const urls = resolveRpcsForChain(chain.key, rpc).urls;
  if (!urls.length) throw new Error(`No RPC endpoints for ${chain.name}.`);

  const selected = await loadHotWallets(wallets[0] ?? null);
  if (!selected?.length) {
    throw new Error(
      walletFileLocked()
        ? `${walletFilePath()} is encrypted and no passphrase is available — set WALLETS_PASSPHRASE (or unlock the wallet in the window) and run again. Nothing was sent.`
        : "No usable wallet key — set PRIVATE_KEY or WALLETS_PASSPHRASE. Nothing was sent."
    );
  }
  const wallet = selected[0];
  let session;
  if (d.gate === "permit") {
    if (!d.origin || !d.auth?.noncePath || !d.auth?.verifyPath) {
      throw new Error(
        "permit-gated descriptor requires origin + auth.noncePath + auth.verifyPath " +
        "for an in-memory SIWE login — refusing to guess a challenge layout"
      );
    }
    const { Wallet } = await import("ethers");
    const { loginSiteSiwe } = await import("./site-auth");
    const originUrl = new URL(d.origin);
    session = await loginSiteSiwe(
      d.origin, new Wallet(wallet.key),
      {
        url: d.origin, origin: originUrl.origin, domain: originUrl.host, uri: d.origin,
        kind: "siwe", evidence: [],
        noncePaths: [d.auth.noncePath], verifyPaths: [d.auth.verifyPath], proofPaths: [],
      },
      {
        chainId: chain.chainId, ephemeral: true,
        allowConstructedSiweMessage: d.auth.allowConstructedSiweMessage === true,
      }
    );
    if (!session) throw new Error("SIWE login refused — no full server-supplied message or no session cookie");
  }
  const plan = await buildSitePlan({
    descriptor: d, chain, wallet: wallet.address, rpcUrl: urls[0], session,
    maxPriceWei: parseMaxPriceWei(maxPrice),
  });
  console.log(chalk.bold.white(`\nSite plan — ${chain.name} (${chain.key}) · ${d.contract}`));
  console.log(chalk.gray(`  function  : ${plan.signature}`));
  console.log(chalk.gray(`  msgValue  : ${plan.msgValue} wei${plan.maxPriceWei != null ? ` (ceiling ${plan.maxPriceWei} wei)` : ""}`));
  console.log(chalk.gray(`  gate      : ${plan.gate?.kind ?? "none"}${plan.credentialOwner ? ` · owner ${plan.credentialOwner}` : ""}`));
  console.log(chalk.gray(`  calldata  : ${plan.data}`));
  console.log(chalk.gray("  ✓ Simulated successfully; preSend revalidation and single-use credential guards armed."));
  if (dryRun) {
    console.log(chalk.gray("\n  ✓ Dry run — nothing was signed or sent.\n"));
    try { plan.cleanup?.(); } catch (e) { swallow(e, "site-plan.ts:val");}
    return 0;
  }
  const ok = yes || (process.stdin.isTTY && (await askYesNo("Broadcast this site-plan transaction?", false)));
  if (!ok) { console.log(chalk.gray("  – cancelled — nothing was sent.")); return 0; }
  const gas = {
    defaultGasLimit: 500_000,
    maxFeePerGasWei: 0n,
    maxPriorityFeePerGasWei: 0n,
  };
  // Use the live base/tip from the RPC rather than zero when the caller did not
  // set custom gas; executeUniversalMint signs exactly what it is given.
  try {
    const fee = await rpcProvider(urls[0], chain.chainId, { staticNetwork: true }).getFeeData();
    gas.maxFeePerGasWei = fee.maxFeePerGas ?? 0n;
    gas.maxPriorityFeePerGasWei = fee.maxPriorityFeePerGas ?? 0n;
  } catch (e) { swallow(e, "site-plan.ts:val");}
  let out: Awaited<ReturnType<typeof executeUniversalMint>>;
  try {
    out = await executeUniversalMint(plan, [wallet.key], urls, chain, gas, 1);
  } finally {
    try { plan.cleanup?.(); } catch (e) { swallow(e, "site-plan.ts:val");}
    closePrompts();
  }
  return out.every((o) => o.txHash != null) ? 0 : 1;
}
