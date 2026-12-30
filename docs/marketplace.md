# Marketplace and reveal tools

[← Back to the README](../README.md)

---

## Drop URI history (`--drop-uri`)

    minter --drop-uri [--from-block n] [--to-block n] [--blocks n] [--top n]

SeaDrop's `updateDropURI(string)` only emits — it stores nothing and has no
getter — so the metadata pointer exists on-chain **only as a log**. This reads
`DropURIUpdated(address indexed nftContract, string newDropURI)` from Etherscan's
ranged `getLogs` (public RPCs refused the large range), and prints the NFT
contract, block and URI.

`topic0` is computed from the real event declaration in SeaDrop's
`SeaDropErrorsAndEvents.sol`, not typed from memory. The chain stores the
pointer, not the metadata — resolve the URI separately. An unanswered scan
prints `UNKNOWN` and exits 2, never "no such event". Etherscan caps a page at
1000 results; a full page is reported as truncated rather than complete.

## Reveal scan (`--reveal-scan`)

    minter --reveal-scan <contract> [--chain <key>] [--rpc <url>]
           [--blocks <n>] [--no-deep] [--ids 1,2,3] [--gateway <url>] [--opensea]
           [--ipfs <link>]

Answers whether a drop's token-id → artwork mapping is actually private. It
reads only public data and does not try to reach anything that is not already
world-readable. With no `--chain`, `CHAIN` from `.env` is the default (it used
to ignore it and always read Ethereum).

By default it also runs **deep discovery**: it fetches the verified ABI and
calls every no-arg view getter whose name suggests a pointer — so a collection
that publishes `baseTokenURI()`, `metadataURI()` or a `metadataRenderer()`
address is no longer reported as UNKNOWN just because it has no `baseURI()`.
Address-valued getters are followed one hop. Events carrying a string payload
are decoded over `--blocks` recent blocks (default 2000), with Etherscan's
ranged `getLogs` as the Ethereum fallback. Every pointer found is printed with
its source, then resolved like any other CID. `--no-deep` restores the old
three-getter behaviour.

The checks, in order:

  1. `baseURI` trailing slash — the reveal switch. No slash means every token
     returns one placeholder and there is no per-token metadata to find.
  2. `contractURI` — often carries a metadata base or the token directory.
  3. `tokenURI(id)` sample — distinct values while `baseURI` is hidden means
     per-token metadata is already being served.
  4. IPFS/Arweave resolution — the high-value one. A CID resolving to a
     *directory* of per-token JSONs is the full mapping, published, whether or
     not the contract calls itself revealed. A CID resolving to one JSON is
     just the placeholder. Directory indexes are read as a bounded prefix
     (256KB) because a 10,000-entry index is megabytes.
  5. A bounded log sweep (`--blocks`) for `ipfs://` / `ar://` references.

Verdicts: `HIDDEN`, `PARTIAL`, `PUBLIC`, `UNKNOWN`. Exit codes are the
scanner's contract: `0` nothing leaked, `1` leaked (`PUBLIC`), `2` could not
tell. "Could not tell" must not read as clean — an unreachable RPC is not
evidence that a drop is hidden.

Every CID the scan resolves is printed with a `view:` line carrying a URL that
actually serves it, so a finding is directly openable rather than a bare
`ipfs://` string.

