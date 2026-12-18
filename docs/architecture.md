# Architecture

[← Back to the README](../README.md)

---

70 TypeScript modules, ~40k lines. The important ones:

| Module | Role |
|---|---|
| [`src/index.ts`](../src/index.ts) | CLI entry — flag parsing, all branches, provider cleanup |
| [`src/chains.ts`](../src/chains.ts) | Chain registry and OpenSea chain mapping |
| [`src/wizard.ts`](../src/wizard.ts) | Interactive wizard (steps 1–17, plus 4b custom-site login and 8a2 mint selectors) |
| [`src/wizard-fcfs-new.ts`](../src/wizard-fcfs-new.ts) | `--fcfs` branch and `--eligibility` |
| [`src/wizard-helpers.ts`](../src/wizard-helpers.ts) | Gas prompt, balances, confirm, timing, sell plan/execution |
| [`src/fcfs-mint.ts`](../src/fcfs-mint.ts) | The T-0 fire coordinator for signed phases |
| [`src/fcfs-drops.ts`](../src/fcfs-drops.ts) | Drop/phase discovery across GQL, REST and on-chain |
| [`src/local-mint.ts`](../src/local-mint.ts) | Public-mint snipe — builds calldata on-chain, no OpenSea |
| [`src/universal-mint.ts`](../src/universal-mint.ts) | Mint adapter for non-SeaDrop contracts — tries SeaDrop, generic registry, then ABI |
| [`src/abi-mint.ts`](../src/abi-mint.ts) | ABI fetching (Sourcify, then Etherscan V2) |
| [`src/mint-generic.ts`](../src/mint-generic.ts) | Generic calldata builder for discovered mint functions — includes the pre-mint contract screen |
| [`src/target-resolver.ts`](../src/target-resolver.ts) | Turns a link/slug/address into a chain + contract |
| [`src/site-scanner.ts`](../src/site-scanner.ts) | Generic any-site scanner — finds a site's API calls and contract addresses |
| [`src/contract-verify.ts`](../src/contract-verify.ts) | The gate that makes the scanner safe — checks a candidate really is a contract |
| [`src/mint-inspect.ts`](../src/mint-inspect.ts) | Enumerates every mint selector, probes each read-only, prints the report, sends chosen selectors serially |
| [`src/mints-cli.ts`](../src/mints-cli.ts) | `--mints` — flag parsing, target resolution, quantity/limit checks, scheduling, serial execution |
| [`src/site-auth.ts`](../src/site-auth.ts) | Custom-site auth probe, generic SIWE login and proof/eligibility discovery |
| [`src/site-browser.ts`](../src/site-browser.ts) | Opt-in headless-Chrome fallback — injected `window.ethereum` shim backed by the wallet |
| [`src/site-proof-retry.ts`](../src/site-proof-retry.ts) | Re-acquires proof from the site at fire time when none was available at schedule time |
| [`src/proof-diagnostics.ts`](../src/proof-diagnostics.ts) | Formats the step-by-step proof-failure report |
| [`src/hot-cli.ts`](../src/hot-cli.ts) | `--hot` — multi-chain log ranking, multi-target serial sends, wallet round-robin |
| [`src/schedule.ts`](../src/schedule.ts) | Time parsing — ISO, unix, relative, local `HH:MM`, compact `yy:mm:dd:hh:mm[:ss]` |
| [`src/timer.ts`](../src/timer.ts) | The local-time countdown used by `--at` |
| [`src/sell-after-mint.ts`](../src/sell-after-mint.ts) | Offer ranking, net-proceeds guard, Seaport calldata, sale orchestration |
| [`src/seaport-abi.ts`](../src/seaport-abi.ts) | Verified Seaport 1.5 / 1.6 ABIs (from Sourcify) |
| [`src/opensea-key.ts`](../src/opensea-key.ts) | API key pool — lazy probe, state-based retirement, budget gate |
| [`src/opensea-session.ts`](../src/opensea-session.ts) | SIWE session cookies per wallet, plus the scoped-PAT → wallet-JWT exchange |
| [`src/session-store.ts`](../src/session-store.ts) | Single source of truth for the on-disk session paths |
| [`src/opensea-gql.ts`](../src/opensea-gql.ts) | GraphQL queries and response parsing |
| [`src/connection-warmer.ts`](../src/connection-warmer.ts) | Parallel RPC latency ranking — orders endpoints fastest-first for the blast |
| [`src/rpc-resolver.ts`](../src/rpc-resolver.ts) | Endpoint discovery, chain-ID verification, blast-set planning |
| [`src/rpc-blast.ts`](../src/rpc-blast.ts) | Latency-ranked blast — fires at the fastest endpoints first, escalates to the rest only if none accepts |
| [`src/auto-gas.ts`](../src/auto-gas.ts) | Gas estimation with a hard timeout |
| [`src/mint-cap.ts`](../src/mint-cap.ts) | Per-wallet cap arithmetic — how many tokens a wallet may mint in a phase |
| [`src/deadline.ts`](../src/deadline.ts) | `withDeadline` / `withDeadlineOrThrow` — the RPC timeout backstop |
| [`src/rpc-timeout.ts`](../src/rpc-timeout.ts) | `withRpcTimeout` — bounds a single chain read so a dead endpoint cannot stall a mint |
| [`src/simulate.ts`](../src/simulate.ts) | Pre-flight eth_call simulation |
| [`src/allowlist-onchain.ts`](../src/allowlist-onchain.ts) | Reading allowlist state from chain |
| [`src/scatter.ts`](../src/scatter.ts) | Scatter.art collections, mint lists and calldata |
| [`src/scatter-mint.ts`](../src/scatter-mint.ts) | Scatter mint execution — list selection, unit conversion, caps, ERC20 approval, `--scatter` |
| [`src/price-protection.ts`](../src/price-protection.ts) | Price-cap parsing and enforcement |
| [`src/logger.ts`](../src/logger.ts) | Per-run log files in `.minter-logs/` |
| [`src/rbf.ts`](../src/rbf.ts) | `resign-by-fee` — opt-in same-nonce fee replacement during the receipt wait |
| [`src/doctor.ts`](../src/doctor.ts) | `--doctor` — one read-only health report: config, wallets, key pool, sessions, RPC per chain |
| [`src/confirm-cli.ts`](../src/confirm-cli.ts) | `--confirm` — re-ask the chain about transactions already sent, by hash alone |
| [`src/rpc-health.ts`](../src/rpc-health.ts) | The on-chain confirmation sweep behind `--confirm` and the pre-sell re-check |

