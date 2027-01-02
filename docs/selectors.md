# Site scan, mint selectors and custom-site login

[← Back to the README](../README.md)

---

## Site scan (`--scan`)

    minter --scan <url> [--timeout ms] [--no-bundles]

Fetches a page, pulls every address-shaped string out of the HTML, the inline
scripts, the linked bundles **and the API endpoints those files reference**, and
prints them ranked by where they were found, with the evidence — source, JSON
key, occurrence count.

Not boxed to OpenSea, and deliberately **not** ranked by volume: a contract that
has not minted yet has no volume, so that signal would be useless here.
Deployment-manifest keys (`addresses`, `contract`, `packs`, `workshop`, `treasury`,
…) are boosted, while recurring user-EOA keys (`wallet`, `host`, `receiver`,
`participant`, `buyer`, …) are demoted and their frequency bonus capped, so a
game or app that lists hundreds of players in its API cannot bury its own
contracts. A high score is evidence, not proof; verify the candidate on-chain
before minting it.

A URL that is **not** an OpenSea/Scatter/Zora/Manifold link is no longer refused
when used as a target: the resolver scans it with the same site scanner, verifies
the highest-ranked candidates on-chain (`isContract`, in ranked batches of up to
40, so EOAs are eliminated without guessing), and continues with the first real
contract it finds. A site URL still needs an explicit `--chain` / preferred chain. `--scan` remains the exploratory path when you want to see every
candidate and its evidence rather than have one chosen for you. Once a site is
used as a target, the wizard also offers to probe it for a wallet login and an
allowlist proof — see [Allowlist data and custom-site login](#allowlist-data-and-custom-site-login).

## Generic custom-site mint gates

Custom mint sites do not always use a `bytes32[]` merkle proof. The generic core
in `src/mint-gate.ts`, `src/abi-binder.ts` and `src/universal-mint.ts` supports
typed credentials and strict ABI binding without site-specific branches:

- **`GateSolution`**: `{kind:"merkle", proof}` | `{kind:"permit", permit, expiry, signature}` |
  `{kind:"none"}`. `parsePermitGate` / `findPermitGate` accept only type-valid,
  unexpired server-signed permits (`uint64` permit, `uint40` expiry, hex `bytes`
  signature); `discoverSiteGate` calls the site's authenticated POST using an
  **in-memory** session cookie (`SiteSession.ephemeral` skips disk persistence).
- **Strict ABI binding**: `bindAbiArgs(inputs, binder, ctx)` binds by ABI
  position + declared type, validates every value against the real ABI (including
  `AbiCoder` encoding), and **refuses** on any unbound or type-mismatched
  parameter — never zero-fills. This is required for non-standard signatures such
  as `buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes)`, where parameter
  names don't map to universal roles.
- **Broadcast guards**: `UniversalMintPlan` separates `msgValue` (final native
  value, e.g. a live quote that is also a `maxTotal` calldata argument) from any
  static price field, carries an optional `--max-price` ceiling, and exposes
  `preSend` (freshness revalidation returning refusals) and
  `consumeCredential` (single-use permit invalidation after any send attempt,
  including RBF). `executeUniversalMint` calls both immediately before signing
  and refuses to blast a wallet-bound credential across multiple wallets.
- **SIWE**: `loginSiteSiwe` refuses a challenge that returns only a nonce unless
  `allowConstructedSiweMessage` is explicitly opted into — it never guesses the
  message layout.

## All selectors (`--selectors` / `--all-selectors`)

    minter --selectors <ca> --chain <key> [--rpc <url>] [--etherscan-key <key>]

Reports **every function selector** on a contract (read-only; no wallet key
needed), unlike `--mints`, which enumerates only the mint-targetable catalog:

1. **Verified ABI** (Sourcify, then Etherscan V2 with a key) gives exact
   signatures, labelled `verified-abi`.
2. **Bytecode PUSH4 constants** are extracted from the contract **and its
   EIP-1967 implementation / beacon** (proxy contracts store their real
   functions in the implementation). Each candidate is probed with
   zero-filled calldata and labelled `revert-data` (function exists — custom
   error or revert reason), `ok` (call succeeded with zero args),
   `empty-revert` (likely not a selector), or `no-response`.
3. Standard ERC / Ownable / proxy signatures are labelled from a runtime-hashed
   interface catalog when no verified ABI exists.
4. **Mint-shaped signatures** are labelled from a second, curated catalog
   (`src/signature-catalog.ts`, 97 entries: plain mints, voucher mints, allowlist
   mints, SeaDrop entrypoints, and the mint getters that make a report legible).
   The label says `mint-signature catalog (hash match; curated list, not a
   verified ABI)` — a keccak match is exact, but the *list* is hand-written, so
   the row never claims more than that. Everything still unknown stays
   `unknown (unverified ABI)`. No signature is invented, and no selector is
   guessed from its argument count — a selector is either in a catalog or it
   stays unnamed.

This is what makes the call tally readable on an unverified contract. NULL on Ink
discovered 42 selectors with 0 ABI names; the busiest row in its mint window
(`0x08dc9f42`, 4,526 calls from 4,522 senders) used to print as `unknown` and now
reads `mint(uint256,uint256,bytes)` — verified against the deployed calldata,
which is a uniform 228 bytes of `mint(price, expiry, bytes[65])`.

A high-ranked `revert-data` or `ok` row is evidence, not an executable mint:
`--mints` remains the only path that builds calldata and simulates mint
candidates for targeting.

### Call activity while probing (`--activity`)

Probing answers *"does this function exist"*. `--activity [N]` adds *"did anyone
call it lately"* — a read of the last **N blocks** (`--activity 200`), a named
window rather than a verdict, fetched concurrently with the probes so the report
is not delayed by much. Bare `--activity` reads 300 blocks; `auto` (the default)
reads 150 **only when `--probe` is present**, and nothing otherwise; `off`
disables it.

```
  What the chain called in this window (blocks 78555546–78555745): 200/200 block(s), 6316 tx(s), 10.6 MB, 7203 ms
  # | selector   | function                        | calls | senders | value | reverted | last block
   1 | 0x2e1a7d4d | withdraw(uint256)               |     1 |       1 |     0 |      0/1 | 78555586
    · top-level transactions only: calls routed through a router, paymaster or multicall are invisible here
```

Read it as an observation over that window:

- **Ranked by distinct senders**, then volume, then selector — one bot looping
  looks the same as a crowd if you count calls only.
- **`reverted` is a floor, not a count.** Receipts are read for the top six
  selectors only; when they are unreachable the note says the reverts are
  undercounted instead of printing a confident `0`.
- **Blocks that could not be served are named** (`200/200` vs `108/200` plus the
  first error). A partial window is never presented as a full one — the endpoint
  list is retried with failover, because a single RPC returning `HTTP 429` on half
  the window is the normal failure, not the exception.
- **`calls` counts top-level transactions only.** Activity routed through a
  router, paymaster or multicall is invisible here.
- Zero calls is a real answer, and it is printed as one: on a contract deployed and
  never touched, the report says *nobody called this contract in this window*
  rather than implying the probe failed.

**`--activity-from <block>` ends the window at that block instead of the chain
head.** This matters more than it sounds: a drop that sold out yesterday is
*silent* in the last N blocks, and "nobody called this contract" is then a true
statement about the wrong period. Anchoring the window on the blocks the mint
actually ran in is the difference between "unused contract" and "4,526 calls
from 4,522 distinct senders":

```
$ minter --selectors 0x7d82…601a --chain ink --activity 400 --activity-from 65391764

  What the chain called in this window (blocks 65391365–65391764): 400/400 block(s), 25836 tx(s), 28.2 MB, 19508 ms
  # | selector   | function                                   | calls | senders | value | reverted | last block
   1 | 0x08dc9f42 | unknown                                    |  4526 |    4522 |     5 |     0/12 | 65391764
   2 | 0x23b872dd | transferFrom(address,address,uint256)      |   235 |     235 |     0 |     0/12 | 65391753
```

Pair it with a discovery pass to find the anchor: an `eth_getLogs` sweep for the
contract's mint events locates the window cheaply, then one anchored run names
the selector that matters. An anchor above the head is clamped and the note says
so, rather than reading empty blocks and calling it an answer.

Typical cost on Base mainnet: 200 blocks ≈ 6.3k transactions ≈ 10.6 MB ≈ 7 s. The
window is opt-in, secondary to discovery, and never changes a probe result.

## Contract classification (`--classify`)

```bash
npm start -- --classify 0xA0b86991c6218b36c1d19d4a2e9eb0ce3606eb48 --chain ethereum
npm start -- --classify 0xabc… on bnb
```

**Read-only** — no wallet loaded, nothing signed. The same classifier now runs at
wizard step 6 before any mint flow, so a pasted fungible token, EOA or callable
script is named plainly instead of failing deep inside a mint probe.

Two tag families are reported explicitly:

| Family | Tags | How determined |
|---|---|---|
| **Fungible** | `ERC-20` everywhere; on `base` also `B20 (Base native standard)`, `B20 precompile`; on `bnb` also `BEP-20`, `B20`, `BNB20`, `BSC20`; `ERC-5679-ERC20` if declared | `B20Factory.isB20(address)` on Base = **confirmed** (precompile, `0xef` code marker); otherwise ERC-165 `supportsInterface(0x36372b07)` = **confirmed**; otherwise `decimals()` + `balanceOf(address)` + `totalSupply()` = **inferred** |
| **NFT** | `ERC-721`, `ERC-1155`, `ERC-165`, `ERC-5679-ERC721` / `ERC-5679-ERC1155` | ERC-165 interface IDs = **confirmed**; otherwise `ownerOf(uint256)`, `balanceOf(address,uint256)`, `tokenURI`/`uri` = **inferred** |

**Two different "B20" names:** on **Base**, B20 is the official native ERC-20-superset
token standard for RWA / stablecoin issuance, implemented as Rust precompiles created
through the singleton `B20Factory` at `0xB20f000000000000000000000000000000000000`.
Its deterministic addresses (`0xb200000000000000000000…`) contain a 16-zero nibble run,
so the placeholder-address heuristic (`isJunkAddress`) is bypassed for verified factory
logs; `--classify` also reads `pausedFeatures()` (warns if `TRANSFER` is paused) and
`supplyCap()`. On **BNB Chain**, `B20` / `BNB20` / `BSC20` are merely informal names for
BEP-20 (the ERC-20-shaped standard) — **not** Base's B20 standard. Other tags: `EOA`,
`EIP-7702 delegated EOA`, `EIP-1967 proxy`, `callable (non-standard)`,
`notice:owner-privileges` and `warn:*` capability selectors.

Routing suggestions follow the tags: fungible → `--token-buy`,
`--volume-sweep`, `--lp-inspect <token CA>` (auto-finds its pools); NFT → `--mints` / wizard; non-standard
contract → list of detected mutating selectors with the warning that bytecode
presence is an observation, not an ABI or a safety verdict. A contract answering
both fungible and NFT interfaces is flagged as `both` so it can be verified
before any transaction.

## All mint selectors (`--mints`)

    minter --mints <contract|link|site-url> [--chain key] [--select N,M|N-M|all]
            [--quantity N|1:2,3:4] [--proof 0x…,0x…] [--signature 0x…]
            [--site <url>] [--site-auth] [--site-browser]
            [--at <time> [--at-grace ms]] [--watch-phase N [--watch-timeout ms]]
            [--wallets all|N|1,3] [--rbf] [--yes]

Reports **every** mint-looking function on the contract instead of collapsing
to one: selector, signature, what it needs (`public-shaped`, `needs merkle
proof`, `needs signature / third-party`, `structured / unclassifiable`), its
current **status** from a read-only simulation (`ACTIVE`, `sale not active`,
`wallet not eligible`, `max supply exceeded`, `quantity exceeds the per-wallet
cap`, `stage supply exceeded`, `signature invalid or expired`, …), and a separate
**stage** column. Named custom errors are decoded from revert data, so the note
keeps the exact figures (e.g. `MintQuantityExceedsMaxSupply(100,101)`) while the
status gives a plain-language cause. For proof/signature
selectors the tool probes with a dummy value: "LIVE (needs your proof/signature)"
means the stage is open and only your proof is missing, while "NOT ACTIVE (opens
later)" means it is gated by time. This is a read-only probe — no proof is ever
fabricated and nothing is broadcast.

