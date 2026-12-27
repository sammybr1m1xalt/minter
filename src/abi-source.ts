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
import { swallow } from "./swallow";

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

/**
 * Match a contract name out of a manifest's address keys (`packs`, `tags`,
 * `workshop`, …) against the contract names inside the ABI payload
 * (`PackFactory`, `DogTags`, `Workshop`, …). Exact first, then substring, then a
 * prefix — and never a fuzzy match that could attach the wrong ABI.
 */
export function matchContractName(sets: ContractEntry[], hint: string): string | null {
  const names = sets.map((s) => s.name).filter((n) => n && n !== "abi");
  const want = hint.toLowerCase();
  return (
    names.find((n) => n.toLowerCase() === want) ??
    names.find((n) => n.toLowerCase().includes(want) || want.includes(n.toLowerCase())) ??
    names.find((n) => n.toLowerCase().startsWith(want.slice(0, 4))) ??
    null
  );
}

/**
 * Candidate bases for a site's manifest lookup.
 *
 * A hash route is a client-side path: the fragment is never sent to the server,
 * so `${url}/api/protocol` on "https://site/#/pulls" asks the server for
 * "/api/protocol" under the SPA and gets its HTML back — which reads as
 * "Unexpected token '<'". Drop the fragment, then retry at the bare origin in
 * case the manifest is mounted at the root rather than under the given path.
 */
export function siteApiBases(siteUrl: string): string[] {
  const out: string[] = [];
  const push = (b: string) => {
    const t = b.replace(/\/+$/, "");
    if (t && !out.includes(t)) out.push(t);
  };
  const raw = (siteUrl ?? "").trim();
  if (!raw) return out;
  let u: URL;
  try {
    u = new URL(raw);
  } catch (e) {
    swallow(e, "abi-source.ts:raw");
    push(raw);
    return out;
  }
  push(`${u.protocol}//${u.host}${u.pathname}`);
  push(`${u.protocol}//${u.host}`);
  return out;
}

export interface SiteManifest {
  base: string;
  chainId: number | null;
  /** Contract roles the site publishes, e.g. { packs: "0x2291…", workshop: "0x176e…" }. */
  addresses: Record<string, string>;
}

/**
 * Read a site's own address manifest (/api/protocol), if it publishes one.
 *
 * This is the site's authoritative contract list. A static scan of the HTML and
 * bundles can only guess — on ScrapCage the first verified address it found was
 * the `workshop` contract while the route being minted (`#/pulls`) is served by
 * `packs`, so the whole report described the wrong contract.
 *
 * Returns null when the site has no manifest; a manifest that exists but lists
 * no usable addresses comes back with an empty map, which the caller can report.
 */
export async function fetchSiteManifest(
  siteUrl: string,
  opts: { timeoutMs?: number } = {}
): Promise<SiteManifest | null> {
  const bases = siteApiBases(siteUrl);
  const misses: string[] = [];
  for (const base of bases) {
    try {
      const res = await fetch(`${base}/api/protocol`, {
        headers: { accept: "application/json", "user-agent": "minter-selector-report" },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000),
      });
      if (!res.ok) {
        misses.push(`${base}/api/protocol → HTTP ${res.status}`);
        continue;
      }
      if (typeof (res as any).text !== "function") continue;
      const text = await res.text();
      let payload: any;
      try {
        payload = JSON.parse(text);
      } catch (e) {
        swallow(e, "abi-source.ts:fetchSiteManifest");
        misses.push(`${base}/api/protocol → not JSON (serves the site's HTML)`);
        continue;
      }
      const addresses: Record<string, string> = {};
      const raw = payload?.addresses;
      if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)) addresses[k] = v;
        }
      }
      const chainId =
        typeof payload?.chainId === "number" ? payload.chainId : null;
      return { base, chainId, addresses };
    } catch (e: any) {
      misses.push(`${base}/api/protocol → ${e?.message ?? e}`);
    }
  }
  void misses;
  return null;
}

