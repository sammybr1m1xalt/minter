<p align="center">
  <img src="assets/minter-logo.svg" alt="Minter — on-chain mint automation" width="640">
</p>

# NFT Sniper

A command-line tool for sniping NFT mints. It targets OpenSea's SeaDrop across
eight chains, and also mints **any** contract with a discoverable mint function —
ERC721/ERC1155, Manifold, Zora, Scatter, or a bespoke `mint()`. For a custom mint
site it can report every mint selector, acquire an allowlist proof (explicitly,
via a SIWE login, or by driving an injected wallet in headless Chrome), and
schedule the send against an on-chain phase or an operator-supplied time.

Two ways to mint:

- **Public stages** are built entirely from on-chain data — price, fee recipient
  and per-wallet limit all come straight from the SeaDrop contract. That means
  **no OpenSea account, login, or access token**, and **no API rate limits** to
  lose a public mint to.
- **Signed / allowlist / OVR / FCFS stages** need a free OpenSea API key to fetch
  a per-wallet signed mint payload. The signing itself is done locally; the API
  only supplies the signature bytes.

Every transaction is signed and serialised **before** the stage opens, so at the
exact start time the only work left is writing bytes to the network.

Multi-wallet: paste as many keys as you like and they all fire in parallel.

Detailed behaviour — architecture, selectors and site login, hot contracts and
the marketplace tools — lives in [`docs/`](docs/).

---

## Requirements

- **Node.js 18 or newer** — check with `node --version`.
- A wallet with the native token of the chain you're minting on
  (ETH on Ethereum/Base/Robinhood/Soneium/Ink, USDC on Arc, BNB on Longyu/BNB Chain).
- **Optional:** an installed Chrome/Chromium for `--site-browser`, the fallback
  that simulates an injected wallet on a custom mint site. `playwright-core` is
  used, so **nothing is downloaded automatically**; set `CHROME_PATH` if the
  browser is not in a standard location.

---

## Step 1 — Install

```bash
git clone https://github.com/sammybr1m1xalt/minter.git
cd minter
npm install
npm run build
```

Then confirm the build worked:

```bash
npm start -- --help
```

<details>
<summary>Install errors</summary>

**`Could not read package.json` / `Missing script: build`**
You're in the wrong folder. Run `cd minter` first.