`mintSeaDrop(address,uint256)` is the one selector that cannot be sent as
shown: on a SeaDrop collection only the singleton may call it, so an EOA call
reverts `OnlyAllowedSeaDrop`. When that selector is targeted (in the wizard or
via `--mints`), the tool rebuilds the plan as `mintPublic` on the SeaDrop
singleton from on-chain reads and reports the redirect before sending. It can
then be scheduled and RBF-protected like any other selector. A forced selector
normally opts out of this shortcut — this one case is the exception.

In the wizard, this table is only shown when phase discovery found **nothing**
— a custom site or a bare contract. A recognised OpenSea/SeaDrop target keeps
the original flow: phase discovery → eligibility → timing → mint, with no
selector prompt to intercept it. Use `--mints` (or `--select` there) to inspect
and target selectors explicitly on any target, including an OpenSea slug.

An `Opens:` line reads whatever timing the contract actually exposes: timestamp
getters (`startTime`, `publicSaleStart`, `mintEndedAt`, …) are decoded to dates,
and a `phase()`/`stage()` getter is read as its current value. Many contracts
have **no start timestamp at all** — the owner flips a phase enum — in which
case the line says so rather than inventing a time. For those,
`--watch-phase N` polls `phase()` (read-only, 2s interval, 1h default timeout)
and continues only once it reaches N, so you can schedule on a condition
instead of a clock. `--watch-timeout <ms>` overrides the budget.

