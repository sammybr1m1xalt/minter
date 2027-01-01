// Chain registry — everything chain-specific lives here so adding a new
// network is a single entry instead of hunting for hardcoded values.
//
// `key` is the identifier used in three places, and they must match:
//   1. the OpenSea GraphQL `chain` field (opensea-gql.ts)
//   2. the `--chain` CLI option
//   3. the `CHAIN` env var
//
// OpenSea confirmed support for Robinhood Chain (opensea.io/discover/chain/robinhood),
// so the existing OpenSea-based mint flow works on it unchanged — only the RPC
// (in .env) and the explorer links (resolved here) differ from Base.

import { JsonRpcProvider, formatUnits } from "ethers";

export interface ChainProfile {
  key: string;          // OpenSea id + --chain value + CHAIN env value
  chainId: number;      // EVM network chain id
  name: string;         // human label
  explorer: string;     // block explorer base URL, NO trailing slash
  nativeSymbol: string;
  /** Decimals of the native gas token. Defaults to 18 when omitted. */
  nativeDecimals?: number;
  rpc: {
    alchemyHost?: string; // Alchemy host for this network (docs/reference)
    public: string[];     // public RPC + sequencer endpoints
  };
  /**
   * A read whose answer MUST have changed between two blocks, used by
   * `minter doctor` to prove the RPC honours historical `eth_call`.
   *
   * The Ink endpoint accepts a block tag and answers from latest state, so a
   * past-state read looks perfectly successful and is silently wrong. Probing
   * with a monotonic counter is the only way to tell the two apart.
   */
  historyCanary?: { to: string; data: string; label: string };
}

/**
 * OpenSea's slug for a chain, when it is not our own key.
 *
 * Our keys are ours (`--chain bnb`, `CHAIN=bnb`), and OpenSea's are not: it calls that
 * chain `bsc`. Every OpenSea path is `/api/v2/chain/{slug}/…`, and one unmatched slug is
 * not a degraded read — it is a 400 that looks like "this chain has no swaps, no market
 * cap, no liquidity":
 *
 *   GET /api/v2/chain/bnb/token/0x0e09…ce82  →  400 Unrecognized chain: bnb
 *   GET /api/v2/chain/bsc/token/0x0e09…ce82  →  200 {"chain":"bsc","symbol":"Cake",…}
 *
 * That is why `swapSupported("bnb")` answered false for a chain OpenSea supports, and why
 * the market-cap, liquidity and profit gates were blind there. One table, consulted by
 * everyone who builds an OpenSea path, is the only version of this that stays true.
 */
const OPENSEA_SLUGS: Record<string, string> = {
  bnb: "bsc",
};

/** The slug OpenSea knows this chain by. Unknown keys are passed through unchanged. */
export function openseaChainSlug(chainKey: string): string {
  const k = String(chainKey ?? "").trim().toLowerCase();
  return OPENSEA_SLUGS[k] ?? k;
}

