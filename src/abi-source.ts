// ── Supplied ABI source (`--abi-file` / `--abi-url`) ────────────────────────
//
// Selector reports are only as useful as the names they can attach, and
// `fetchAbi` (Sourcify / Etherscan V2) returns nothing for an unverified
// contract. Sites increasingly publish their own ABI — ScrapCage serves it at
// /api/protocol/interfaces?digest=… together with the addresses — so the tool
// needs a way to accept one instead of printing 44 rows of `unknown`.
//
// Accepted shapes, because all three are in the wild:
//   * a raw fragment array            [ { type: "function", … }, … ]
//   * an Etherscan-shaped wrapper     { abi: [ … ] }
//   * a multi-contract payload        { contracts: [ { name, abi }, … ], market?: { abi } }
//
// When a payload holds several contracts the caller must name one; picking the
// "biggest ABI" or merging them silently would attach the wrong names to a
// selector, and a wrong name is worse than `unknown`.

import { readFileSync } from "node:fs";
import { Interface } from "ethers";

export interface SuppliedAbi {
  abi: any[];
  /** Provenance for the report, e.g. `supplied:PackFactory (file)`. */
  label: string;
  notes: string[];
}

interface ContractEntry {
  name: string;
  abi: any[];
}

/** Normalise any supported JSON payload into a list of named ABI candidates. */
export function extractAbiSets(payload: any): ContractEntry[] {
  if (Array.isArray(payload)) return [{ name: "abi", abi: payload }];
  if (!payload || typeof payload !== "object") return [];

  const sets: ContractEntry[] = [];
  if (Array.isArray(payload.abi)) sets.push({ name: "abi", abi: payload.abi });

  if (Array.isArray(payload.contracts)) {
    for (const c of payload.contracts) {
      if (c && Array.isArray(c.abi) && typeof c.name === "string") {
        sets.push({ name: c.name, abi: c.abi });
      }
    }
  }
  if (payload.market && Array.isArray(payload.market.abi)) {
    sets.push({ name: "market", abi: payload.market.abi });
  }
  return sets;
}

/**
 * Pick one ABI out of a payload. Refuses to guess between several contracts:
 * an ambiguous choice would mislabel selectors, which is exactly the failure
 * this flag exists to fix.
 */
export function pickAbiSet(
  sets: ContractEntry[],
  contract?: string
): { ok: true; entry: ContractEntry } | { ok: false; reason: string } {
  const withFunctions = sets.filter((s) => s.abi.some((f: any) => f?.type === "function"));
  if (!withFunctions.length) return { ok: false, reason: "payload contains no function fragments" };

  if (contract) {
    const want = contract.toLowerCase();
    const hit =
      withFunctions.find((s) => s.name.toLowerCase() === want) ??
      withFunctions.find((s) => s.name.toLowerCase().includes(want));
    if (!hit) {
      return {
        ok: false,
        reason:
          `no contract named "${contract}" in the payload — available: ` +
          withFunctions.map((s) => s.name).join(", "),
      };
    }
    return { ok: true, entry: hit };
  }

  if (withFunctions.length === 1) return { ok: true, entry: withFunctions[0] };
  return {
    ok: false,
    reason:
      `payload contains ${withFunctions.length} contracts — pass --abi-contract <name>. ` +
      `Available: ${withFunctions.map((s) => s.name).join(", ")}`,
  };
}

export async function loadSuppliedAbi(opts: {
  file?: string;
  url?: string;
  contract?: string;
  timeoutMs?: number;
}): Promise<SuppliedAbi> {
  if (!opts.file && !opts.url) return { abi: [], label: "", notes: [] };

  let raw: string;
  let where: string;
  if (opts.file) {
    where = "file";
    try {
      raw = readFileSync(opts.file, "utf8");
    } catch (e: any) {
      throw new Error(`--abi-file ${opts.file}: ${e?.message ?? e}`);
    }
  } else {
    where = "url";
    const res = await fetch(opts.url!, {
      headers: { accept: "application/json", "user-agent": "minter-selector-report" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000),
    });
    if (!res.ok) throw new Error(`--abi-url ${opts.url} → HTTP ${res.status}`);
    raw = await res.text();
  }

  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch (e: any) {
    throw new Error(`supplied ABI is not JSON: ${e?.message ?? e}`);
  }

  const sets = extractAbiSets(payload);
  const picked = pickAbiSet(sets, opts.contract);
  if (!picked.ok) throw new Error(picked.reason);

  // Validate with ethers before it reaches the name maps: a malformed fragment
  // would otherwise throw far from the flag that caused it.
  try {
    const iface = new Interface(picked.entry.abi as any);
    if (!iface.fragments.some((f) => f.type === "function")) {
      throw new Error("no function fragments after parsing");
    }
  } catch (e: any) {
    throw new Error(`supplied ABI for "${picked.entry.name}" is invalid: ${e?.message ?? e}`);
  }

  return {
    abi: picked.entry.abi,
    label: `supplied:${picked.entry.name} (${where})`,
    notes: [
      `ABI supplied from ${where} as "${picked.entry.name}" — names are only as exact as that payload`,
    ],
  };
}