When the opening time comes from the website rather than the chain, `--at <time>`
schedules the chosen selectors against an **operator-supplied** timestamp. All
the usual time forms work, including `6:00` (local wall clock), `6h`, `in 6h`,
ISO 8601, unix seconds/ms, and the compact full date `26:12:18:18:30` (or
`2026:12:18:18:30:05`) in local time. Because the time is not chain-verified,
each selector is re-simulated immediately before firing; if it is still closed
the tool retries for `--at-grace` ms (default 120s) and then reports that
selector as failed and moves on. `--watch-phase` and `--at` can be combined.

A currently-gated selector is **not auto-cancelled**. Timing/phase reverts such
as `WrongPhase()` (decoded from the raw selector `0xe2586bcc` rather than shown
as "unknown custom error") are classified as retryable, so the report shows
`SALE NOT ACTIVE / WrongPhase` and the send path waits for the gate instead of
skipping it:

- with `--at`, it keeps re-simulating within the grace window;
- in an interactive run with no flag, selecting a gated selector offers inline
  scheduling: `[1] watch phase() until N` (Public is `2` for
  `Phase{Closed,Allowlist,Public,Ended}`), `[2] fire at time`, or `[3] skip`;
- headless with no flag, it prints the exact reason and the hint to re-run with
  `--watch-phase N` or `--at <time>` instead of silently "moving on".