## The two mint paths

**Public phase** — `local-mint.ts`. Price, fee recipient and per-wallet limit are
read from the SeaDrop contract on-chain. Calldata is built locally. No OpenSea
credential is involved at any point.

**Signed phase** — `fcfs-mint.ts`. OpenSea returns a per-wallet
`mintSignature` + `mintData` pair; the transaction is assembled and signed
locally. A free API key is auto-minted if you don't supply one.

**Universal fallback** — `universal-mint.ts` + `mint-generic.ts`. If OpenSea knows
nothing about the contract, the bytecode is probed for a known mint selector
(ERC721/ERC1155, Manifold, Zora, Scatter, bespoke) and calldata is built from the
verified ABI.

**Which contract gets minted.** OpenSea can name two different contracts for one
drop: the collection record and the drop record. The collection pointer goes
stale — on `lagrange-bend-by-jiwa` the collection record named a 90-byte proxy
with no drop, while the drop's own `contract_address` named the contract that
actually holds it. The drop's contract wins, and the mismatch is printed rather
than applied silently (`contract_reconciled` in the run log). Both a bare
contract address and a slug go through this check, because a slug resolves
through the same collection metadata.

Before any calldata is built, the generic path **screens the contract**
(`screenMintContract` in `mint-generic.ts`). This is the only adapter that mints
into a contract we did not positively identify, so it is the only one that needs
to ask what the contract is:

- **refuse** — no bytecode (an EOA), an EIP-7702 delegated EOA, or a contract
  that answers ERC165 and claims no NFT standard. These are definite answers
  from the chain, not suspicions.