export const CHAINS: ChainProfile[] = [
  {
    key: "ethereum",
    chainId: 1,
    name: "Ethereum",
    explorer: "https://etherscan.io",
    nativeSymbol: "ETH",
    rpc: {
      alchemyHost: "eth-mainnet.g.alchemy.com",
      public: [
        "https://ethereum-rpc.publicnode.com",
        "https://eth.merkle.io",
        "https://cloudflare-eth.com",
      ],
    },
  },
  {
    key: "base",
    chainId: 8453,
    name: "Base",
    explorer: "https://basescan.org",
    nativeSymbol: "ETH",
    rpc: {
      alchemyHost: "base-mainnet.g.alchemy.com",
      public: [
        "https://mainnet.base.org",
        "https://base-rpc.publicnode.com",
        // Send-only (rejects eth_chainId/eth_call) but the fastest inclusion
        // path — planRpcs keeps it for blasting and never reads from it.
        "https://mainnet-sequencer.base.org",
      ],
    },
  },
  {
    key: "robinhood",
    chainId: 4663,
    name: "Robinhood Chain",
    explorer: "https://robinhoodchain.blockscout.com",
    nativeSymbol: "ETH",
    rpc: {
      alchemyHost: "robinhood-mainnet.g.alchemy.com",
      public: [
        "https://rpc.mainnet.chain.robinhood.com",
        "https://sequencer.mainnet.chain.robinhood.com",
      ],
    },
  },
  {
    // Arc Chain (Circle) — verified live 2026-11-08: chain id 5042 (0x13b2),
    // USDC is the native gas token, sub-second finality.
    // Public endpoints answered eth_chainId anonymously with no API key.
    key: "arc",
    chainId: 5042,
    name: "Arc",
    explorer: "https://explorer.arc.io",
    nativeSymbol: "USDC",
    nativeDecimals: 6,
    rpc: {
      alchemyHost: "arc-mainnet.g.alchemy.com",
      public: [
        "https://rpc.mainnet.arc.io",
        "https://rpc.drpc.mainnet.arc.io",
      ],
    },
  },
  {
    // Ink mainnet — verified live 2026-11-25: eth_chainId 0xdef1 = 57073 and
    // eth_getLogs answered on https://rpc-gel.inkonchain.com. No alchemyHost is
    // listed because "ink-mainnet.g.alchemy.com" was never verified; an invented
    // host would fail only at run time, so the public endpoint is the entry.
    key: "ink",
    chainId: 57073,
    name: "Ink",
    explorer: "https://explorer.inkonchain.com",
    nativeSymbol: "ETH",
    // totalSupply() on the PressINK drop: rose 0 → 10,000 during the mint.
    historyCanary: {
      to: "0x37c3F265AF800D9459D5659d8ff0d0c7C4784A53",
      data: "0x18160ddd",
      label: "PressINK totalSupply()",
    },
    rpc: {
      public: [
        // Both official gateways, because one of them goes unhealthy on its own: on
        // 2026-12-23 rpc-gel answered every call with
        // `503 no backend is currently healthy to serve traffic` while rpc-ten served
        // the same calls in 200 ms. With one URL, a degraded gateway is indistinguishable
        // from a contract that cannot be read — the report said "code 0 bytes".
        "https://rpc-gel.inkonchain.com",
        "https://rpc-ten.inkonchain.com",
        // Kept last and read-only-never: this endpoint rejects eth_call outright
        // (`-32601 the method eth_call does not exist/is not available`), so it can
        // only ever be a last resort for chainId/blockNumber.
        "https://ink.drpc.org",
      ],
    },
  },
  {
    // Longyu mainnet — user-supplied, verified live 2026-11-25:
    // eth_chainId 0xa3480 = 668800, explorer answered HTTP 200. BNB is the
    // gas token (supplied by the user; not verifiable from JSON-RPC).
    // OpenSea's live /api/v2/chains does NOT list "longyu", so only the
    // chain-agnostic paths (RPC, explorer links, generic mint probing) apply;
    // do not claim OpenSea stage/payload support on this chain.
    key: "longyu",
    chainId: 668800,
    name: "Longyu",
    explorer: "https://explorer.longyu.network",
    nativeSymbol: "BNB",
    rpc: {
      public: ["https://rpc.longyu.network"],
    },
  },
  {
    // BNB Chain (formerly Binance Smart Chain) — chain id 56 (0x38), BNB gas.
    // The internal key is "bnb"; "bsc" remains an input alias in
    // target-resolver.ts. OpenSea chain/payload support is not assumed: if
    // OpenSea does not list this network, only the chain-agnostic paths
    // (RPC, explorer links, generic mint probing, --hot) apply.
    key: "bnb",
    chainId: 56,
    name: "BNB Chain",
    explorer: "https://bscscan.com",
    nativeSymbol: "BNB",
    rpc: {
      alchemyHost: "bnb-mainnet.g.alchemy.com", // docs only — public form below
      public: [
        "https://bsc-rpc.publicnode.com",
        "https://bsc-dataseed.bnbchain.org",
        // Public endpoint, not a keyed Alchemy URL — verify eth_chainId if
        // relying on it for a contested mint.
        "https://bnb-mainnet.g.alchemy.com/public",
      ],
    },
  },
  {
    // Soneium mainnet — verified live 2026-11-08: chain id 1868 (0x74c), ETH
    // gas, SeaDrop singleton deployed at the same address as every other chain
    // (eth_getCode returned bytecode). OpenSea lists it as "soneium" in
    // /api/v2/chains, explorer https://soneium.blockscout.com.
    // All three endpoints below answered eth_chainId anonymously.
    // NOTE: Etherscan V2 does NOT support chainid 1868, so ABI-driven minting on
    // Soneium depends on Sourcify alone (abi-mint tries Etherscan first only
    // when a key is set, then falls through to Sourcify).
    key: "soneium",
    chainId: 1868,
    name: "Soneium",
    explorer: "https://soneium.blockscout.com",
    nativeSymbol: "ETH",
    rpc: {
      alchemyHost: "soneium-mainnet.g.alchemy.com",
      public: [
        "https://rpc.soneium.org",
        "https://soneium-rpc.publicnode.com",
        "https://soneium.drpc.org",
      ],
    },
  },
  {
    // X Layer (OKX) mainnet — verified live 2026-12-23: eth_chainId 0xc4 = 196,
    // OKB is the gas token (18 decimals), OKLink is the explorer. OpenSea's live
    // /api/v2/chains does NOT list it, so only the chain-agnostic paths apply here
    // (RPC, explorer links, generic mint probing, --hot, --classify, LP with an
    // explicit --factory); do not claim OpenSea stage/payload support.
    //
    // Endpoints come from chainlist.org/chain/196 (the canonical list) and are
    // ordered by probes taken from this machine, not by chainlist's own ranking —
    // three of its eleven entries never answered, and one answered only once:
    //   • rpc.ankr.com/xlayer 403 · lb.routeme.sh/rpc/evm/196 429 ·
    //     endpoints.omniatech.io/v1/xlayer/… 521            — dropped, unusable
    //   • 196.rpc.thirdweb.com gives eth_chainId then 429s everything else
    //   • api.blockvectra.com gateway needs a key for eth_getLogs and has no
    //     past-state eth_call, so it cannot be read from
    //   • rpc.nodeflare.app/xlayer/public answers curl and then 403s the JSON-RPC
    //     probe ethers sends ("non-JSON response"), so `minter doctor` reported it
    //     as a blocker — a flaky entry in the pool is worse than a shorter pool
    // The four kept below all answered eth_chainId, eth_blockNumber, a 20-block
    // eth_getLogs and an eth_call 5,000 blocks back, through ethers and through
    // `--doctor`. cold → warm latency: 102→51ms sentio · 151→89ms drpc ·
    // 257→208ms okx · 690→244ms xlayer.tech
    key: "xlayer",
    chainId: 196,
    name: "X Layer",
    explorer: "https://www.oklink.com/xlayer",
    nativeSymbol: "OKB",
    // Wrapped OKB totalSupply(): 291,376…e18 200,000 blocks back against 289,633…e18
    // at latest. It moves in both directions as OKB is wrapped and unwrapped, which
    // is all the canary needs — an endpoint that answers past-state reads from
    // latest returns the same number twice and must be caught.
    historyCanary: {
      to: "0xe538905cf8410324e03a5a23c1c177a474d59b2b",
      data: "0x18160ddd",
      label: "WOKB totalSupply()",
    },
    rpc: {
      public: [
        "https://xlayer-mainnet.rpc.sentio.xyz", // fastest of the five; eth_getLogs 129ms
        "https://xlayer.drpc.org",               // 151ms cold; logs 298ms
        "https://xlayerrpc.okx.com",             // official; 257ms cold, logs 356ms
        "https://rpc.xlayer.tech",               // official; slow cold, 244ms warm
      ],
    },
  },
];


