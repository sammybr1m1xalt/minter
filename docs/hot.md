# Hot contracts (`--hot`)

[← Back to the README](../README.md)

---

    minter --hot [--window 5m|15m|30m|1h|4h|6h|12h]
            [--chain bnb,ethereum | --chain all] [--top 10]
            [--target N|N,M|N-M|all] [--wallets all|N|1,3] [--rbf]
            [--new hours] [--yes]

Builds its own ranking from ranged mint logs — there is no explorer endpoint
that ranks contracts by activity. Two log shapes are scanned: ERC-721
`Transfer` with `from = 0`, and ERC-1155 `TransferSingle`/`TransferBatch` with
`from = 0`. Logs are grouped by contract and ranked by **distinct minters**,
not event count: a batch minter or an airdrop claim can produce hundreds of
events from one address.

### Every kind of mint is reported, and every row is targetable

The table is what the scan found — all of it. A contract whose mint events are
token mints (an ERC-20 `Transfer` from the zero address looks exactly like an NFT
mint in raw logs) is **ranked, listed and numbered like any other row**, and its
type column says so: `erc20`, `erc721`, `erc1155`, `721/1155`, `unknown-nft`, or
`erc20-like` for the common case where most ERC-20s do not implement ERC-165 and
detection has to be `decimals()` + `balanceOf()` rather than an interface query.
Those rows also carry `info:erc20-mint` in their flags, and one line above the
table says how many there are.

Nothing is filtered out of the ranking, because a ranking that hides rows is not
a ranking: you cannot see what was found, cannot see the type that explained the
hidden row, and cannot aim at it. Aiming works — `--target 3` will target an
`erc20-like` row exactly as it targets an `erc721` one — and whether a mint can
actually be **built** there is decided later, by the pre-mint contract screen,
which answers from the chain and prints its findings:

```
❌ Pre-mint screen blocked 0x1928…8476: nothing was sent.
   refuse: not-an-nft-standard — The contract implements ERC165 but claims
   neither ERC721 nor ERC1155 — by its own declaration it is not an NFT, so
   minting here would buy a different kind of token.
```

So a token row is reported, targetable, and refused on the evidence if a mint
cannot exist there — not pre-emptively dropped from a table. If tokens are what
you actually want to rank, `--tokens-hot` ranks ERC-20s as tokens.

`--chain` takes **several keys**, not just one: `--chain bnb,ethereum`,
`--chain bnb ethereum`, or repeated `--chain bnb --chain ethereum` all work,
as does `all`. Keys are deduplicated after alias resolution (`bsc` and `bnb`
scan once), then each chain is scanned and printed as its own table. When
several chains (or windows) are printed, `--target` ranks refer to the combined
numbered order across those tables.

Each chain is ranked **separately** — volumes across a mainnet and an L2 are
not comparable, so there is no merged top-10. Windows are `5m`, `15m`, `30m`,
`1h`, `4h`, `6h` and `12h`. Long windows are split into 2,000-block ranges using
the chain's own block rate; up to 150 ranges are scanned, so a `12h` window is
reachable even on sub-second-finality chains. If a chain needs more than the
cap, or a page is refused, the result is `UNKNOWN` or an explicit partial-scan
warning — never a silently truncated "no hot contracts" verdict. `src/log-caps.ts`
probes each endpoint gently (10-block witness clamped to its own head, then one
larger cap probe) and partitions the window across endpoints by their own caps,
so a 10-block-rate-limited RPC cannot throttle a 2000-block-capable peer; empty
or lagging endpoints are demoted, not deleted. A refused scan also points at
`RPC_URL_<CHAIN>` in `.env`: `--hot` already uses that private endpoint when set,
and public nodes reject wide `eth_getLogs` ranges. The Etherscan fallback also
flags a full 1,000-result page as truncated. A chain whose logs cannot be read
is reported as `UNKNOWN`.