- **unknown** — the contract could not be read. An unanswered probe is not
  evidence of safety, so this blocks exactly like a refusal.
- **warn** — a live contract with privileges the deployer keeps: an owner that
  can still change the price or pause the sale, a paused mint, an exhausted
  supply, an upgradeable implementation slot. The wizard prints these **before**
  the confirmation prompt.

Warnings never silently become part of the transaction. A contract that only
warns is mintable; one that refuses or cannot be read is not.

## Signed payload: GraphQL and REST, raced when REST can serve the stage

The signed phase asks GraphQL (`MintActionTimelineQuery`) for the per-wallet
`{to, data, value}`.

When the run holds a wallet JWT, GraphQL and `POST /api/v2/drops/{slug}/mint` are
probed **together**, and the first payload to arrive wins. Sequentially, a
GraphQL call that hung consumed the whole timeout before REST was attempted at
all — up to 10s of a ~30s pre-poll window, and again at T-0. Racing costs one
extra REST call per wallet in the case GraphQL would have succeeded anyway.

The race is gated on the JWT: REST needs it for a signed/presale stage, so
without one the extra call is guaranteed to fail for exactly the stages it exists
to rescue. Public stages keep the sequential path, because the on-chain builder
already mints them with no OpenSea call at all. If both surfaces come back empty
the wait ends at the caller's timeout rather than hanging.

That endpoint is wallet-scoped too, so it needs the same wallet JWT; the JWT is
forwarded from the session the run already holds. A refusal is logged with its
status and OpenSea's error code:

    REST mint gloombles: 409 — NOT_MINTING

Every caller collapses a non-200 to "no payload", so without that line a refused
fallback was indistinguishable from the fallback never running.

## Eligibility: GraphQL first, REST as fallback

Eligibility is wallet-scoped. The primary path is the GraphQL `DropEligibilityQuery`
with the per-wallet SIWE cookie; when that fails, the code falls back to
`GET /api/v2/drops/{slug}/eligibility`.

The REST endpoint needs a **wallet JWT**, which the SIWE cookie is not — it
answers `401` without one. The minter mints one from the session it already holds:

    SIWE session cookies
      → POST /api/v2/auth/tokens           {label, scopes:["read:eligibility"], expiresInDays}
      → POST /api/v2/auth/tokens/exchange  {subjectToken, subjectTokenType:"ACCESS_TOKEN"}
      → Authorization: Bearer <jwt>  +  X-API-KEY

Both the PAT and the JWT are stored in the same owner-only session jar as the
cookies. The JWT is short-lived — measured at **one hour**, not the ~12 hours the
docs' credential table claims — so it is re-exchanged on demand; the PAT lasts 7
days.

The REST response's `price` is a **wei decimal string**, unlike GraphQL's ETH
float, and `mints_remaining` is OpenSea's own remainder for that wallet — which
is more accurate than the GraphQL path's reconstruction. In a live comparison
against the same wallet and stage, GraphQL reported a remainder of 180 (the stage
cap) while REST reported 166, the wallet's actual allowance.

## API key pool

The pool holds a handful of free OpenSea keys. It exists for **availability**, not
capacity: the rate-limit bucket is shared across every key on the account, so ten wallets on one key and
ten wallets on five keys spend the same. Extra keys buy redundancy (a key can be
revoked or start returning 403) and hedge against a per-key burst limit.

Three rules follow from that:

- **Probe lazily.** A verdict is trusted for 10 minutes; only the key about to be
  used is verified. A full census of the pool costs one call per key, every run,
  spent learning what one call would have told you — and probing draws on the same
  budget as minting.
- **Mint only when the pool cannot supply a key** (fewer than 3 usable), never on a
  calendar. The old trigger replaced every key once all of them passed 3 days,
  discarding keys that had just probed alive and capping the fleet at ~6.
- **Retire on evidence.** A key is dropped when a probe says `dead`, never because
  it is old. Age only makes a verdict decay in the ranking.