/**
 * Discover an ABI from the site that owns the contract.
 *
 * Protocol-style manifests (ScrapCage's /api/protocol is the reference) publish
 * both the deployed addresses and a content-addressed ABI bundle, so the tool can
 * name an unverified contract's selectors without the operator exporting
 * anything by hand. Only shapes that can be verified are accepted: the address
 * must be listed, and a named ABI must match it.
 */
export async function resolveSiteAbi(
  origin: string,
  address: string,
  opts: { timeoutMs?: number } = {}
): Promise<SuppliedAbi> {
  const bases = siteApiBases(origin);
  if (!bases.length) throw new Error(`not a site URL: ${origin}`);
  const getJson = async (base: string, path: string): Promise<any> => {
    const res = await fetch(`${base}${path}`, {
      headers: { accept: "application/json", "user-agent": "minter-selector-report" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000),
    });
    if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
    // A JSON endpoint that answers with the site's HTML is a routing mistake,
    // not a parse bug worth dumping a SyntaxError for.
    if (typeof (res as any).text !== "function") return res.json();
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      swallow(e, "abi-source.ts:getJson");
      throw new Error(
        `${path} → HTTP ${res.status} but not JSON (${text.trim().slice(0, 12) || "empty"}…)` +
          " — this URL serves the site's HTML"
      );
    }
  };

  // Try every base: a hash route's path is not a server path, and a site may
  // mount its manifest either under the given path or at the origin.
  const misses: string[] = [];
  let base = bases[0];
  let protocol: any = null;
  for (const candidate of bases) {
    try {
      protocol = await getJson(candidate, "/api/protocol");
      base = candidate;
      break;
    } catch (e: any) {
      misses.push(`${candidate}/api/protocol → ${e?.message ?? e}`);
    }
  }
  if (protocol === null) {
    throw new Error(
      (bases.length > 1
        ? `no site manifest at any of: ${misses.join("; ")}`
        : `no site manifest: ${misses[0]}`)
    );
  }
  const want = address.toLowerCase();

  let key: string | null = null;
  const addresses = protocol?.addresses;
  if (addresses && typeof addresses === "object") {
    for (const [k, v] of Object.entries(addresses)) {
      if (typeof v === "string" && v.toLowerCase() === want) key = k;
    }
  }
  if (!key && typeof protocol?.market?.address === "string" &&
      protocol.market.address.toLowerCase() === want) {
    key = "market";
  }
  if (!key) {
    const listed = [
      ...Object.entries(addresses ?? {}).map(([k, v]) => `${k}=${v}`),
      ...(protocol?.market?.address ? [`market=${protocol.market.address}`] : []),
    ];
    throw new Error(
      `site manifest at ${base}/api/protocol does not list ${address}` +
      (listed.length ? ` — it lists: ${listed.join(", ")}` : "")
    );
  }

  const digest =
    typeof protocol?.interfaces === "string" ? protocol.interfaces
      : typeof protocol?.interfaces?.digest === "string" ? protocol.interfaces.digest
        : null;
  if (!digest) throw new Error("site manifest has no interfaces digest");

  const bundle = await getJson(base, `/api/protocol/interfaces?digest=${encodeURIComponent(digest)}`);
  const sets = extractAbiSets(bundle);

  if (key === "market" && Array.isArray(bundle?.market?.abi)) {
    return {
      abi: bundle.market.abi,
      label: `site:${base}#market`,
      notes: [`ABI discovered from ${base} for market ${address}`],
    };
  }

  const name = matchContractName(sets, key);
  if (!name) {
    throw new Error(
      `site manifest maps ${address} → "${key}", but no ABI in the bundle matches that name ` +
      `(has: ${sets.map((s) => s.name).join(", ")}) — pass --abi-contract explicitly`
    );
  }
  const picked = pickAbiSet(sets, name);
  if (!picked.ok) throw new Error(picked.reason);
  return {
    abi: picked.entry.abi,
    label: `site:${base}#${picked.entry.name}`,
    notes: [
      `ABI discovered from ${base} (${key} → ${picked.entry.name}); ` +
      `addresses and ABI came from the same manifest`,
    ],
  };
}