`--ipfs <link>` views a link without a contract — an `ipfs://` or `ar://` URL,
a bare CID, a gateway URL, or a path into a directory (`ipfs://<cid>/1` fetches
token 1's JSON, not the directory):

    minter --reveal-scan --ipfs ipfs://QmeSjSinHpPnmXmspMjwiXyN6zS4E9zccariGR3jxcaWtq

It prints the kind (`directory`, `file`, `unfetchable`), a serving URL, the
entry count and a sample. A single file is not automatically the placeholder —
that depends on whether every id returns the same document. `unfetchable` means
no gateway answered, which is not the same as "does not exist".

## Rarity (`--rarity`)

    minter --reveal-scan <contract> --rarity [--limit n] [--top n] [--pick n]
    minter --reveal-scan --ipfs ipfs://<cid> --rarity

Turns a PUBLIC finding into a target list. It reads only the mapping the
contract already publishes — nothing new is discovered — and scores each token
as the sum over its traits of `scored / count`. Higher = rarer.

- `--limit` defaults to 100 (`0` = everything). It bounds ATTEMPTS, not
  successes: measured on BAYC, 100 attempts scored ~10 and 500 attempts scored
  ~3, because the gateways throttle a single IP. The cache is what makes a
  large table accumulative rather than a single long run.
- A collection whose `tokenURI(id)` embeds the JSON as a `data:` URI needs no
  CID at all. The reveal scan detects it, and `--rarity` scores directly from
  on-chain `tokenURI` reads with the same spread sample, coverage and refusal
  rules. It reports the source as `on-chain tokenURI` rather than a directory.
- A collection that publishes ONE metadata file instead of a directory of
  per-token files is read too: if the directory has no numeric entries, the
  single `.json` file is tried (array, `{tokens: [...]}`, or keyed by id), and
  a bare FILE CID is tried as the file itself.
  It is refused — not scored — unless at least one token carries a trait, so a
  pre-reveal placeholder file reads as no data rather than as a trait-less
  collection.
- The sample is spread across the whole id range, not a contiguous prefix — a
  prefix is a strange target set and is biased if a collection mints in trait
  order.
- Scored tokens are cached in `.minter-cache/rarity/<cid>.json`, so a throttled
  run resumes instead of refetching what it already read.
- `--top <n>` (default 20) lists the rarest; `--pick <n>` prints a ready
  `--token-id` command for the nth rarest, which is the position trigger.

Honest by construction: it prints `listed`, `attempted`, `scored`, `failed` and
`cache`, and anything under 100% coverage is labelled a lower bound. Frequencies
use the scored set as the denominator, never total supply — mixing the two would
make a partial crawl look like a complete one.

Traits are read per ERC-8495's metadata schema: `value` is REQUIRED (string or
number) and `trait_type` SHOULD be present, so an entry with a value but no name
is counted, not dropped. `display_type` decides how a value is read —
`number`, `boost_number`, `boost_percentage` are numeric, `date` is a timestamp,
and an unrecognised value is treated as absent, as the schema requires.

**`date` traits are excluded from the score.** A timestamp is usually unique per
token, so scoring it by frequency would hand every token the maximum possible
score for the wrong reason. They are listed on the token but reported as
`excluded`, not silently counted.

Entries with no usable `value`, or an unknown `display_type`, are reported on an
`ignored:` line rather than disappearing into the counts.

Rarity is a property of the metadata, not a market value.

## Listings (`--listings`, `--snipe`, `--buy`)

    minter --reveal-scan <contract> --rarity --slug <slug> --listings
    minter --reveal-scan <contract> --rarity --slug <slug> --snipe --token-id N [--yes]
    minter --snipe [contract|ipfs-link] --token-id 1,2,3 [--count 2] [--yes]
    minter --snipe [contract|ipfs-link] [--token-id N] [--slug S] [--yes]

A trailing numeric positional after `--snipe` is also read as the token id, so
`--reveal-scan <contract> --snipe 3255` is the same as adding `--token-id 3255`.
`--buy <tokenId>` is an alias for `--snipe --token-id <tokenId>`. Both forms
route to `src/snipe-cli.ts`, which owns every money-moving step. With a token
id it scrapes metadata and the listing for that id ALONE and does not build a
rarity table; with no id it runs the read-only rarity report first and asks
which reported+listed id to buy. Rarity percentile is `UNKNOWN` in the
targeted form — one token cannot establish trait frequencies.

In the window this is the **Snipe** action: **Token id** in Details *is* the `--buy N`
form — fill it and the run scrapes that id's metadata and listing and buys it — and
**Collection slug** sits beside it, always visible, because a contract address that
resolves to several OpenSea collections is refused rather than guessed at. Both used to
be folded under "More options", which meant the window could stop a run by asking for a
slug it never showed.

Once the table knows which ids are rare, `--listings` asks whether they are
already listed, and for how much. The price is printed **in the rarity row**,
next to that token's score and traits — not in a separate list you have to
cross-reference by hand. `not listed` is printed as `not listed`, never as
`listed not listed`; a price whose decimals are unknown stays labelled rather
than being divided by a guessed exponent.

    GET /api/v2/listings/collection/{slug}/nfts/{tokenId}/best

A 404 with `No listings found` is a real "not listed", not an error. An
auth failure is reported as `could not read (HTTP 401 — API key rejected)` and
never collapsed into "not listed" — that misreading is the expensive one.

`--buy <tokenId>` vends the buy transaction
(`POST /api/v2/listings/fulfillment_data`), quotes gas, asks, and sends. It
loads the wallet through the wizard's own loader, so an encrypted
`wallets.json` works unchanged (`WALLETS_PASSPHRASE`, or an interactive prompt).

Prices come from ONE collection-level listing page, not one request per row,
and the cheapest order per token wins. Listed ids are added to the rarity
sample in the same pass, so a cheap listed token gets a real rarity score next
to its price instead of a bare "listed" line with no context. A `rare + listed`
table collects those rows. No OpenSea key means prices stay unknown — never
"not listed".