Any other simulation revert (proof, price, supply, …) is still a hard stop.

A `Limits:` line reads `walletLimit()` / `allowlistLimit()` / `mintedBy(address)`
when the contract exposes them and compares them with the requested quantity.
A selector that would exceed its limit is marked `LIMIT EXCEEDED` in the table
and skipped before any transaction is built, so an over-limit request never
reaches a node. Selectors needing a proof are checked against the allowlist
limit; others against the wallet limit.

`--quantity` (aliases `-q`, `--amount`) controls how many NFTs each selected
selector requests: `3` applies to all of them, while `1:2,3:4` sets a quantity
per **rank number** from the table (unlisted ranks stay at 1). Invalid ranks and
non-positive/oversized quantities are refused before anything is sent. The
price column is probed with the global number, so a per-rank override does not
change the displayed price — the broadcast uses the override. The wizard passes
its own quantity to this selector path **and runs the same limit check** on it.

Quantity is settled **before any `--at` wait**: with no flag, an interactive run
asks for it first; then each selected selector is checked against its on-chain
limit. An over-limit request warns with the exact max/minted/remaining figures
and asks for a new value (blank cancels), while an under-limit request gets a
visible `ℹ … is below the on-chain limit (… left — you can request up to …)`
notice and the same adjustment prompt. Headless runs refuse an over-limit
quantity instead of waiting on a schedule that can only end in a skipped send.

Pick ranks with `--select 1,3` / `1-3` / `all`, or at the TTY prompt. Each chosen
selector is screened and built as its own plan, then broadcast **serially** with
a confirmation each (unless `--yes`), reporting its result before moving on —
the same continue-on-failure behavior as `--hot --target 1,3`. `--wallets` uses
the shared selector; multiple wallets are assigned round-robin. `--rbf` opts in
to the same replace-by-fee monitor used elsewhere. In the wizard the selector table is only shown when phase discovery found
nothing; a blank selection continues the universal mint probe. Use `--mints`
to inspect selectors on any target, including a recognised launchpad.

## Allowlist data and custom-site login