Before a run the tool compares the remaining budget against the run's estimated
call count (about 2 per wallet) and warns when it is short. Minting cannot fix
that — the quota is the IP's, not the key's.

## Doctor

`npm start -- --doctor` prints one health report: config presence, loaded wallets,
the OpenSea key pool (live-probing the best key), per-wallet SIWE session
validity, and every chain's RPC endpoints with latency and chain-id
verification. It exits 1 when something will stop a run.

It is read-only — it never logs in, never writes a file, and never moves funds —
so it is safe to run on a machine with no wallet. It prints no secrets: keys are
shown by name and fingerprint, endpoints by hostname only.

Two verdicts it deliberately does not give. An endpoint that does not answer is
`unknown`, not broken — a timeout or a socket failure says nothing about the
endpoint, so it stays in the blast set rather than being dropped. And a chain
where no endpoint answered with the right chain id is a warning, not a blocker:
firing is still possible, only the reads (nonce, gas, simulation) are unverified.

## Reading a run log (`--logger`)

Every run writes a complete record to `.minter-logs/run-<timestamp>-<pid>-<label>.log`
— header, run fields, every message, diagnostics, masked environment. That file is
a dump, so `--logger` renders it as a digest:

    npm start -- --logger              newest run log
    npm start -- --logger <file>       a specific log
    npm start -- --logger -            read stdin (pipe a run's output)

It prints the run fields, every warning and error in full, the diagnostics count
and the masked environment. Input that is not a run log — a piped stdout, an older
file — is digested generically: flagged lines first, then the lines grouped by the
wallets they mention, then the tail.

The events worth reading are written by `say()` in `logger.ts`, which puts one
line on the console *and* in the run log. The payload path uses it to report which
leg produced each wallet's payload (`payload via gql` / `via rest`) and, when
nothing did, which surfaces were tried — so "no payload" is never a bare verdict.

## Runs that leave no run log

The run logger attaches after flag parsing, so some invocations never produce a
run log at all: `wallet …` / `--wallet …`, `--doctor`, `--eligibility`, and any
run that aborts at a prompt. Every invocation is therefore also recorded in
`.minter-logs/invocations.log` — one `START` line with the arguments as typed
(redacted for anything key-shaped) and one `EXIT` line with the status. It only
ever grows, it is git-ignored, and `--logger` can read it like any other file.

    npm start -- --logger .minter-logs/invocations.log

## How the fire reaches the chain

Every endpoint is measured in parallel with a plain `eth_chainId` and ordered
fastest-first; one that does not answer in time is sorted last, not dropped. The
fire then sends the signed transaction to the **two quickest** endpoints first,
and escalates to the rest only if neither accepts within 350 ms.

The measurement runs during signing (public phase) or while the OpenSea payload
is fetched (signed phase), and the fire path **never waits for it**. If the
ranking has not finished — typically because one endpoint is dead and holding
the probe — every endpoint fires at once, which is the old behaviour. A slow
endpoint costs you the ordering, never the mint.

The same signed transaction goes to every endpoint. Only one can include it, so
a second wave is a re-send of an identical transaction, not a competing one; it
cannot consume the nonce twice.

Nonces are pre-read during the wait, walking every endpoint in turn on a
best-effort basis, and that value is used as-is at T-0. The old code re-read it
at T-0 and used the fresh value; that re-read measured as the slowest of the
three reads in the fire block (361-403ms against ~307ms for the simulation and
the estimate), and the nonce is the one value there that is usually stable — a
wallet that sent nothing during the wait has a stable pending nonce.

A wallet that did send something therefore broadcasts under a stale nonce. That
is recoverable, not silent: every endpoint rejects the broadcast with a nonce
error, and the repair pass re-reads the nonce and re-blasts the *same*
transaction — only the nonce and the signature over it change. Two cases are
deliberately never repaired. A non-nonce rejection (a revert, a closed stage) is
not fixed by a different nonce, and `already known` means that node already has
the tx and it is propagating, so re-blasting it under a new nonce would create a
second transaction for the same wallet.

**Replace-by-fee (`--rbf`, opt-in).** After the blast, the receipt poll checks a
pending tx after **2.5s** with no receipt. If the original is still pending and
its nonce has not been consumed, the tool re-signs the *same nonce and calldata*
with a higher tip — the average tip of the last ten transactions in the latest
block, with a 10% floor so the node accepts the replacement — and re-blasts it.
The fee cap is recomputed from the chain's **current base fee** (`2 × baseFee +
newTip`) as well as the mandatory 10% bump over the old cap, so a rising base
fee is followed rather than leaving the old cap stranded. The wallet must still cover the reservation,
and at most three rounds run per wallet. A receipt or a used nonce stops it, so
a mint that already landed is never replaced. Works for the public wizard, the
signed/FCFS branch (`--fcfs … --rbf`), the universal fallback, `--scatter`,
`--hot` and `--mints` (including the wizard's selector path). When RBF is off,
the universal path stays fire-and-forget as before.

The T-0 payload retry is fast at first and then backs off: 250ms gaps for the
first 3s (signer lag is a startup phenomenon), then the old 2s cadence. A flat
short gap would spend the whole retry window against a rate bucket shared by
every key on the account.

## Building the plan across endpoints

A public mint's calldata is built from on-chain reads, and the plan is built
during the wait so it costs nothing. The endpoints are tried in order, and the
caller's timeout is the budget for the **whole sweep**, not per endpoint — four
dead endpoints would otherwise cost four times the budget, and the plan is
needed before the fire. Each attempt is capped at a fair share of the budget so
one dead endpoint cannot consume all of it; the share has a 500 ms floor so a
slow-but-alive endpoint later in the list is not cut off.

A read that fails is reported as a failure. An empty allowed-fee-recipient list
and a failed read of that list are different answers: the first is a property of
the drop, the second is a network fault, and only the first refuses the mint.

## Scatter.art

Scatter mints through a bespoke `mint(auth, quantity, affiliate, signature)`
entrypoint, so the generic selector probe cannot see it and OpenSea has no phases
for it. Instead the Scatter API builds the transaction — proof and signature
included:

```bash
npm start -- --scatter nockmilio --chain base --quantity 2
```

The wizard picks the same path up on its own: when OpenSea reports no phases and
the slug is a Scatter collection **at the same contract address**, it mints
through Scatter rather than reporting "no mintable mechanism". The address
comparison is the guard — a slug can exist on both platforms for different
collections.

A Scatter mint list carries fields the API returns and the code reads:

| Field | Meaning |
|---|---|
| `root` | The list key (Merkle root) the contract knows it by |
| `token_price` / `decimals` | Price per mint in **whole currency units** — `"0.001"` ETH, `"1111"` NOCK at 16 decimals. Not a wei string. |
| `unit_size` | NFTs received per unit of the quantity field. Asking for 5 NFTs from a `unit_size` 5 list is one unit. |
| `wallet_limit` / `list_limit` | Caps in NFTs; `4294967295` means unlimited |
| `start_time` / `end_time` | The mint window. A closed list is refused, not minted into |

Lists are chosen native-first (an ERC20 price cannot be compared with a native
one, and native needs no approval), then cheapest within one currency. A
requested quantity above the wallet's remaining allowance is refused with the
numbers, not silently clipped.

An ERC20-priced list needs an approval before the mint: the token contract's
`allowance` is read, and if it is short the collection contract is approved for
the max amount. The spender is the contract that will actually pull the tokens —
`mintTransaction.to`, which is the collection for an ordinary mint and a batch
contract for a batch mint.

Verified live against `nockmilio` (Base) and `cashcat` (Robinhood): collection
metadata, list selection, unit and cap arithmetic, the `/mint` quote (including
that the API's `paymentValue` matches the list price), the sold-out refusal, the
closed-window refusal, and the full approve-then-mint send path against a
scripted chain.

## Per-wallet caps

Every phase has a per-wallet limit, and it is not a static fact — the drop owner
can edit a stage in the last minutes before it opens. The minter treats it as
live information:

- **The eligibility report** prints `You can mint: N` per phase, where N is the
  tighter of the phase's own limit and the running cap left after what the wallet
  has already minted. `unknown` means it could not be determined, never zero.
- **The wizard** compares your quantity against the selected phase's cap. Above
  it, you are offered the clamp; below it, you are offered the raise. A headless
  run clamps silently and never raises — minting fewer than allowed is a valid
  choice, not an error.
- **Both fire paths re-read the cap at T-0.** A public mint rebuilds and re-signs
  at the reduced quantity; a signed mint re-fetches every payload, because the
  signature binds the quantity and the old calldata is now invalid. A failed
  re-read never stops the fire — the original plan is still the best information
  available, and the on-chain revert is the backstop.

## "Stated" versus guessed

Several fields are `0` when they have a real meaning — a price of `0` is a free
mint, a cap of `0` is unlimited. So an API response that does **not** state one
used to parse as `0` and quietly become the optimistic reading: an unpriced drop
was quoted as free, an uncapped one as unlimited.

Each of those now carries a `priceKnown` / `capKnown` / `mintedKnown` flag
records whether the API actually stated the value. When it did not, the price
prints `unknown`, the quantity check is skipped rather than passed, and the
allocation check is not run — instead of a favourable guess. The on-chain reads
set the flags from what the contract actually returned.

Signed payloads carry the stage OpenSea signed for, and the fire refuses a
payload whose stage differs from the one you selected.

Only what **both** sides state is compared, in order: the stage uuid, the stage
type, the stage window, and — last — the stage index:

| Surface | uuid | type | window | index |
|---|---|---|---|---|
| GraphQL | — | ✓ (calldata selector: `mintPublic` / `mintSigned` / `mintAllowList`) | ✓ (calldata `mintParams`) | ✓ |
| REST | ✓ | ✓ | ✓ | — |
| local / assembled | ✓ | ✓ | ✓ | — |

A GraphQL payload is checked by **type and window**. The window is the
interesting one: the MintActionTimeline *response* states none, but OpenSea signs
`startTime`/`endTime` into the calldata's `mintParams`, and that is what
separates two stages of the same type. On `lagrange-bend-by-jiwa` the two
`SIGNED_PRESALE` phases are 16:00–16:10 and 16:10–16:15 — a type-only check could
not tell them apart, a window check can.

The **index** is a last resort, consulted only when the window is missing on a
side and cannot arbitrate. Both sides stating an index is not the same as the two
numberings agreeing: on `lagrange-bend-by-jiwa` the public stage is `stageIndex` 0
while sitting at array position 2, so the API's numbering is demonstrably not the
array's, and the signed `dropStageIndex` has never been confirmed to match it
(confirming that needs a live presale). Refusing on the index alone could block
valid mints, which is the one direction this check must never err in.

An unrecognised type label on either side means "cannot tell" and the payload is
allowed through. Refusing on a vocabulary guess would block valid mints, which is
the one direction this check must never err in.

## When it fires

For a phase that is still in the future, the signed payload cannot exist yet, so
nothing is fetched before the wait. In the **last 30 seconds** before T-0 the
minter polls for a payload — OpenSea often signs shortly before the window —
and holds it for the fire. That window is bounded, and the wait is computed from
whatever time is actually left, so the fire lands on T-0 rather than 30 seconds
after it.

Both of those were wrong: the poll ran from the moment the run started (a
ten-minute schedule polled for nine and a half minutes) and the wait then slept
the original delay again, so a drop scheduled at T+100s fired at T+170s.

At T-0 the remaining wallets are fetched in the background and the fire is **not**
gated on them. The fire goes out the moment the first payload is in hand, with a
200ms coalescing window so wallets whose payloads arrive milliseconds apart
still leave in one blast; a wallet whose payload lands after that is blasted in a
second wave by the same code path once the first has gone out. One wallet with no
payload — ineligible, or served by a signer that is down — used to hold back
every other wallet for the full 30s retry window, losing their mints too.

Measured, two wallets with one payload 6s late: the ready wallet fired at
**T+271ms** instead of T+6s, and the late one still minted at T+6s. With both
payloads late by 300ms or by 6s, both still leave in a single blast.
