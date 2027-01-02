// ── Unified mint-target parsing and resolution ──────────────────────────────
//
// The TS port had parseNftLink (OpenSea only) and resolveSlug (OpenSea only).
// A Scatter or Manifold link was not parseable at all, and a bare slug with no
// chain context could not be resolved. This module is the single entry point:
// parse whatever the user pastes, then resolve it to a concrete
// { contract, chainKey, platform } the rest of the code can act on.
//
// Platforms:
//   opensea   — OpenSea collection/drop/item URL, or a bare slug
//   scatter   — scatter.art collection URL or slug (resolved via the Scatter API)
//   manifold  — manifold.xyz claim URL (needs the claim contract, not the slug)
//   zora      — zora.co collect URL
//   direct    — a bare contract address, optionally with a chain and amount
//   site      — any other URL: scanned for contract addresses, then verified
//
// A bare slug is ambiguous between OpenSea and Scatter. We try OpenSea first
// (it is the primary platform) and fall back to Scatter, because a wrong guess
// here means resolving to a contract on the wrong platform entirely.

import { resolveSlug, isSlug } from "./slug-resolver";
import { getScatterCollection, ScatterCollection } from "./scatter";
import { CHAINS, chainKeyFromId, resolveChain } from "./chains";
import { scanWithBundles } from "./site-scanner";
import { chainsWithCode, isContract, verifyContract } from "./contract-verify";
import { challengeGateHint, detectChallengeGate } from "./challenge-detect";
import { probeInjectedSite, findBrowserExecutable } from "./site-browser";
import { fetchSiteManifest } from "./abi-source";
import { Wallet } from "ethers";
import chalk from "chalk";
import { swallow } from "./swallow";

const ADDR = "0x[a-fA-F0-9]{40}";

// ── Chain aliases ───────────────────────────────────────────────────────────
// Handles the common aliases. Unknown values pass through lowercased.

const CHAIN_ALIASES: Record<string, string> = {
  ethereum: "ethereum", eth: "ethereum", mainnet: "ethereum",
  base: "base",
  matic: "polygon", polygon: "polygon",
  arbitrum: "arbitrum", arb: "arbitrum",
  optimism: "optimism", op: "optimism",
  zora: "zora-network", "zora-network": "zora-network",
  // BNB Chain's internal key is "bnb"; "bsc" is kept as an input alias so
  // "0xabc on bsc" and "--chain bsc" resolve to the same profile.
  bsc: "bnb", bnb: "bnb",
  avalanche: "avalanche", avax: "avalanche", "avalanche-c": "avalanche",
  bera: "bera", berachain: "bera",
  peaq: "peaq",
  "robinhood-chain": "robinhood", robinhood: "robinhood", rhoc: "robinhood",
  "arc-network": "arc", arc: "arc", circle: "arc",
  soneium: "soneium",
  xlayer: "xlayer", "x-layer": "xlayer",
};

export function chainSlug(s: string | null | undefined): string {
  // Empty stays empty. This used to answer "ethereum", which turned every missing
  // chain — an unstated --chain, a URL with no chain segment — into a silent
  // decision to mint on Ethereum. Callers now have to say which chain they mean;
  // see src/chain-choice.ts.
  const raw = (s ?? "").trim().toLowerCase();
  if (!raw) return "";
  return CHAIN_ALIASES[raw] ?? raw;
}

/**
 * The host of a URL-shaped input, lowercased and without a leading "www.".
 * Returns null when the input is not URL-shaped (a bare slug or address).
 */