`--mints` (and the wizard's selector table) accepts off-chain mint data that the
contract cannot supply on-chain:

```
minter --mints <contract> --select 2 --proof 0xab…,0xcd… --quantity 1
minter --mints <contract> --select 3 --signature 0x… --yes
```

`--proof` takes comma-separated `bytes32` values; `--signature` takes 64 or 65
bytes of hex. Both work in `--mints` **and** in the main wizard's selector path,
alongside `--watch-phase`, `--at`, `--at-grace`, `--wallets`, and `--rbf`. These
are the **primary** path: deterministic, and the data is always re-simulated
on-chain before a transaction is built. Nothing is ever fabricated.

When the target is a **bare contract**, the flow is: report the selectors, then
if you pick one that needs proof/signature, check whether that data is already
available (from `--proof` / `--signature`). If it is, scheduling proceeds; if
not, the tool tells you exactly what is missing and cancels **before** any wait
or transaction. No site is assumed for a bare contract — use `--site <url>` if
you want to attach one explicitly.

For a custom mint site, `--site-auth` (or the interactive prompt) tries to get
that data automatically. It is opt-in because it signs a login message:

1. **Probe** — the site's HTML and JS bundles are read for auth mechanisms and
   endpoint paths. The report says which was found: `siwe`, `walletconnect`,
   `injected-only`, or `unknown`.
2. **SIWE login** — for a site using EIP-4361, a nonce is fetched, the standard
   message is signed with the wallet key, and the returned session cookies are
   cached per (site, wallet) in `.minter-session/site_sessions.json` (owner-only,
   mode 600). A cached session is reused until near expiry.
3. **Proof discovery** — the site's own eligibility/proof endpoints are called
   with that session and the wallet address; any `proof` / `signature` they
   return is fed into the mint path above and verified on-chain.

This covers sites whose login is a standard SIWE handshake with discoverable
JSON endpoints.

**Fallback — injected provider (`--site-browser`).** When the site-auth probe
reports `injected-only` (or SIWE produced no proof), an interactive run is asked
whether to drive that injected wallet in headless Chrome; `--site-browser`
forces it. A `window.ethereum` shim backed by your wallet answers
`eth_requestAccounts` / `eth_chainId` and, if the site asks,
`personal_sign` / `eth_signTypedData_v4` — the private key never enters the
page. `eth_sendTransaction` is refused, so broadcasting stays in the normal
on-chain-simulated path. The shim is deliberately more than a connect stub:
read-only RPC methods (`eth_call` / `eth_getBalance` / `eth_blockNumber` / …)
are proxied to the chain's RPC so the app can compute eligibility, wallet
permissions and chain switches are answered (with `chainChanged` emitted),
legacy `eth_signTypedData` is handled alongside v3/v4, and the wallet is
announced over **EIP-6963** for UIs that only discover wallets that way. A thin
shim lets "Connect" succeed while the eligibility UI never renders; this one is
built to get the app past that point.

After connect it clicks a bounded sequence — connect, then verify / check
eligibility / allowlist — but deliberately does **not** click "Mint": the goal
is proof harvesting, never a browser-side mint. All proof-like responses and
page state are collected and **ranked** (a bytes32 array outranks a lone
signature) before the best candidate is returned; POST bodies on proof-like
endpoints are recorded for address correlation. Anything found feeds the
`--proof` path above.

`playwright-core` is used, which **never downloads a browser**. An installed
Chrome/Chromium is required — it is auto-detected, or set `CHROME_PATH`. If none
is found the tool prints install instructions instead of downloading silently.
WalletConnect-only sites are still detected but not emulated: that is a relay
handshake, not an injected provider, and remains a manual `--proof` case.

In the main wizard, pasting a custom site URL now asks at target time whether to
**probe the resolved contract directly** or **simulate a web login for allowlist
proof**. Choosing login (or passing `--site-auth` / `--site-browser`) probes the
site and acquires proof immediately, before the selector table. Choosing direct
probing keeps the run read-only until a gated selector is selected — at that
point proof is acquired automatically: SIWE login for SIWE sites (with a
confirmation), or the headless-browser shim for injected-only sites. If that
yields no proof, the run is cancelled before any scheduling wait. A bare contract target still cannot be auto-matched to a site,
but an interactive run is now asked **at that moment** for the mint site URL
(blank cancels). Entering it there runs the exact same probe → SIWE/browser →
proof flow as if the site had been the target from the start. Headless runs can
use `--site <url>` or `--proof` instead of the prompt.

When a schedule is set (`--at` / `--watch-phase`, or the wizard's `--at`) and no
proof could be obtained, the tool warns that the proof may only be published
once the phase is live **— or that this wallet may simply not be allowlisted**
— and asks whether to re-probe the site at fire time (default yes). Accepting
lets the run schedule without proof; after the wait, before building the
transaction, the site-auth/browser probe runs again and the fresh proof is used
for the on-chain simulation. If it still cannot be obtained, that selector is
skipped. The wizard's selector path honours `--at`, `--watch-phase`, `--at-grace`,
`--wallets` and `--rbf`, and applies the same quantity/limit and proof checks.

When proof fails, the refusal is a **diagnostic report**, not a one-line
failure: it lists each step actually attempted (target type, site classification,
SIWE login or browser simulation result with the observed API responses, and
whether `--proof` was supplied), plus the wallet and on-chain limit figures.
It then states plainly what the tool cannot distinguish — proof not yet
published, wallet not allowlisted, or an auth flow it could not reproduce — and
gives concrete next steps. No proof is ever fabricated.