The scanner's per-request budget is `RPC_TIMEOUT_MS` from `.env` (default
`15000` ms); it used to be a hardcoded `8000` that ignored the setting, so a
node answering in 9s was dropped and every row came back `unknown`. Wide
`eth_getLogs` pages get at least `30000` ms. The on-chain limit and price probes
are bounded separately (6s and 10s ceilings, lowered if you set a smaller
`RPC_TIMEOUT_MS`), so a dead getter cannot stall a whole scan.

Cost is always labelled: `0.005 ETH`, `free`, or `unknown`. Only SeaDrop's
`getPublicDrop` is authoritative; a name-matched price getter is printed with
`guess: <getter>` attached. A failed probe never becomes `0`.

Each row also carries a **limit** cell — the remaining allowance for the wallet
loaded at scan time, shown as `3/5 left`. It reads only getters the contract
actually exposes: SeaDrop's authoritative `getPublicDrop`
`maxTotalMintableByWallet` first, then `walletLimit()`, `maxPerWallet()` or
`allowlistLimit()`, and the wallet's minted count from `mintedBy(address)` or
ERC-721A's `numberMinted(address)`. A cap of `0` is `unlimited`; a getter that
is absent, reverting or timed out is `unknown` — never `0`, never a guessed cap
and never a skip. `0/5 EXHAUSTED` means a real cap of 5 with 5 already minted.
With no wallet loaded the cell shows the cap only (`cap 5 · minted ?`), because
a minted count cannot honestly be attributed to anyone.

Those row reads are batched: one Multicall3 `aggregate3` call per row carries
the name, price and limit getters, and that single call is sent to **every**
configured RPC in parallel. The first answer is used immediately; a short grace
window lets slower endpoints contribute, and the reply from the highest block
wins. Disagreements are flagged `rpc-disagreement`, and coverage is printed as
`rpc:2/3 answered` so a dead endpoint never silently narrows the report. Where
Multicall3 is not deployed, the original per-getter path is used. This replaces
roughly twenty HTTP requests per row with one per endpoint.

The table is a hint, not the decision. Immediately before each chosen target is
built, the allowance is **re-read for the actual sending wallet** — the wallet
file is unlocked after the scan, so the scan-time wallet may not be the sender.
If the fresh allowance is exhausted, that target is skipped with the exact
cap/minted/remaining figures, the next rank continues, and no plan is built, no
gas is spent and nothing is broadcast. A skip is reported as a cancellation, so
it does not fail the run. An unreadable limit never skips: the normal screen and
simulation still decide.

When a targeted contract turns out to be a **SeaDrop public stage**, the send
uses the same fast executor as the wizard's public path: the singleton calldata
is rebuilt from on-chain reads, nonces are resolved across every endpoint, the
transaction is pre-signed, and the bytes are blasted to all endpoints at once
(no OpenSea, no API key, no signature). That avoids the two sequential RPC
round trips an ethers `sendTransaction` needs to resolve a nonce and broadcast,
which on a public endpoint adds roughly 600ms where the pre-signed blast takes
single-digit milliseconds. Other targets keep the generic ABI-built sender.
Legacy-gas chains also stay on that sender, since the fast executor signs
EIP-1559 transactions. The full pre-mint screen, price protection, receipt
polling and RBF apply either way; a broadcast whose receipt never arrives is
reported as sent with its hash, never as a failure to retry.

    minter --hot --window 15m --chain ink
    minter --hot --window 15m --chain bnb,ethereum
    minter --hot --window 15m --chain bnb ethereum --target 1,2
    minter --hot --window 5m --chain ethereum --target 2 --yes
    minter --hot --window 5m --chain ethereum --target 1,3,5
    minter --hot --window 15m --chain base --target 1-3 --yes
    minter --hot --window 15m --chain base --target all
    minter --hot --window 15m --chain bnb,ethereum --target 1,2 --wallets 1,2 --rbf
    minter --hot --window 1h --chain all --new 2
    minter --hot --window 6h --chain base
    minter --hot --window 12h --chain robinhood --top 20