function hostOf(s: string): string | null {
  const withScheme = s.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i);
  if (withScheme) return withScheme[1].replace(/^www\./i, "").toLowerCase();
  // Scheme-less but still domain-shaped: "opensea.io/assets/…".
  const bare = s.match(/^([a-z0-9-]+(?:\.[a-z0-9-]+)+)([/?#]|$)/i);
  if (bare) return bare[1].toLowerCase();
  return null;
}

/**
 * True when the input's host is `name` (or a subdomain of it), or when the
 * input has no host at all.
 *
 * Platform regexes used to be unanchored, so "notopensea.io/assets/…",
 * "notscatter.art/abc" and "evil.com/?next=scatter.art/collection/abc" all
 * parsed as the legitimate platform, and their slug was resolved and minted.
 */
function onHost(s: string, name: string): boolean {
  const h = hostOf(s);
  return h === null || h === name || h.endsWith("." + name);
}

// The set of chains this build can actually mint on, derived from the chain
// table so it can never drift from it. The alias table above still normalises
// names for platforms that name chains we do not serve (OpenSea returns
// "polygon", "arbitrum", ...); those resolve to a key resolveRpcsForChain
// rejects, which is why every branch below is validated against this set.
const SUPPORTED_CHAIN_KEYS = new Set(CHAINS.map((c) => c.key));

/** True when this chain key is one the tool can serve. */
export function isSupportedChainKey(key: string | null | undefined): boolean {
  return !!key && SUPPORTED_CHAIN_KEYS.has(chainSlug(key));
}

/** The supported chain keys, for error messages. */
export function supportedChainKeys(): string[] {
  return CHAINS.map((c) => c.key);
}

// ── Target descriptor ───────────────────────────────────────────────────────

export type TargetPlatform = "opensea" | "scatter" | "manifold" | "zora" | "direct" | "site";

export interface ParsedTarget {
  platform: TargetPlatform;
  /** Contract address, when known at parse time. */
  contract?: string;
  /** Collection slug (OpenSea or Scatter). */
  slug?: string;
  /** Manifold claim id. */
  claimId?: string;
  chain?: string;
  tokenId?: string;
  /** Generic site URL, set when `platform === "site"`. */
  url?: string;
  amount: number;
}

export interface ResolvedTarget {
  platform: TargetPlatform;
  contract: string;
  chainKey: string;
  /** OpenSea slug when the platform is opensea. */
  slug?: string;
  /** Scatter collection metadata when the platform is scatter. */
  scatter?: ScatterCollection;
  amount: number;
  tokenId?: string;
  /** True when resolution used a fallback (scrape / Scatter API) rather than
   *  the authoritative REST endpoint. */
  resolvedViaFallback: boolean;
  /** True when the contract came from scanning a generic site. */
  viaSite?: boolean;
  /**
   * The origin of the drop's challenge API when the site gates minting behind a
   * puzzle. The mint needs a voucher, and `--challenge <this>` is how to get one.
   */
  challengeGated?: string;
  /**
   * True when the chain was taken from where the site's contract actually lives
   * rather than from the chain the caller asked for. Callers should say so before
   * spending anything on a network nobody chose.
   */
  chainFromContract?: boolean;
}

// ── Parsing ─────────────────────────────────────────────────────────────────

function extractAmount(s: string): number {
  // Explicit "xN" anywhere.
  let m = s.match(/(?:^|\s)x(\d+)(?:\s|$)/i);
  if (m) return Number(m[1]);
  // A standalone integer token that is NOT part of a URL path (avoid tokenId).
  const cleaned = s.replace(/https?:\/\/\S+/g, " ");
  m = cleaned.match(/(?:^|\s)(\d+)(?:\s|$)/);
  if (m) return Number(m[1]);
  return 1;
}

function findChain(s: string): string | undefined {
  for (const tok of s.split(/\s+/)) {
    if (!tok || /^\d/.test(tok) || /^x?\d+$/i.test(tok)) continue;
    const c = chainSlug(tok);
    if (CHAIN_ALIASES[tok.trim().toLowerCase()] || c !== tok.toLowerCase()) return c;
  }
  return undefined;
}

function stripUrls(s: string): string {
  return s.replace(/https?:\/\/\S+/g, " ");
}

/**
 * Parse any mint-target input into a descriptor.
 *
 * A bare slug is tagged `opensea` at
 * parse time (the primary platform) and re-tried as Scatter during resolution
 * if OpenSea cannot resolve it.
 */
export function parseTarget(input: string): ParsedTarget {
  const s = String(input).trim();
  if (!s) throw new Error("No mint target provided");

  // OpenSea assets URL — trailing /N is a tokenId, not an amount.
  let m: RegExpMatchArray | null = null;
  if (onHost(s, "opensea.io")) {
    m = s.match(new RegExp(`opensea\\.io/assets/([\\w-]+)/(${ADDR})(?:/(\\d+))?`, "i"));
  }
  if (m) {
    return {
      platform: "opensea",
      contract: m[2],
      chain: chainSlug(m[1]),
      tokenId: m[3],
      amount: extractAmount(s),
    };
  }

  // OpenSea collection URL → slug.
  if (onHost(s, "opensea.io")) {
    m = s.match(/opensea\.io\/collection\/([\w-]+)/i);
  }
  if (m) {
    return {
      platform: "opensea",
      slug: m[1].toLowerCase(),
      amount: extractAmount(s),
      chain: findChain(stripUrls(s)),
    };
  }

  // Scatter.art — /collection/<slug>, /c/<slug> (short link), or bare /<slug>.
  if (onHost(s, "scatter.art")) {
    m = s.match(/scatter\.art\/(?:collection\/|c\/)?([\w-]+)/i);
  }
  if (m) {
    return { platform: "scatter", slug: m[1].toLowerCase(), amount: extractAmount(s) };
  }

  // Manifold claim. Claim ids are URL slugs, which may contain hyphens — \w+
  // alone would stop at the first one and silently truncate the id.
  if (onHost(s, "manifold.xyz")) {
    m = s.match(/manifold\.xyz\/c\/([\w-]+)/i);
  }
  if (m) {
    return { platform: "manifold", claimId: m[1], amount: extractAmount(s) };
  }

  // Zora collect URL.
  if (onHost(s, "zora.co")) {
    m = s.match(new RegExp(`zora\\.co/collect/(\\w+):(${ADDR})(?:/(\\d+))?`, "i"));
  }
  if (m) {
    return {
      platform: "zora",
      contract: m[2],
      chain: chainSlug(m[1]),
      tokenId: m[3],
      amount: extractAmount(s),
    };
  }

  // Direct: a bare address with chain and amount in any order.
  m = s.match(new RegExp(ADDR, "i"));
  if (m) {
    const contract = m[0];
    // The amount may appear BEFORE the address ("3 0xabc…") as well as after.
    // Check the prefix too — only the "xN" form is unambiguous there, since a
    // bare leading integer is more likely a tokenId or a chain id.
    const prefix = s.slice(0, m.index ?? 0);
    const tail = s.slice((m.index ?? 0) + m[0].length);
    const tokens = tail.split(/\s+/).map((t) => t.trim()).filter(Boolean);
    let chain: string | undefined;
    let amount = 1;
    for (const tok of tokens) {
      if (/^on$/i.test(tok)) continue;
      if (amount === 1 && /^x?\d+$/i.test(tok)) {
        amount = Number(tok.replace(/^x/i, ""));
        continue;
      }
      if (!chain && !/^\d/.test(tok)) chain = chainSlug(tok);
    }
    // "x3 0xabc…" — explicit multiplier before the address.
    const prefixX = prefix.match(/(?:^|\s)x(\d+)(?:\s|$)/i);
    if (prefixX) amount = Number(prefixX[1]);
    // A bare leading integer is ambiguous: it could be a quantity or a tokenId.
    // Treat it as a quantity only when the input has no URL (a URL's trailing
    // integer is a tokenId, which extractAmount already handles).
    if (!prefixX && !/https?:\/\//i.test(s)) {
      const leading = prefix.match(/(?:^|\s)(\d+)(?:\s|$)/);
      if (leading) amount = Number(leading[1]);
    }
    // No chain named anywhere — leave it unset so the caller's preferredChain
    // can apply. Defaulting to "ethereum" here would silently override it.
    return { platform: "direct", contract, chain: chain || undefined, amount };
  }

  // Bare slug, optionally followed by a chain alias and/or a quantity
  // ("de-bots matic", "de-bots on arb", "de-bots base 3"). The "on" filler is
  // ignored.
  m = s.match(/^([a-zA-Z0-9._-]+)(?:\s+on)?\s+([a-zA-Z][a-zA-Z0-9-]*)(?:\s+x?(\d+))?$/);
  if (m && CHAIN_ALIASES[m[2].toLowerCase()]) {
    return {
      platform: "opensea",
      slug: m[1].toLowerCase(),
      chain: chainSlug(m[2]),
      amount: m[3] ? Number(m[3]) : 1,
    };
  }
  if (/^[a-zA-Z0-9._-]+$/.test(s)) {
    return { platform: "opensea", slug: s.toLowerCase(), amount: 1 };
  }

  // Any other URL-shaped target is a custom mint site. Do not reject it —
  // resolveTarget() will run the site scanner and verify the best candidate
  // on-chain before handing back a contract.
  if (hostOf(s)) {
    return {
      platform: "site",
      url: s,
      amount: extractAmount(s),
    };
  }

  throw new Error(
    `Could not parse "${input}" as an OpenSea/Scatter/Manifold/Zora link, a slug, a contract address, or a site URL`
  );
}

// ── Resolution ──────────────────────────────────────────────────────────────

/**
 * Resolve a parsed target to a concrete contract + chain.
 *
 * Returns null when the target cannot be resolved — the caller decides whether
 * that is fatal. Manifold is deliberately NOT resolved: a claim slug is not a
 * contract, and guessing one would mean minting against an address we invented.
 */

/**
 * Route words a site URL implies, most specific first.
 *
 * "https://scrapcage.com/#/pulls" is a client-side route; the only part that
 * names a destination is the path/hash. Pulls are bought from the `packs`
 * contract, so the route word is mapped to the names the manifest actually uses.
 */
const ROUTE_SYNONYMS: Record<string, string[]> = {
  pulls: ["pack", "packs", "pull", "buy", "shop", "market"],
  pull: ["pack", "packs", "pull", "buy", "shop", "market"],
  pack: ["pack", "packs", "pull", "shop", "market"],
  packs: ["pack", "packs", "pull", "shop", "market"],
  workshop: ["workshop", "forge", "build"],
  forge: ["forge", "workshop", "build"],
  tags: ["tag", "tags"],
  ledger: ["ledger", "history", "records"],
  mint: ["pack", "packs", "mint", "sale", "drop", "nft"],
  drops: ["drop", "drops", "sale", "mint", "pack", "packs"],
};

export function routeHints(siteUrl: string): string[] {
  const out: string[] = [];
  const add = (seg: string) => {
    const w = seg.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!w || /^\d+$/.test(w) || w.includes(".") || out.includes(w)) return;
    if (/^(https?|www|index|html?)$/.test(w)) return;
    out.push(w);
  };
  const raw = (siteUrl ?? "").trim();
  if (!raw) return out;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
    // The path and the fragment are the only parts that name a destination;
    // the host is the site itself and the query is not a route.
    for (const seg of u.pathname.split("/")) add(seg);
    for (const seg of u.hash.replace(/^#/, "").split("/")) add(seg);
  } catch (e) {
    swallow(e, "target-resolver.ts:raw");
    for (const seg of raw.split(/[\/?#]+/)) add(seg);
  }
  return out;
}

/**
 * How strongly a manifest key answers the route the user actually opened.
 * Pure so the ranking can be tested without a network.
 */
export function scoreManifestKey(key: string, hints: string[]): number {
  const k = key.toLowerCase();
  let best = 0;
  for (const hint of hints) {
    if (k === hint) best = Math.max(best, 100);
    const synonyms = ROUTE_SYNONYMS[hint] ?? [];
    if (synonyms.includes(k)) best = Math.max(best, 90);
    if (hint.length >= 4 && (k.includes(hint) || hint.includes(k))) best = Math.max(best, 80);
  }
  // A mint-capable role is a better guess than an unrelated one (tags, ledger).
  if (/pack|drop|mint|sale|nft|bot|token|shop|market/i.test(k)) best = Math.max(best, 40);
  return best;
}

/**
 * What to do when the site's best-scored address is not a contract on the chain
 * we were asked about.
 *
 * The failure this exists for: mathglyphs.xyz ranks 0x28a2… (Mathglyphs, Ink) at
 * the top, and "first candidate with code on Base" is 0x265bb2… — a ToolRegistry
 * deployed at the same address on several chains. The old code took that and
 * called it a verified contract, so the run aimed at a stranger. A high score is
 * evidence about the *site*; code on one chain is evidence about *one chain*;
 * neither is evidence that they are the same contract.
 *
 * The rule, in order:
 *   • the top address verified on the preferred chain      → use it
 *   • it lives on exactly one other supported chain        → use it there, say so
 *   • it lives on several                                 → refuse; only a human can pick
 *   • it lives on none, but a lower-ranked candidate does and looks like an NFT
 *                                                          → use that, name what was skipped
 *   • otherwise                                            → refuse, naming both
 *
 * Pure so the reasoning is testable without a chain in the loop.
 */
export interface SiteCandidate {
  address: string;
  score: number;
  source?: string;
}

export interface SiteChoice {
  action: "use" | "refuse";
  address?: string;
  /** Chain to target on. Differs from preferredChain only when switched is true. */
  chainKey?: string;
  /** True when the chain came from where the contract lives, not from the user. */
  switched?: boolean;
  /** Higher-ranked candidates that could not be used on the preferred chain. */
  skipped?: SiteCandidate[];
  reason: string;
}

export function chooseSiteContract(input: {
  /** Score-sorted, as the scanner ranked them. */
  ranked: SiteCandidate[];
  preferredChain: string;
  /** First candidate with code on the preferred chain, if any. */
  foundOnPreferred: SiteCandidate | null;
  /** Supported chain keys where ranked[0] has code (preferred chain excluded). */
  topCodeElsewhere: string[];
  /** Is the preferred-chain candidate an ERC-721/1155 (or otherwise recognisable)? */
  substituteLooksMintable: boolean;
}): SiteChoice {
  const { ranked, preferredChain, foundOnPreferred, topCodeElsewhere, substituteLooksMintable } = input;
  const top = ranked[0];
  if (!top) return { action: "refuse", reason: "the scan found no address-shaped strings on that page" };

  const isTop = foundOnPreferred?.address.toLowerCase() === top.address.toLowerCase();
  if (isTop) {
    return { action: "use", address: top.address, chainKey: preferredChain, reason: `top-ranked address is a contract on ${preferredChain}` };
  }
  if (topCodeElsewhere.length === 1) {
    return {
      action: "use",
      address: top.address,
      chainKey: topCodeElsewhere[0],
      switched: true,
      reason: `the top-ranked address has no code on ${preferredChain}; it is a contract on ${topCodeElsewhere[0]}`,
    };
  }
  if (topCodeElsewhere.length > 1) {
    return {
      action: "refuse",
      reason:
        `the top-ranked address ${top.address} has no code on ${preferredChain}, and exists on ` +
        `${topCodeElsewhere.join(", ")} — the chain cannot be chosen from the site alone`,
    };
  }
  if (foundOnPreferred && substituteLooksMintable) {
    return {
      action: "use",
      address: foundOnPreferred.address,
      chainKey: preferredChain,
      skipped: [top],
      reason:
        `the top-ranked address ${top.address} is not a contract on any supported chain; using ` +
        `${foundOnPreferred.address} (score ${foundOnPreferred.score}), which is`,
    };
  }
  if (foundOnPreferred) {
    return {
      action: "refuse",
      skipped: [top],
      reason:
        `the top-ranked address ${top.address} is not a contract on ${preferredChain}, and the only ` +
        `candidate that is — ${foundOnPreferred.address} — does not look like an NFT or a mint contract`,
    };
  }
  return {
    action: "refuse",
    reason:
      `no candidate from that page is a contract on ${preferredChain} or any other supported chain ` +
      `(top address ${top.address})`,
  };
}

export async function resolveTarget(
  target: ParsedTarget,
  apiKey = "",
  preferredChain?: string
): Promise<ResolvedTarget | null> {
  const resolved = await resolveTargetUnchecked(target, apiKey, preferredChain);
  if (!resolved) return null;
  // A chain key this build cannot serve would otherwise throw deep inside
  // resolveRpcsForChain at mint time — long after the user committed to a run.
  // Refuse here so the caller can report an unresolvable target.
  return isSupportedChainKey(resolved.chainKey) ? resolved : null;
}

async function resolveTargetUnchecked(
  target: ParsedTarget,
  apiKey = "",
  preferredChain?: string
): Promise<ResolvedTarget | null> {
  switch (target.platform) {
    case "opensea": {
      if (target.contract) {
        // No third default. An assets URL always carries its chain, so reaching
        // this without one means the input was malformed — and returning
        // "ethereum" would put the mint on an arbitrary network. The `direct`
        // branch below already refuses in this case.
        const chainKey = target.chain || preferredChain;
        if (!chainKey) return null;
        return {
          platform: "opensea",
          contract: target.contract,
          chainKey,
          amount: target.amount,
          tokenId: target.tokenId,
          resolvedViaFallback: false,
        };
      }
      if (!target.slug) return null;

      // OpenSea first.
      try {
        const info = await resolveSlug(target.slug, apiKey, target.chain || preferredChain);
        const wanted = target.chain || preferredChain;
        const chainKey = wanted || info.chain;
        if (!chainKey) return null;
        // A slug can exist on several chains, and resolveSlug returns OpenSea's
        // primary contract regardless of the chain asked for. Pairing that
        // contract with a chain it is not on built the whole run against the
        // wrong network (de-bots + "base" resolved the Ethereum contract), so
        // refuse the pairing rather than assume.
        if (wanted && info.chain && chainSlug(info.chain) !== chainSlug(wanted)) {
          console.error(
            `[resolveTarget] "${target.slug}" is on ${chainSlug(info.chain)}, not ${chainSlug(wanted)} ` +
              `— refusing to pair a contract with a chain it is not on.`
          );
          return null;
        }
        return {
          platform: "opensea",
          contract: info.contractAddress,
          chainKey,
          slug: target.slug,
          amount: target.amount,
          resolvedViaFallback: false,
        };
      } catch (e) {
        swallow(e, "target-resolver.ts:resolveTargetUnchecked");
        // Fall through to Scatter — a bare slug is ambiguous.
      }

      // Fall through to Scatter — a bare slug is ambiguous. A Scatter outage
      // must resolve to "unresolvable", not throw out of resolveTarget (the
      // OpenSea branch above already swallows its own failures).
      try {
        const scatter = await getScatterCollection(target.slug);
        if (scatter) {
          const chainKey = chainKeyFromId(scatter.chainId);
          if (chainKey) {
            return {
              platform: "scatter",
              contract: scatter.address,
              chainKey,
              scatter,
              amount: target.amount,
              resolvedViaFallback: true,
            };
          }
        }
      } catch (e: any) {
        // Scatter unreachable — treat as not found, but SAY SO. Returning null
        // silently made an outage indistinguishable from a missing collection,
        // and the caller's message ("may not exist, or it needs an OpenSea API
        // key") sent the user to check the wrong thing.
        console.error(`[resolveTarget] Scatter API unreachable: ${e?.shortMessage ?? e?.message ?? e}`);
      }
      return null;
    }

    case "scatter": {
      if (!target.slug) return null;
      const scatter = await getScatterCollection(target.slug);
      if (!scatter) return null;
      const chainKey = chainKeyFromId(scatter.chainId);
      if (!chainKey) return null;
      return {
        platform: "scatter",
        contract: scatter.address,
        chainKey,
        scatter,
        amount: target.amount,
        resolvedViaFallback: false,
      };
    }

    case "manifold": {
      // A Manifold claim slug is NOT a contract address. Minting requires the
      // claim contract, which the API does not expose by slug. Refuse rather
      // than invent an address — a guessed contract is a signed transaction to
      // an address we made up.
      return null;
    }

    case "zora": {
      if (!target.contract) return null;
      // Same rule as `direct`: a Zora collect URL always names its chain, so
      // reaching this without one is malformed input, not a reason to guess.
      const chainKey = target.chain || preferredChain;
      if (!chainKey) return null;
      return {
        platform: "zora",
        contract: target.contract,
        chainKey,
        amount: target.amount,
        tokenId: target.tokenId,
        resolvedViaFallback: false,
      };
    }

    case "site": {
      if (!target.url) return null;
      // The only branch that silently defaulted a custom site to Ethereum.
      // A site URL carries no chain; guessing one can aim the mint at the wrong
      // network. Require an explicit or preferred chain, as the other branches do.
      let chainKey = target.chain || preferredChain;
      if (!chainKey) return null;
      const startChain = resolveChain(chainKey);
      if (!startChain) return null;
      // Reassigned when the chain comes from where the contract lives instead.
      let chain: NonNullable<ReturnType<typeof resolveChain>> = startChain;
      // True when the chain was taken from where the contract lives instead of
      // the chain the caller asked for — the wizard asks before spending on it.
      let chainSwitched = false;
      console.log(chalk.gray(`  ↳ Custom site: scanning ${target.url} for a mint contract…`));
      const scan = await scanWithBundles(target.url, 12_000, 8, 20);
      const candidates = scan?.candidates ?? [];
      // Contract-address checks are the honest tiebreaker: a live site may dump
      // hundreds of player-wallet EOAs into its API, so verify in ranked batches
      // rather than trusting the first 8 strings. Bounded to 40 reads, parallel
      // within each batch, returning the highest-ranked contract in order.
      const firstVerified = async (
        list: { address: string; score: number; source: string }[]
      ) => {
        const window = list.slice(0, 40);
        for (let i = 0; i < window.length; i += 8) {
          const batch = window.slice(i, i + 8);
          const ok = await Promise.all(batch.map((c) => isContract(c.address, chain.chainId)));
          const idx = ok.findIndex(Boolean);
          if (idx >= 0) return batch[idx];
        }
        return null;
      };
      // Layer 0: the site's own manifest. When a site publishes the contracts
      // it deploys (/api/protocol → addresses), that list outranks anything
      // recovered from the HTML or the bundles: those only prove an address
      // exists, not that it is the one this route mints from.
      const manifest = await fetchSiteManifest(target.url, { timeoutMs: 12_000 }).catch(() => null);
      let winner: { address: string; score: number; source: string } | null = null;
      if (manifest && Object.keys(manifest.addresses).length) {
        const hints = routeHints(target.url);
        const listed = Object.entries(manifest.addresses).map(([key, address]) => ({
          key, address, score: scoreManifestKey(key, hints),
        })).sort((a, b) => b.score - a.score);
        console.log(
          chalk.gray(
            `  ↳ Site manifest lists ${listed.map((l) => `${l.key}=${l.address.slice(0, 10)}…`).join(", ")}`
          )
        );
        if (manifest.chainId && manifest.chainId !== chain.chainId) {
          console.log(
            chalk.yellow(
              `  ⚠ That manifest is for chain ${manifest.chainId}, not ${chain.chainId} (${chain.name}).`
            )
          );
        }
        const verified = await firstVerified(
          listed.map((l) => ({ address: l.address, score: l.score, source: `manifest:${l.key}` }))
        );
        if (verified) {
          const key = listed.find((l) => l.address.toLowerCase() === verified.address.toLowerCase())?.key;
          console.log(
            chalk.gray(
              `  ✓ Site manifest contracts are readable on ${chain.name}; using ${key ?? verified.address}` +
                (hints.length ? ` (route "${hints[0]}")` : "")
            )
          );
          winner = verified;
        }
      }
      if (!winner) winner = await firstVerified(candidates);
      // Layer 2: a contract that only appears after hydration (in an API JSON
      // response, not in the HTML or bundles) is invisible to static scanning.
      // Open installed Chrome read-only, harvest same-origin XHR addresses and
      // verify them on-chain before trusting any of them.
      if (!winner && findBrowserExecutable()) {
        console.log(
          chalk.gray("  ↳ Static scan found no verified contract — trying dynamic browser discovery…")
        );
        const probe = await probeInjectedSite(target.url, new Wallet(Wallet.createRandom().privateKey), {
          chainId: chain.chainId, timeoutMs: 12_000, discoveryOnly: true,
        });
        if (probe?.addresses?.length) {
          winner = await firstVerified(
            probe.addresses.map((address, i) => ({
              address, score: 100 - i, source: "browser-xhr",
            }))
          );
        }
      }
      // "Has code on this chain" is not "is this drop's contract". Before trusting
      // the winner — or giving up because there is none — check whether it is the
      // address the site ranked first, and if it is not, find out where that
      // address actually lives. A page that names an Ink contract while we were
      // asked about Base has an answer; "no contract found" was not it.
      const top = candidates[0];
      const winnerIsTop = !!winner && !!top && top.address.toLowerCase() === winner.address.toLowerCase();
      if (top && !winnerIsTop) {
        const elsewhere = await chainsWithCode(
          top.address,
          CHAINS.filter((c) => c.chainId !== chain.chainId).map((c) => c.chainId)
        );
        const topCodeElsewhere = elsewhere.map((id) => chainKeyFromId(id)).filter((k): k is string => !!k);
        const sub = winner
          ? await verifyContract(winner.address, chain.chainId).catch(() => null)
          : null;
        const decision = chooseSiteContract({
          ranked: candidates,
          preferredChain: chainKey,
          foundOnPreferred: winner,
          topCodeElsewhere,
          substituteLooksMintable: !!sub?.isContract && sub.standard !== "unknown",
        });
        console.log(
          decision.action === "use"
            ? chalk.yellow(`  ⚠ ${decision.reason}`)
            : chalk.red(`  ✗ ${decision.reason}`)
        );
        if (decision.action === "refuse" || !decision.address || !decision.chainKey) return null;
        if (decision.switched) {
          // The chain is a property of the contract, not a preference: the site
          // named this address and it only has code on one chain, so use that one
          // and say so out loud rather than aiming the run somewhere else.
          console.log(
            chalk.gray(
              `  ↳ Using ${decision.address} (score ${top.score}) on ${resolveChain(decision.chainKey)?.name ?? decision.chainKey}`
            )
          );
        }
        const sameTop = top.address.toLowerCase() === decision.address.toLowerCase();
        winner = {
          address: decision.address,
          score: sameTop ? top.score : winner?.score ?? 0,
          source: winner?.source ?? "site-top",
        };
        chainKey = decision.chainKey;
        chainSwitched = decision.switched === true;
        // Later layers (the browser fallback) read the chain too.
        chain = resolveChain(chainKey) ?? chain;
      }
      if (!winner) return null;
      const found = winner;

      console.log(
        chalk.gray(
          `  ✓ Site scan found verified contract ${found.address} (score ${found.score}, ${found.source}).`
        )
      );

      // A contract that answers nothing is not always the end of the story: the
      // drop may gate minting behind an off-chain puzzle. Ask the site, and say
      // so, instead of leaving the user with "no usable selector".
      const gate = await detectChallengeGate(target.url).catch(() => null);
      const hint = gate ? challengeGateHint(gate) : null;
      if (hint) console.log(chalk.yellow(`  ⚠ ${hint}`));
      return {
        platform: "direct",
        contract: found.address,
        chainKey,
        amount: target.amount,
        resolvedViaFallback: true,
        viaSite: true,
        ...(chainSwitched ? { chainFromContract: true } : {}),
        ...(hint ? { challengeGated: gate?.base ?? undefined } : {}),
      };
    }

    case "direct": {
      if (!target.contract) return null;
      // An explicit chain on the target wins; preferredChain is the fallback.
      // Ignoring preferredChain here meant `resolveTarget(t, "", "base")` on a
      // bare address silently returned ethereum.
      //
      // There is no third default: with neither a chain on the input nor a
      // preferredChain from the caller, the chain is genuinely unknown and
      // returning a guess would put the mint on an arbitrary network.
      const chainKey = target.chain || preferredChain;
      if (!chainKey) return null;
      return {
        platform: "direct",
        contract: target.contract,
        chainKey,
        amount: target.amount,
        resolvedViaFallback: false,
      };
    }
  }
}

export { isSlug };
