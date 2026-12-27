// ── Strict ABI-position + declared-type calldata binder ──────────────────────
//
// Parameter NAMES alone are not a safe binding: `maxTotal` in ScrapCage's
// buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes) is a live quote ceiling,
// not a mint quantity, and `oddsVersion`/`permit`/`expiry` carry no universal
// role. This module binds by ABI position + declared type via an explicit map,
// validates every value against the real ABI, and REFUSES on any unbound or
// type-mismatched parameter — never zero-fills or guesses.

import { AbiCoder, getBytes, isAddress } from "ethers";
import type { GateSolution } from "./mint-gate";
import { swallow } from "./swallow";

export interface BindContext {
  to: string;
  amount: bigint;
  gate: GateSolution;
  /** Values collected by site steps (quote, terms, permit, ...), keyed by step id. */
  steps?: Record<string, unknown>;
  /** Operator ceiling for native value, when known. */
  maxPriceWei?: bigint;
  /** Additional caller-supplied named values, e.g. termsId or count. */
  values?: Record<string, unknown>;
}

export type Binder = Record<string, (ctx: BindContext) => unknown>;

export interface BindResult {
  ok: boolean;
  args?: unknown[];
  reason?: string;
}

const coder = AbiCoder.defaultAbiCoder();

function typeMatches(type: string, value: unknown): boolean {
  const t = type.toLowerCase();
  if (/^u?int\d*$/.test(t)) {
    if (typeof value !== "bigint") return false;
    const bits = t === "uint" || t === "int" ? 256 : Number(t.replace(/^u?int/, ""));
    if (bits < 8 || bits > 256 || bits % 8 !== 0) return false;
    const max = 1n << BigInt(bits);
    if (t.startsWith("uint")) return value >= 0n && value < max;
    return value >= -(max >> 1n) && value < (max >> 1n);
  }
  if (t === "address") return typeof value === "string" && isAddress(value);
  if (t === "bool") return typeof value === "boolean";
  if (t === "string") return typeof value === "string";
  if (t === "bytes") return typeof value === "string" && /^0x([0-9a-fA-F]{2})*$/.test(value);
  if (/^bytes\d+$/.test(t)) {
    if (typeof value !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(value)) return false;
    try { return getBytes(value).length === Number(t.slice(5)); }
    catch (e) { swallow(e, "abi-binder.ts:typeMatches"); return false; }
  }
  if (t.includes("[") || t.startsWith("tuple")) return Array.isArray(value);
  return false;
}

/**
 * Bind ABI inputs strictly by position + declared type.
 *
 * For each input at index `i`:
 *   - require an explicit binder for `input.name` (or `${i}` for unnamed inputs);
 *   - require the bound value's JavaScript type to match the declared ABI type;
 *   - require AbiCoder to actually encode it (final structural check).
 * Any failure returns { ok: false, reason } — never a placeholder zero.
 */
export function bindAbiArgs(
  inputs: ReadonlyArray<{ name: string; type: string }>,
  bind: Binder,
  ctx: BindContext
): BindResult {
  const args: unknown[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i];
    const key = input.name || String(i);
    const fn = bind[key];
    if (!fn) {
      return {
        ok: false,
        reason: `unbound ABI parameter "${key}" (${input.type}) at position ${i} — refusing to guess`,
      };
    }
    let value: unknown;
    try { value = fn(ctx); }
    catch (e: any) {
      return { ok: false, reason: `binder for "${key}" failed: ${e?.message ?? e}` };
    }
    if (value === undefined || value === null) {
      return { ok: false, reason: `binder for "${key}" returned no value — refusing` };
    }
    if (!typeMatches(input.type, value)) {
      return {
        ok: false,
        reason: `binder for "${key}" returned ${typeof value}, expected ABI ${input.type} — refusing`,
      };
    }
    try { coder.encode([input.type], [value]); }
    catch (e: any) {
      return { ok: false, reason: `ABI encode refused "${key}" (${input.type}): ${e?.message ?? e}` };
    }
    args.push(value);
  }
  return { ok: true, args };
}

/**
 * Convenience binder for the common permit-shaped gate:
 * {permit uint64, expiry uint40, signature bytes} plus caller-supplied values.
 * Other ABI params remain unbound and cause an honest refusal.
 */
export function permitBinder(): Binder {
  return {
    permit: (c) => c.gate.kind === "permit" ? c.gate.permit : undefined,
    expiry: (c) => c.gate.kind === "permit" ? BigInt(c.gate.expiry) : undefined,
    signature: (c) => c.gate.kind === "permit" ? c.gate.signature : undefined,
  };
}