`--target` (alias `--targets`) accepts a single rank or a **list of ranks**:
`2`, `1,3,5`, `1-3` (ranges combine with lists, e.g. `1-2,5`), or `all`/`*`
for every numbered row the scan printed. Ranks are the numbers in the printed
table, deduplicated and processed in ascending order. Each target is handled
**serially**: the mint is built, screened and its result reported before the
next target begins. A failure, a refused screen or a cancellation on one target
never stops the rest. The run ends `0` if no target failed, `2` if any did.

`--wallets` (alias `-w`) uses the wizard's selector: `all`, `N` or `1,3,4`.
With no spec the **first** wallet sends every target, as before. With several
selected wallets they are assigned **round-robin** to targets in order, so a
funded wallet at index 1+ is no longer ignored here.

`--rbf` opts in to replace-by-fee during the receipt wait (or accept the TTY
prompt). A pending mint with no receipt after 2.5s is re-signed at the same
nonce with a higher tip and broadcast again, up to three rounds, using the same
fee policy as every other spend path. Plans that use legacy gas pricing are
left alone rather than re-signed with a bogus cap. A receipt or a consumed nonce
stops replacement, so a mint that already landed is never replaced.

`--new <hours>` filters to contracts deployed in the last N hours, on any chain,
with no key. What it asks is a yes/no — was this contract on the chain at time
T? — and one historical `eth_getCode` answers it exactly:

    eth_getCode(address, blockAt(now - N h)) === "0x"   -> deployed inside the window

Three sources, in this order, and the run says which answered:

1. **chain state** — the predicate above, tried across the chain's own RPCs. This
   is the tier that always tries, because the chain knows all of its own
   contracts, verified or not. Depth is the node's history: 12h on Ethereum
   (cloudflare-eth.com), Base, Ink, BNB (alchemy public), Soneium and X Layer as
   measured; publicnode wants a token. Robinhood's public node serves no
   historical state at all, so its rows come back unknown and it says so with the
   node's own words.
2. **Sourcify** — `?fields=deployment`, keyless, an exact deployment block on 9 of
   minter's 10 chains (longyu is not in Sourcify's chain list). Only contracts
   somebody verified: 5 of 20 contracts that were hot in a live scan. Its
   `verifiedAt` is submission time, never deployment time, and is not used.
3. **Etherscan** — `contractcreation`, exact and covering unverified contracts
   too, but Ethereum-only on a free key. A source when the key is there, never a
   gate: with no key, Ethereum still filters on Sourcify and chain state.

An unreadable deploy time is excluded, never guessed as "old" — and the run
prints how many rows that was.

With a TTY the command re-lists the numbered rows and asks for a rank spec
(`1,3,5` / `1-3` / `all`, blank = none), re-prompting on a bad entry. Headless
runs must pass `--target` or they refuse — a picker that blocks a cron job is a
bug. Targeting loads the same wallet file as the wizard (encrypted files work
via `WALLETS_PASSPHRASE`), **re-runs the full pre-mint screen** on each chosen
contract, prints recipient/value/calldata source, and waits for confirmation
**per contract** unless `--yes`. The scanner's output is not a safety signal: a
hot contract is where rugs live. Nothing is broadcast when the screen refuses
or simulation reverts, and the next target still runs.

SeaDrop collections are planned through the SeaDrop singleton's `mintPublic`:
calling the collection's `mintSeaDrop(minter, quantity)` from an EOA reverts
`OnlyAllowedSeaDrop`, which made a genuinely free public stage look unmintable.
The planner checks the singleton path first and simulates it from the buyer.

Etherscan V2 free serves Ethereum only; Base, Arc and Robinhood are refused
with `Free API access is not supported for this chain`, and Ink is absent from
its chainlist. Those chains are scanned through their own RPCs. Enabling the
missing networks and lifting the free-tier log cap is an Alchemy console
action, not a code change.