Multiple ids enter BATCH mode: `--token-id` is repeatable, comma-separated, or
just a row of numeric positionals. One reveal scan and one collection listing
page probe them all; any requested id **missing from that 200-result page** is
probed individually through the same `/nfts/{id}/best` endpoint (four at a
time), so a listed token beyond the first page is no longer reported
"not listed" and dropped from the batch. The report shows each token's traits
and price, then asks which ones to buy: a **count** (`2` = first two listed), the
**printed ids** (`2253, 2255`), the word `all`, or `0`/blank to cancel. A bad
entry is re-prompted rather than aborting the scan (`--count N` is the headless
form). The exact ids selected for the single transaction are printed before
confirmation. The chosen orders are re-read, then bought in
ONE transaction via
`POST /api/v2/listings/cross_chain_fulfillment_data` with the exact listing
hashes and same-chain native payment. Verified live with two orders: one tx to
Seaport using `fulfillAvailableAdvancedOrders` (`0x87201b41`). A response with
more than one transaction is refused rather than half-broadcast; cross-chain
swaps need extra steps and are not sent here.
`fulfillAvailableAdvancedOrders` may skip unavailable orders (`maximumFulfilled`),
so the receipt must be checked to see how many actually filled. The spend
path now waits for a bounded receipt and reads ERC-721/ERC-1155 transfer logs
to the buyer; a mined transaction missing one of the chosen ids is reported as
`fulfillment failed`, never as a clean success. A timeout stays `timeout`.

Both snipe forms load the wallet exactly as the wizard does, re-read the
token's listing, walk RPC endpoints until one answers with the right chain id,
estimate gas with the buyer as `from`, check that the wallet covers price +
gas, fetch the Seaport buy payload, and only then ask for confirmation. The
listing states its chain: when `--chain` was not given, that chain wins and its
RPCs are re-resolved before the balance read, so a wallet funded on Robinhood is
not declared underfunded because `CHAIN` in `.env` says `ethereum`. An explicit
`--chain` is honoured, and a listing on a different chain is refused by name.
The targeted buy exits `2` when nothing was sent (`0` only on a broadcast tx).
The same chain-from-listing rule applies to the read-only report paths
(`--snipe <slug> --listings` and `--reveal-scan <contract> --rarity --listings`):
the collection listing page is read before the contract scan, so the reveal
scan talks to the chain the collection actually lives on. No wallet is loaded
for a plain `--reveal-scan --rarity --listings` run — that path only reports
prices. Only ids actually listed on OpenSea can be bought;
in the picker form they must also be present in the reported rarity table.

The independent reads in the reveal scan (baseURI, uri, contractURI,
totalSupply and the tokenURI sample), the CID inspections, the ABI getter
probes and the event sweeps now run in bounded parallel pools. The event sweep
is skipped when the contract already stated a pointer, since events are the
fallback for a silent contract rather than a tax on every scan.

A cold directory listing probes gateways in parallel and keeps the FULL answer,
not the fastest partial one — one gateway can return a two-entry stub while
another holds eleven thousand. Rarity then uses that answering gateway first
with short per-request deadlines. Measured on `official-rebelkin`: a cold run
dropped from roughly ten minutes to under a minute. A directory listing smaller
than `totalSupply` is reported as PARTIAL, not as proof of the full mapping.

`--verify-ipfs` hashes direct-CID metadata bytes against the CID from the
contract before scoring; mismatches are dropped and counted. A path-based
`/ipfs/<directory>/<id>` URL does not expose the child CID, so those documents
report `UNKNOWN` rather than a false mismatch. The flag is off by default and
adds no requests to a normal scan.

Before gas estimation, the vended buy transaction is checked for null/invalid
addresses and bytes32 fields. A null tuple field now names itself instead of
appearing as `gas estimate failed: invalid address value=null`.
`buy transaction has no input_data.parameters — nothing was sent` meant the
fulfillment endpoint answered with a DIFFERENT Seaport shape: `fulfillAdvancedOrder`
carries `advancedOrder`, `criteriaResolvers`, `fulfillerConduitKey` and
`recipient`, with no flat `parameters`. Collections using criteria/resolvers
(such as `official-rebelkin`) hit this every time. Both shapes are encoded now;
the advanced selector is `0xe7acab24` (computed from the vended function string),
with the same trailing `0xcdb44011` attribution suffix. Conduit keys are bytes32,
not addresses. Nothing was ever sent on the refusal — it happened before gas
estimation.

Successful scan, IPFS-view and rarity+listings reports print their elapsed time
at the end, e.g. `rarity + listings report completed in 10.2s`.

An underfunded wallet is refused before send with
`insufficient <symbol> balance on <chain>: have X, need ≈ Y (price + gas) —
nothing was sent`, naming the wallet and the chain whose balance was read. A
node-thrown `INSUFFICIENT_FUNDS` is reported the same way instead of as a raw
transaction dump. Gas estimation is capped at 600,000 gas: some nodes otherwise
simulate with a 16,777,216-gas default and check funds against it, refusing a
wallet that can easily pay for a ~200k-gas Seaport fill. `--buy N` is shorthand
for `--token-id N` and no longer swallows a following `--chain` flag. An unknown
chain key is refused rather than silently falling back to Ethereum.

