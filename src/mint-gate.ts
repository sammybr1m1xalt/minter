// ── Typed off-chain mint credential (GateSolution) ───────────────────────────
//
// A mint gate is NOT always a bytes32[] merkle proof. Site-signed permits carry
// heterogeneous typed values (e.g. {permit uint64, expiry uint40, signature bytes})
// obtained from an authenticated POST with a session cookie. This module holds a
// strict union and parses only what an endpoint actually returned — no guessing,
// no zero-filling, no credentials persisted to disk.

import { isAddress, getBytes } from "ethers";
import { swallow } from "./swallow";

export type GateSolution =
  | { kind: "merkle"; proof: string[]; flags?: string[] }
  | {
      kind: "permit";
      permit: bigint;
      expiry: number;
      signature: string;
      /** In-memory session cookie used to obtain this permit; never disk-persisted. */
      cookie?: string;
      /** Buyer the permit was issued for, when the API stated one. */
      buyer?: string;
      /** Terms / pack id the permit was issued for, when the API stated one. */
      termsId?: bigint;
      /** Count the permit was issued for, when the API stated one. */
      count?: number;
    }
  | { kind: "none" };

export interface GateParseResult {
  gate: GateSolution;
  error?: string;
}

const HEX_BYTES = /^0x([0-9a-fA-F]{2})+$/;

function nonNegInt(v: unknown): bigint | null {
  if (typeof v === "bigint" && v >= 0n) return v;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^\d+$/.test(v.trim())) {
    try { return BigInt(v.trim()); } catch (e) { swallow(e, "mint-gate.ts:nonNegInt"); return null; }
  }
  return null;
}

/** Build a GateSolution from the legacy proof/signature pair without inventing data. */
export function gateFromProof(proof?: string[], signature?: string): GateSolution {
  if (proof?.length && proof.every((p) => /^0x[0-9a-fA-F]{64}$/.test(p))) {
    return { kind: "merkle", proof };
  }
  if (signature && HEX_BYTES.test(signature)) {
    // A lone signature with no typed permit/expiry is not a complete gate.
    return { kind: "none" };
  }
  return { kind: "none" };
}

/**
 * Parse an API body into a typed permit gate. Refuses on missing or
 * type-mismatched fields; never fabricates a permit, expiry or signature.
 */
export function parsePermitGate(
  value: any,
  ctx: { cookie?: string; nowSec?: number } = {}
): GateParseResult {
  const fail = (error: string): GateParseResult => ({ gate: { kind: "none" }, error });
  if (!value || typeof value !== "object") return fail("permit response was not an object");
  // Accept the permit object at top level or under common wrapper keys.
  const obj = value.permit && typeof value.permit === "object" ? value.permit
    : value.gate && typeof value.gate === "object" ? value.gate
      : value;
  const permit = nonNegInt(obj.permit ?? obj.permitId ?? obj.permitNonce);
  if (permit === null) return fail("permit lacks a uint64-safe integer 'permit'");
  if (permit > 0xffff_ffff_ffff_ffffn) return fail("permit exceeds uint64");
  const expiry = nonNegInt(obj.expiry ?? obj.expiresAt ?? obj.deadline);
  if (expiry === null || expiry > 0xffff_ffffffn) return fail("expiry is not a uint40-safe integer");
  const nowSec = ctx.nowSec ?? Math.floor(Date.now() / 1000);
  if (expiry <= BigInt(nowSec)) return fail(`permit already expired (expiry ${expiry}, now ${nowSec})`);
  const signature = obj.signature ?? obj.sig;
  if (typeof signature !== "string" || !HEX_BYTES.test(signature)) {
    return fail("permit lacks a hex 'signature'");
  }
  try { getBytes(signature); }
  catch (e) { swallow(e, "mint-gate.ts:fail"); return fail("permit signature is not valid bytes"); }
  const buyer = typeof obj.buyer === "string" && isAddress(obj.buyer) ? obj.buyer.toLowerCase() : undefined;
  const termsId = nonNegInt(obj.termsId ?? obj.packId) ?? undefined;
  const count = nonNegInt(obj.count ?? obj.quantity) ?? undefined;
  return {
    gate: {
      kind: "permit", permit, expiry: Number(expiry), signature,
      cookie: ctx.cookie, buyer, termsId,
      count: count != null && count <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(count) : undefined,
    },
  };
}

/** Deep-find a permit-shaped object in an API payload without widening proof regexes. */
export function findPermitGate(
  value: any,
  ctx: { cookie?: string; nowSec?: number } = {}
): GateParseResult {
  if (!value || typeof value !== "object") return { gate: { kind: "none" }, error: "empty response" };
  const direct = parsePermitGate(value, ctx);
  if (direct.gate.kind === "permit") return direct;
  if (Array.isArray(value)) {
    for (const item of value) {
      const got = findPermitGate(item, ctx);
      if (got.gate.kind === "permit") return got;
    }
    return direct;
  }
  let last = direct;
  for (const v of Object.values(value)) {
    if (v && typeof v === "object") {
      const got = findPermitGate(v, ctx);
      if (got.gate.kind === "permit") return got;
      if (got.error) last = got;
    }
  }
  return last;
}

/** Cookie header for in-memory session use only (no disk persistence). */
export function cookieHeader(cookies: Map<string, string> | undefined): string {
  if (!cookies?.size) return "";
  return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}