**`npm` or `git` is not recognised**
Install [Node.js 18+](https://nodejs.org) and [Git](https://git-scm.com/downloads),
then reopen your terminal.

</details>

---

## Step 2 — Configure (optional but recommended)

```bash
cp .env.example .env
```

Open `.env` and add a private RPC URL for the chain you'll mint on:

```
RPC_URL_BASE=https://base-mainnet.g.alchemy.com/v2/YOUR_KEY
```

A free [Alchemy](https://alchemy.com) key takes two minutes and is the single
biggest factor in whether you win a contested mint. You can also paste it at the
prompt instead — the tool works without any `.env` at all, falling back to public
nodes.

> **Never put private keys in `.env`.** You paste them into the CLI at run time.
> They're held in memory for that run only and never written to disk.

### Every `.env` key

| Key | What it does | Default |
|---|---|---|
| `RPC_URL_ETHEREUM` / `RPC_URL_BASE` / `RPC_URL_ROBINHOOD` / `RPC_URL_ARC` / `RPC_URL_SONEIUM` / `RPC_URL_INK` / `RPC_URL_LONGYU` / `RPC_URL_BNB` | Private RPC for that chain. Overrides the built-in public endpoints. | _(empty — public nodes)_ |
| `RPC_URL` | A single endpoint, used when `CHAIN` matches the chain you pick. | _(empty)_ |
| `EXTRA_RPC_URLS` | Comma-separated extra endpoints, any chain. | _(empty)_ |
| `CHAIN` | Chain highlighted in the wizard menu, and the default for the FCFS branch. **The chain you settle on is written back here**, so a mint on one chain does not leave the next run aimed at the last one. | `base` |
| `MAX_FEE_PER_GAS` | Max-fee ceiling, in gwei. Pre-filled at the prompt. | `2` |
| `MAX_PRIORITY_FEE` | Tip, in gwei. Pre-filled at the prompt. | `0.05` |
| `GAS_LIMIT` | Gas limit per mint transaction. | `250000` |
| `OPENSEA_API_KEY` | Your own OpenSea key. Optional — see below. | _(empty)_ |
| `OPENSEA_SESSION_DIR` | Where SIWE session cookies are cached. | `.minter-session/` inside the project |
| `RPC_TIMEOUT_MS` | Per-request RPC timeout. | `15000` |
| `ETHERSCAN_API_KEY` | Needed for ABI lookups on chains Sourcify doesn't cover. | _(empty)_ |
| `OPENSEA_KEY_SYNC` | Set to `0` to stop the tool mirroring its auto-minted key into `.env`. | `1` |
| `PRIVATE_KEY` | A single wallet key, for headless runs. | _(empty)_ |
| `PRIVATE_KEYS` | Comma-separated wallet keys, for headless runs. | _(empty)_ |
| `WALLETS_FILE` | Path to a JSON file of wallet keys, for headless runs. | `wallets.json` |
| `CHROME_PATH` / `CHROMIUM_PATH` | Browser executable for `--site-browser`. Auto-detected from standard locations when unset. | _(empty)_ |

**Headless runs.** If `PRIVATE_KEY`, `PRIVATE_KEYS` or `WALLETS_FILE` supplies
keys, the wizard loads them instead of prompting — which is what makes an
unattended `npm start -- --fcfs <slug> --at "in 5m"` possible. Keys from the
environment are still held in memory only and never written to disk.

**You do not need an OpenSea API key.** A free key is auto-minted at runtime and
cached to disk in `.minter-cache/`, so the FCFS path works with a blank
`OPENSEA_API_KEY`. Keys older than 3 days are replaced automatically. Paste one
only if you want to manage your own.

---

## Step 3 — Run it

```bash
npm start
```

The wizard walks you through everything. Nothing is broadcast until you
explicitly confirm.

### Running it from anywhere

The package declares a `bin`, so a symlink on your `PATH` turns `minter` into a
normal command:

```bash
mkdir -p ~/.local/bin
ln -s "$PWD/dist/index.js" ~/.local/bin/minter

# only if ~/.local/bin is not on your PATH yet
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
```

```bash
cd ~/somewhere-else
minter --doctor
```

`npm link` does the same thing through npm instead of a hand-made symlink.

Where the config is read from stays predictable, so running it elsewhere
neither loses your keys nor scatters logs:

- `.env` — the **repo**, with a `.env` in the working directory overriding it.
- run logs — always the repo's `.minter-logs/`.
- `wallets.json` — the **working directory**, or `WALLETS_FILE`. This is the one
  exception: invoke it from the repo, or point `WALLETS_FILE` at the file, or
  pass keys through `PRIVATE_KEY` / `PRIVATE_KEYS`. Run from an unrelated
  directory with none of those set and the wizard simply has no keys to load —
  it will say so rather than minting with nothing.

### The wizard, step by step

| Step | What it wants |
|---|---|
| **1. Private keys** | Paste one per line, hidden as you type. Blank line to finish. Each key is confirmed back to you by its wallet address, so you can check you pasted the right one. |
| **2. Chain** | Ethereum, Base, Robinhood Chain, Arc, Soneium, Ink, Longyu or BNB Chain. |
| **3. Quantity** | How many NFTs **per wallet**. Checked against the phase's real cap at step 11b. |
| **4. NFT link** | An OpenSea / Scatter / Zora / Manifold link, a collection slug, a raw `0x` contract address, or a **custom mint site URL**. Chain aliases work too: `0xabc… on base`, `slug on arc`, `0xabc… on bnb`, `slug bsc`, `slug eth`. A contract address or item link always works with no API key. A site URL is scanned to a verified contract and then offers a choice: probe it directly, or simulate a web login for an allowlist proof. |
| **4b. Custom-site login** | Only for a site URL. Read-only probe reports `siwe` / `injected-only` / `walletconnect` / `unknown`. Choosing *simulate web login* (or `--site-auth` / `--site-browser`) fetches an allowlist proof before selector probing. A bare contract can be given a site URL later, when a gated selector is picked. |
| **5. RPC** | Paste a full URL, or just your Alchemy key and it expands automatically. Blank uses `.env`, then public nodes. Every endpoint is checked for its chain ID — any on the wrong chain is dropped, not blasted at. |
| **6. API key + slug** | Resolves a contract address to its OpenSea slug and obtains a working API key. |
| **7. SIWE sessions** | Warms a session for **every** wallet in parallel, so no wallet is still authenticating at T-0. |
| **8. Phase discovery** | Finds every active phase on the collection. If OpenSea knows nothing about the contract, the universal adapter probes the bytecode for a mint function instead. |
| **8a. Gas** | Ceiling and tip, with the live base fee shown above the prompt. |
| **8a2. Mint selectors** | Shown only when no phases were discovered (a custom site or bare contract): every mint function is listed with class, status, stage, opens, limits and price. Pick ranks to mint those selectors serially with quantity/limit checks, `--at` / `--watch-phase`, RBF and proof acquisition; blank continues the universal probe. A recognised launchpad keeps the phase flow — use `--mints` to inspect selectors there. |
| **9–10. Eligibility** | Probes every wallet against every phase and prints a matrix, including how many tokens each wallet can actually mint in each phase. |
| **11. Wallet + phase** | Pick which wallets and which phase to fire. Each option shows its mintable cap. |
| **11b. Quantity check** | Compares your quantity with the selected phase's cap. Above it, you are offered the clamp; below it, you are offered the raise. Headless runs clamp silently and never raise — minting fewer than allowed is a valid choice, not an error. |
| **12. Timing** | Wait for the stage to open, or fire now if it's already live. The selector path also honours `--at` and `--watch-phase`; if no proof was available when scheduling, you are asked whether to re-probe the site at fire time. |
| **12a. Replace-by-fee** | Optional. Opt in to re-sign a mint that has no receipt after 2.5s at a higher tip — same nonce, higher fee. |
| **12b. Price protection** | Optional cap — see below. |
| **14. Balances** | Shows each wallet's balance and refuses to fire if none can afford the upfront gas reservation. |
| **15. Confirm** | The summary. Type `y` to proceed. |
| **15b. Sell-after-mint** | Optionally plan an automatic sale of the minted tokens. |
| **16. Execute** | Pre-signs, holds, and fires at T-0. |
| **17. Sell** | If you opted in, sells each wallet's tokens into the best OpenSea offer. |

---

## CLI reference

| Command | What it does |
|---|---|
| `npm start` | Interactive wizard — keys, chain, quantity, NFT link, RPC, gas, timing |
| `npm start -- --help` | Print all CLI flags |
| `npm start -- --fcfs <slug\|0x…>` | FCFS/allowlist/OVR mode — multi-phase discovery, per-wallet pre-fetch, gas polling |
| `npm start -- --scatter <slug>` | Mint a Scatter.art collection — the Scatter API builds the transaction (proof + signature included) |
| `npm start -- --eligibility <slug\|0x…>` | Dry-run eligibility check — lists all active phases, whether your wallet can target each, and how many tokens it can mint |
| `npm start -- --doctor` | Read-only health report — config, wallets, key pool, SIWE sessions, and RPC latency/chain-id per chain. Exits 1 if anything will stop a run |
| `npm start -- --mints <target>` | Report every mint selector, then target several serially — proof, quantity, limits, `--at` / `--watch-phase`, RBF (see [All mint selectors](docs/selectors.md#all-mint-selectors---mints)) |
| `npm start -- --hot` | Rank contracts by distinct minters from mint logs, then target several serially across several chains (see [Hot contracts](docs/hot.md#hot-contracts---hot)) |
| `npm start -- --scan <url>` | Exploratory any-site scan — list candidate contract addresses and their evidence |
| `npm start -- --reveal-scan <contract>` | Check whether a drop's token-id → artwork mapping is public; `--rarity` scores the metadata (see [Reveal scan](docs/marketplace.md#reveal-scan---reveal-scan)) |
| `npm start -- --snipe [target]` / `--buy <id>` | Rarity + listing prices, then buy one or several listed tokens in one transaction (see [Listings](docs/marketplace.md#listings---listings---snipe---buy)) |
| `npm start -- --drop-uri` | Read SeaDrop's `DropURIUpdated` event history |
| `npm start -- --confirm <tx…>` | Re-ask the chain whether a transaction landed — by hash alone, so it works for a tx from an earlier run. Also `--confirm --last` / `--log <file>` / `--all` |
| `npm start -- wallet <cmd>` | `status` \| `encrypt` \| `decrypt` the wallet file (`--wallet` also works) — see [Encrypting the wallet file](docs/wallets.md#encrypting-the-wallet-file) |

### Flags

| Flag | Meaning |
|---|---|
| `--at <time>` | ISO 8601, unix seconds/ms, `"in 5m"`, `"6h"`, `"30s"`, local `"HH:MM"`, or compact full date `"26:12:18:18:30"`. All wall-clock forms use this machine's local timezone. |
| `--at-grace <ms>` | How long a scheduled selector is re-simulated while still closed (default 120000) |
| `--watch-phase <n>` | Poll `phase()` until it reaches n, then fire. For owner-controlled phases with no on-chain start time. |
| `--when-open` | Poll the chain and fire the moment the stage opens |
| `--rbf` | Enable replace-by-fee (re-sign at a higher tip after a 2.5s receipt stall). Asked interactively when omitted. |
| `--site <url>` | Attach a custom site to a target that is a bare contract address |
| `--site-auth` | Probe a custom site and, for SIWE sites, sign in with the wallet to fetch allowlist proof |
| `--site-browser` | Fallback for injected-only sites: drive `window.ethereum` in headless Chrome to fetch proof (needs Chrome/Chromium installed) |
| `--proof <hex,…>` | Comma-separated `bytes32` merkle-proof values for `--mints` or the wizard's selector path |
| `--signature <hex>` | 64- or 65-byte mint signature for `--mints` or the wizard's selector path |
| `--token-id <n>` | Fire on the minted supply reaching token position n (needs the id → artwork mapping from `--reveal-scan`) |
| `--max-price <price>` | Max total price in ETH, `"free"`, `"0.05/unit"`, `"0.05total"`, or `"any"` (no cap) |
| `--wallets <spec>` | `all` \| `N` \| `1,3,4` — 1-based. An unknown spec, an out-of-range index, a duplicate or `0` is **refused** naming the problem, not clamped or silently narrowed. Indices are applied in wallet order however you type them. `--snipe`/`--buy` accept the same spec to choose which loaded wallet buys |
| `--chain <key>` | `ethereum` \| `base` \| `robinhood` \| `arc` \| `soneium` \| `ink` \| `longyu` \| `bnb` (`bsc` is an alias) |
| `--quantity <n>` | NFTs per wallet (default 1) |
| `--doctor` | Health report: config, wallets, key pool, sessions, RPC per chain (read-only, exits 1 on a blocker) |
| `--logger [file]` | Read a run log as a digest — newest, a file, or `-` for stdin |
| `--confirm <tx…>` | On-chain receipt audit for transactions already sent. Verdicts are SUCCESS, REVERTED, PENDING, NOT_FOUND or TIMEOUT; a hash that is not `0x` + 64 hex is refused rather than sent to the RPC |

A target may also be given positionally (`npm start -- <target>`) when it is not
passed to `--fcfs`.

```bash
npm start -- --fcfs de-bots
npm start -- --fcfs de-bots --at "in 5m" --max-price 0.01
npm start -- --fcfs de-bots --chain base --quantity 2 --rbf
npm start -- --eligibility 0x8d80efb61341e4b8459fbb52b213d5c25a1af179
npm start -- --doctor
npm start -- --logger
npm start -- --confirm 0xabc… 0xdef…
npm start -- --confirm --last
npm start -- --fcfs 0xabc… on base --quantity 3 --wallets all
npm start -- --scatter nockmilio --chain base --quantity 2
```

---

## Understanding gas

Three different numbers, and mixing them up is the most common way to lose a mint:

| Term | What it is | Who sets it |
|---|---|---|
| **Base fee** | The network's price. Burned. | The chain |
| **Priority fee** (tip) | Paid on top, to the block producer | You |
| **Max fee** | The ceiling you'll tolerate | You |

**You pay base fee + tip.** The max fee is only a cap — if the base fee is
0.006 gwei and your tip is 0.05, you pay 0.056 gwei no matter whether your
ceiling is 2 or 200.

**But the ceiling is not free.** Before a node will even accept your transaction,
it checks that your wallet holds `gasLimit × maxFee + mint price`. So a high
ceiling with a thin wallet gets rejected outright, even though the real cost is
tiny. The tool checks this before firing and tells you the highest ceiling your
balance can support.

A SeaDrop mint uses roughly **135,000 gas** for quantity 1.

---

## Supported chains

| Chain | Chain ID | Native token | Explorer |
|---|---|---|---|
| Ethereum | 1 | ETH | etherscan.io |
| Base | 8453 | ETH | basescan.org |
| Robinhood Chain | 4663 | ETH | robinhoodchain.blockscout.com |
| Arc | 5042 | USDC | explorer.arc.io |
| Soneium | 1868 | ETH | soneium.blockscout.com |
| Ink | 57073 | ETH | explorer.inkonchain.com |
| Longyu | 668800 | BNB | explorer.longyu.network |
| BNB Chain | 56 | BNB | bscscan.com |

Longyu was verified live (`eth_chainId` = `0xa3480`, explorer HTTP 200). OpenSea's
live `/api/v2/chains` does not list it, so OpenSea stage/payload flows are NOT
available there; RPC, explorer links and generic contract probing are.

The native gas token's decimals are per chain (`nativeDecimals` on the profile);
Arc's USDC is 6 decimals, every other chain here defaults to 18, so balance and
fee displays use `formatUnits` rather than a hardcoded `formatEther`.

BNB Chain (`bnb`, chain id 56 / `0x38`) uses `RPC_URL_BNB`, and `bsc` is accepted
as an input alias in `--chain`, `CHAIN` and pasted targets. All three built-in
public endpoints were verified live against `eth_chainId` (`0x38`), and the
tool's own chain-ID check accepts them with none dropped. OpenSea chain/payload
support is not assumed here either: if OpenSea does not list it, use the
chain-agnostic paths (RPC, explorer links, generic mint probing, `--hot`).

---

## What it protects you from

Each of these is checked *before* anything is broadcast:

- **Ceiling below the base fee** — rejected by every node. Can't be entered.
- **Tip** — any value from 0 upward is accepted; it is no longer capped at your
  max-fee answer. A tip above the ceiling is warned about, since a node will
  reject that combination until the ceiling is raised.
- **Wallet can't cover the upfront reservation** — refuses to fire and tells you
  the ceiling you *can* afford.
- **Firing before the stage opens** — SeaDrop reverts with `NotActive` and burns
  gas. "Fire now" isn't offered when the stage opens later.
- **Wrong network** — every RPC is checked for its chain ID; any on the wrong
  chain is dropped rather than blasted at. A target that resolves to a different
  chain than the one you picked switches chains and re-resolves endpoints instead
  of silently minting on the wrong one.
- **Quantity above the per-wallet cap** — measured against the phase's real cap
  before you fire, and re-checked at T-0. A drop whose limit is edited down in
  the last minutes is adjusted for rather than broadcast to revert.
- **A stalled RPC** — every network call is bounded; ethers' own 5-minute
  `FetchRequest` default is not allowed to hold a mint hostage.
- **A mint that never confirmed** — a missing receipt is reported as `UNKNOWN`,
  not `SUCCESS`. A wallet that did not mint is never treated as having minted.
- **A proof-gated selector without proof** — no proof is fabricated. It is refused
  before any wait or broadcast, with a step-by-step account of what was tried.
  With a custom site attached, the site is probed again at fire time if no proof
  was available when the schedule was set.
- **An over-limit quantity on a selector** — `walletLimit()` / `allowlistLimit()` /
  `mintedBy()` are read and compared before scheduling; an over-limit request
  warns with the exact figures and offers an adjustment instead of waiting only
  to be skipped.
- **A browser-simulated login that tries to spend** — the headless wallet shim
  answers account and signing requests but refuses `eth_sendTransaction`, so the
  browser can never broadcast behind the tool's back.

If a transaction is rejected by every endpoint, it says so plainly instead of
waiting for a receipt that will never exist.

---

## Security

- Private keys are pasted at run time and kept in memory. They are **never
  transmitted anywhere** except as a locally-signed transaction, and never
  printed — not to the console, not to a run log.
- The one optional at-rest store is the wallet file (`wallets.json`, or
  `WALLETS_FILE`), and it can be encrypted — see
  [Encrypting the wallet file](docs/wallets.md). `.env`, `wallets/`,
  `wallets.json` (including the `.tmp-*` a write renames into place) and
  `*.key` are git-ignored. A `WALLETS_FILE` pointed somewhere else is only as
  ignored as you make it — check with `git check-ignore -v <path>`.
- Every piece of runtime state lives inside the project and is git-ignored:
  `.minter-cache/` (API key pool), `.minter-session/` (SIWE sessions) and
  `.minter-logs/` (per-run logs). All three are created automatically on first
  use — nothing to pre-create.
- Use dedicated hot wallets funded with only what you intend to spend.
- Read [`src/local-mint.ts`](src/local-mint.ts) if you want to verify exactly what
  gets signed and sent.

---

## Documentation

The README covers setup, the wizard and the CLI. Detailed behaviour lives in `docs/`:

- [Architecture](docs/architecture.md) — the two mint paths, the contract screen, signed payloads (GraphQL vs REST), eligibility and the API key pool, run logs, RBF and how the fire reaches the chain.
- [Adding a chain](docs/adding-a-chain.md) — chain profile, aliases, RPC endpoints, site-scanner sentinels and how to verify a new chain.
- [Mint selectors, site scan and custom-site login](docs/selectors.md) — `--mints`, selector classes and status, quantity and limit checks, `--at` / `--watch-phase`, proof and signature, SIWE login and the headless-browser fallback.
- [Hot contracts](docs/hot.md) — `--hot` ranking, multi-chain and multi-target selection, wallet round-robin and the fast SeaDrop-public executor.
- [Marketplace and reveal tools](docs/marketplace.md) — `--drop-uri`, `--reveal-scan`, `--rarity`, `--listings` / `--snipe` / `--buy`, and late-mint confirmation.
- [Sell-after-mint](docs/sell-after-mint.md) — how the sell plan is made before the mint and why offers are re-read after it.
- [Wallet files and encryption](docs/wallets.md) — formats, passphrases and what encryption does and does not protect.
- [Verification scripts](docs/verification.md) — the `test` branch, CI and the latency/fire harnesses.
- [Known issues and troubleshooting](docs/troubleshooting.md) — non-blocking quirks and common error messages.

---

## License

MIT
