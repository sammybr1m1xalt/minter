# Adding a chain

[← Back to the README](../README.md)

---

Most chain-specific behaviour lives in [`src/chains.ts`](../src/chains.ts). The
wizard's chain picker, `--chain`, `--hot`, `--doctor`, `--fcfs`, `--eligibility`,
`--reveal-scan` and RPC resolution all derive their chain lists from `CHAINS`,
so a **valid** entry there is what makes a chain appear everywhere. A few static
lists still need one line each: `RPC_URL_<KEY>` in `.env.example` (and your own
`.env`), the masked-env list in `src/logger.ts`, and the currency sentinels in
`src/site-scanner.ts`. The BNB Chain row in the table above is a worked example.

## 1. Add the profile to `CHAINS`

```ts
{
  key: "mychain",            // must match the OpenSea GQL `chain` field, the
                             // `--chain` value, and the `CHAIN` env value
  chainId: 12345,
  name: "My Chain",
  explorer: "https://explorer.mychain.io",   // NO trailing slash
  nativeSymbol: "ETH",       // used for display and the sell cost floor
  rpc: {
    alchemyHost: "mychain-mainnet.g.alchemy.com",  // documentation only
    public: [
      "https://rpc.mychain.io",
      // A send-only endpoint (rejects eth_chainId/eth_call) is kept for
      // blasting and never read from — mark it with a comment.
    ],
  },
},
```

## 2. Add it to `OS_CHAIN` if OpenSea spells it differently

`OS_CHAIN` maps your internal key to OpenSea's chain identifier. Most chains are
identity mappings and can be omitted; add one only when they differ (for example
`"zora-network": "zora"`). Unknown keys pass through unchanged.

## 3. Add `RPC_URL_<KEY>` to `.env.example`

Uppercase the key: `RPC_URL_MYCHAIN=`. Add it to your own `.env` too. If the
network has nicknames, add them to `CHAIN_KEY_ALIASES` in `src/chains.ts` (so
`--chain`, `CHAIN` and CLI branches accept them) and to `CHAIN_ALIASES` in
`src/target-resolver.ts` (so pasted links like `0xabc… on bsc` resolve). BNB
Chain's `bsc` alias is the worked example.

## 4. Add currency sentinels to the site scanner (optional)

[`src/site-scanner.ts`](../src/site-scanner.ts) keeps per-chain currency addresses in
`NATIVE_TOKEN_SENTINELS` and `WRAPPED_NATIVE_TOKENS`, so a marketplace's own
currency address is never mistaken for a collection contract. Add an entry if
your chain's native token has a contract of its own (as Arc's USDC does) or if it
has a wrapped native token (BNB Chain's WBNB is in `WRAPPED_NATIVE_TOKENS`).

## 5. What the site scanner looks at

- **The shell HTML**, including `data-api` / `data-endpoint` / `<form action>`
  paths, not just bundle text.
- **Every script and chunk**, breadth-first. Literal paths (`import()`,
  `new URL(..., import.meta.url)`, quoted assets) and webpack's numeric ids —
  the latter resolved through the runtime's own filename function. The two
  halves live in different files (`.u` in the runtime chunk, `.e(480)` in the
  entry chunk), so that resolution needs two passes.
- **Embedded base64 JSON** — `data:application/json;base64,…` is decoded first;
  base64 never contains the characters of an address.
- **API endpoints**, including absolute and protocol-relative URLs, re-anchored
  at the app root derived from the page URL *and* from the page's own links.

## 6. How candidates are ranked

Evidence is weighted: a mint control beats a strong JSON key, which beats a
contracts list, which beats frequency, which beats a script blob, which beats
bare text. Three corrections keep shared addresses from winning:

- **Currency sentinels** (native identifier, wrapped native) are excluded.
- **Shared infrastructure** — Seaport 1.1/1.5/1.6, the conduit controller,
  OpenSea's fee recipient — is *demoted*, not excluded: they are real contracts,
  so they stay on the list but cannot outrank the collection.
- **Weak parent keys** — an address inside `paymentTokens` / `pricingCurrencies`
  is a token even when its own key is the ambiguous `address`.

Separately, junk that only wears an address's shape is dropped before ranking. A
40-hex window slides over bytecode and arithmetic constants as readily as over
addresses, so bytecode prologues (`6080604052`), long single-nibble runs
(`0xffff…`, `0x8e38e38e…`) and repeated blocks are not candidates at all. A
vanity address is deliberately *not* filtered — it is indistinguishable from a
real one by shape, and the ranking already demotes what it cannot identify.

Responses are capped at 5 MB and reported as truncated rather than silently
incomplete, and the scan stops early only on a *decisive* signal — a strong body
that names something which is not platform infrastructure.

## Things that will not work automatically

- **OpenSea must list the chain.** Check `GET /api/v2/chains`. If OpenSea does
  not serve drops there, the FCFS path has nothing to fetch. Adding the chain
  locally does not make OpenSea support it.
- **The SeaDrop singleton must be deployed.** Public mints read price, fee
  recipient and per-wallet limit from the contract itself; if the canonical
  SeaDrop address has no code on your chain, there is nothing to read.
- **ABI lookups.** Sourcify is tried first (no key, covers most verified
  contracts) and Etherscan V2 second (needs `ETHERSCAN_API_KEY`). Sourcify uses
  the chain ID directly in its URL, so it needs no per-chain map. Etherscan V2
  does not support every chain — Soneium (1868) is one it rejects.
- **Explorer links** fall back to Basescan for unknown chains rather than
  breaking, so a missing entry degrades gracefully but points at the wrong site.

## Verifying a new chain before you rely on it

```bash
# Does OpenSea list it?
curl -H "X-API-KEY: $OPENSEA_API_KEY" https://api.opensea.io/api/v2/chains

# Is the canonical SeaDrop singleton deployed?
#   SeaDrop: 0x00005EA00Ac477B1030CE78506496e8C2dE24bf5
cast code 0x00005EA00Ac477B1030CE78506496e8C2dE24bf5 --rpc-url <your-rpc>

# Do the public endpoints answer eth_chainId?
curl -X POST <your-rpc> -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'
```

---