`gas estimate failed: execution reverted` on a valid order was caused by calling
`eth_estimateGas` without `from`. Seaport checks `msg.sender` against the
fulfiller encoded in the order; with no `from` the node simulates the zero
address and reverts. The real send already used the wallet, so the estimate now
passes the buyer address explicitly. Verified on a live advanced order: the
same calldata estimated at 205787 gas with `from` and reverted without it.

- ERC20-priced listings are supported for single-token snipes. Live probing on
  `netnet-gear` (USDG) showed `value: "0"` with the payment token at
  `protocol_data.parameters.consideration[].token` (`itemType: 1`);
  `price.current` carries no address. The tool approves the exact base-unit
  amount to the spender derived from the vended `fulfillerConduitKey` — through
  `ConduitController.getConduit` for a non-zero key, or Seaport itself for a
  zero key — then sends the fill with zero native value. Batch ERC20 payment is
  refused until that endpoint shape is verified.
- `calldata_suffix` is **not** the selector: it is the first four bytes of
  `keccak256("api.opensea.io")` (verified: `0xcdb44011`), appended as trailing
  calldata so the fill is attributed to OpenSea. Seaport reads arguments by
  offset and ignores trailing bytes.
- OpenSea refuses burn and system addresses as payer, so the buyer is derived
  from the wallet key, not chosen.
- `--slug` overrides resolution. An address can map to several OpenSea
  collections — BAYC's contract resolves to ten, including `boredapeyachtclub`
  and `bored-ape-yacht-club-shadow` — and the resolver refuses to guess between
  them rather than silently running against the derivative.

Only OpenSea is checked. Reservoir, the aggregator that would have covered
Blur/LooksRare/X2Y2 in one call, was sunset on 2025-10-15.

`--opensea` also asks OpenSea's public token endpoint for the sampled ids and
compares the name against the on-chain `tokenURI`, which is the window where
OpenSea's index has run ahead of the contract (or lagged it). It is a report,
not a verdict: it prints the keys OpenSea actually returned and only compares
when both sides yielded a readable name. A missing or dead `OPENSEA_API_KEY` is
reported as such. Verified live against BAYC with a working key: HTTP 200 with
`traits` and `image` for in-range ids, 404 out of range. Note that OpenSea
serves `name: ""` for most ids of a collection whose name lives on the image,
so a non-empty name is not a reliable "has metadata" signal — the mode prints
traits/image presence too.

With `--rarity`, `--opensea` does NOT run that per-token metadata comparison —
it would add ~25s for three ids. Instead it reuses ONE collection listing page
and prints prices beside the rarest rows under `OpenSea — listings for the
rarest tokens`, labelled with the listing source. It adds no metadata fetches:
only `--listings` extends the crawl with extra listed ids. Measured on
`official-rebelkin`: 52.5s for `--rarity` vs 48.3s with `--opensea` (noise,
not degradation).

For a genuine OpenSea Studio drop the answer is `HIDDEN`: OpenSea holds the
files privately until the reveal, so there is nothing to read before it. The
`PUBLIC` cases are a creator who uploaded to IPFS first and only "revealed" by
repointing `baseURI`, a commit-reveal seed left on-chain, or an indexer lag
between the metadata going public and OpenSea catching up. What you do with a
`PUBLIC` finding is a supply question, not a rarity one — IDs are sequential, so
the mapping gives you a position to target.

## A mint that lands late

The receipt poll gives up after 60s, and the sell step only sells a wallet whose
mint is `SUCCESS` — so a transaction that landed after the poll was reported
`UNKNOWN` forever and its tokens were never offered.

Before the sell decision the minter re-asks the chain, by transaction hash, for
every wallet whose receipt was never read. One that did land becomes `SUCCESS`
and sells; one that is still `PENDING`, or that no endpoint can speak to, stays
`UNKNOWN` honestly. That re-check is bounded (20s) so it never becomes a second
60s-per-wallet wait.

To settle one later, or a transaction from a run that has finished:

```bash
npm start -- --confirm 0x<txhash> [<txhash> …]   # ask about these
npm start -- --confirm --last                    # every tx in the newest run log
npm start -- --confirm --log <file>              # every tx in a specific run log
npm start -- --confirm --all                     # every tx in .minter-logs/
```

It reads by hash alone, so no accepting endpoint or run state is needed. Verdicts
are SUCCESS, REVERTED, PENDING, NOT_FOUND and TIMEOUT — and TIMEOUT is not a
failure, it means the sweep could not tell.