// Fallback explorer for chains not in CHAINS. Basescan is used because it is
// the most common non-Ethereum explorer in this set; unknown chains still get
// a working (if possibly wrong) link rather than a broken one.
const DEFAULT_EXPLORER = "https://basescan.org";

// Input aliases that are not themselves chain keys. Normalising here (rather
// than in each CLI branch) means --chain bsc, "0x… on bsc" and CHAIN=bsc all
// resolve to the same BNB Chain profile.
const CHAIN_KEY_ALIASES: Record<string, string> = {
  bsc: "bnb",
  "x-layer": "xlayer",
};

// Resolve a chain by its numeric chainId (from the live network) or by its
// string key (--chain / CHAIN). Returns undefined for unknown chains.
export function resolveChain(
  idOrKey: string | number | bigint | null | undefined
): ChainProfile | undefined {
  if (idOrKey === null || idOrKey === undefined) return undefined;
  if (typeof idOrKey === "string") {
    const raw = idOrKey.trim().toLowerCase();
    const key = CHAIN_KEY_ALIASES[raw] ?? raw;
    return CHAINS.find((c) => c.key === key);
  }
  const id = Number(idOrKey);
  return CHAINS.find((c) => c.chainId === id);
}

/** Convert a numeric chain id to our internal chain key. */
export function chainKeyFromId(chainId: number): string | null {
  const c = resolveChain(chainId);
  return c?.key ?? null;
}

// ── OpenSea chain key mapping ────────────────────────────────────────────────
// Maps our internal chain keys to OpenSea's chain identifiers.
// Verified against the live /api/v2/chains list (2026-11-05), which is
// authoritative over the docs' ChainIdentifier enum (the docs list 26 and are
// missing arc, which the live API returns).
// Unknown keys pass through unchanged.
const OS_CHAIN: Record<string, string> = {
  ethereum: "ethereum",
  base: "base",
  polygon: "polygon",   // live API uses "polygon"; the old "matic" is stale
  arbitrum: "arbitrum",
  optimism: "optimism",
  "zora-network": "zora",
  avalanche: "avalanche",
  robinhood: "robinhood",
  arc: "arc",
  soneium: "soneium",
};

/** Convert our internal chain key to OpenSea's GraphQL chain identifier. */
export function osChain(chainKey: string): string {
  return OS_CHAIN[chainKey] || chainKey;
}

// Build a block-explorer tx URL for whatever chain we're on. Accepts either the
// numeric chainId (preferred — it's authoritative) or the string key. Falls back
// to Basescan for unknown chains so links are never broken silently.
/** Decimals of a chain's native gas token (18 unless stated otherwise). */
export function nativeDecimalsFor(chainId: number): number {
  return resolveChain(chainId)?.nativeDecimals ?? 18;
}

/** Format a native-token amount in whole units for display. */
export function formatNative(wei: bigint, chainId: number): string {
  return formatUnits(wei, nativeDecimalsFor(chainId));
}

export function explorerTx(
  idOrKey: string | number | bigint | null | undefined,
  txHash: string
): string {
  const profile = resolveChain(idOrKey);
  const base = profile?.explorer ?? DEFAULT_EXPLORER;
  return `${base}/tx/${txHash}`;
}
