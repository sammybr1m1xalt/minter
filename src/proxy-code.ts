// ── Proxies: the contract at an address is often not the contract ────────────
//
// "Can a contract have a contract too?" Yes, three ways, and they are not
// interchangeable:
//
//   1. EIP-1967 (transparent / UUPS) — the address holds a small proxy whose
//      code DELEGATECALLs to an implementation named in a well-known storage
//      slot. selector-inspect already follows this.
//   2. EIP-1167 "minimal proxy" (a clone) — the address holds a 45-byte stub
//      that hard-codes the implementation in its own bytecode. Clone factories
//      deploy thousands of these (one per collection), so on a drop like that
//      the address you mint on has 45 bytes and no dispatch table at all: the
//      mint function lives in the template and is invisible unless you follow
//      the stub. This is what this module adds.
//   3. Diamond (EIP-2535) / beacon hubs — the implementation is per-selector or
//      behind a beacon contract. Beacons are the 1967-beacon case; facets are
//      not followed here, and the report says so rather than pretending.
//
// A fourth thing people mean by "a contract inside a contract" is a *dependency*
// (a vRF coordinator, a renderer). Those are separate addresses called at
// runtime, not code that answers at this address, so they are not a proxy and
// nothing here pretends they are.

export interface ProxyShape {
  kind: "eip1167" | "eip1167-push0";
  /** The implementation the stub delegates to, lowercase 0x-prefixed. */
  implementation: string;
}

/** `363d3d373d3d3d363d73` = the canonical EIP-1167 runtime prefix. */
const EIP1167_PREFIX = "363d3d373d3d3d363d73";
/** The same idea with PUSH0, as solady / 0age templates emit it. */
const EIP1167_PUSH0_PREFIX = "365f5f375f5f365f73";
/** A stub must contain a DELEGATECALL for the address in it to mean anything. */
const DELEGATECALL = "5af4";

/**
 * Read the implementation out of a minimal-proxy stub, or say it is not one.
 *
 * Deliberately strict: the address is only taken as an implementation when the
 * code has a known stub prefix AND a DELEGATECALL after it. A 20-byte string in
 * a random contract's code is a constant, not a proxy — reporting it as one
 * would send a scan to the wrong address.
 */
export function minimalProxyTarget(code: string | null | undefined): ProxyShape | null {
  if (!code || code === "0x") return null;
  const hex = code.toLowerCase().replace(/^0x/, "");
  for (const [kind, prefix] of [
    ["eip1167", EIP1167_PREFIX],
    ["eip1167-push0", EIP1167_PUSH0_PREFIX],
  ] as const) {
    if (!hex.startsWith(prefix)) continue;
    const slot = hex.slice(prefix.length, prefix.length + 40);
    if (!/^[0-9a-f]{40}$/.test(slot)) continue;
    const tail = hex.slice(prefix.length + 40);
    if (!tail.includes(DELEGATECALL)) continue;
    // A stub is tens of bytes, not kilobytes: a long contract that happens to
    // start with those opcodes is not a clone.
    if (hex.length > 200) continue;
    return { kind, implementation: "0x" + slot };
  }
  return null;
}
