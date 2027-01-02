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
npm run setup          # installs dependencies + builds; safe to re-run
```

`npm run setup` is the first-run command: it checks Node, installs the npm
packages it is missing, builds `dist/`, and tells you about anything it cannot
install itself. `npm install && npm run build` does the same thing by hand.
For the desktop window, `npm run setup:window` also installs Electron and reports the
GTK libraries it needs — see [what to install](docs/gui.md#what-you-need-installed).

Then run it — no separate build step, on any machine, first time or not:

```bash
npm start -- --help     # the CLI
npm start -- --gui      # the window
```

![The minter window: a Mints run, with its selector report, the total line and the held press](docs/img/gui-run.png)

`npm start` builds what is missing before it runs anything: `dist/` on a fresh
clone, the window's own compile for `--gui`, Electron if the window needs it. It
prints one line saying so, takes about fifteen seconds the first time, and does
nothing at all afterwards. Nothing is asked interactively, and a plain CLI run
never touches the window's dependencies.

The build's last step puts `minter` itself on your `PATH` — the same CLI, from
any directory, with no `npm start --` prefix and no global install:

```bash
minter --help      # exactly what npm start -- --help runs
minter             # the wizard
```

Where it lands, why, and how to override it: [running it from
anywhere](#running-it-from-anywhere).

`minter --gui` does the same for itself, whatever way it was started — the
installed binary, `node dist/index.js`, a checkout someone pulled a week ago. If
the dependencies are missing it installs them, and if `dist/` is missing or older
than `src/` it compiles it again before the window opens; on a read-only copy it
installs Electron machine-wide instead of failing, and `MINTER_GUI_NO_PROVISION=1`
turns the whole thing off. See [one command, first time](docs/gui.md#one-command-first-time).

Want the window as one self-contained executable instead of `npm` + Electron?
`npm run package:linux` (or `package:mac` / `package:win`) writes
`release/minter-<platform>-<arch>/minter` — node, Chromium and the CLI included, no
Node install needed on the target machine. See
[building a single binary](docs/gui.md#building-a-single-binary).

<details>
<summary>Install errors</summary>

**`Could not read package.json` / `Missing script: build`**
You're in the wrong folder. Run `cd minter` first.

**`minter: command not found`**
It was installed, but into a directory only a *new* shell searches — open one, or
`exec $SHELL`. `node scripts/install-bin.cjs --verbose` says which directory it
chose and why; `MINTER_BIN_DIR` moves it. The build never fails over this, so a
missing command is not a failed install.

**`npm` or `git` is not recognised**
Install [Node.js 18+](https://nodejs.org) and [Git](https://git-scm.com/downloads),
then reopen your terminal.

**The window will not open**
Run `npm run window:selftest` — it boots the real app, waits, and prints either
`window is up` or the exact link that broke, then exits 0 or 1. `npm run window:doctor`
is the other half: a plain window with no minter code in it, which tells you whether
the machine can show a window at all. For the full picture run
`MINTER_GUI_DEBUG=1 npm run app` — since v1.2.1 the window reports load failures,
dead renderers and a second instance holding the lock instead of staying silent.
See [if the window does not appear](docs/gui.md#if-the-window-does-not-appear), and
[the audit of the window's code](docs/gui-audit.md).

**`libgtk-3.so.0: cannot open shared object file`**
Electron needs GTK/NSS libraries that a bare Linux desktop image often lacks.
`npm run setup:window` prints the exact install command for your distro (and runs it
when you already have root or passwordless sudo). The CLI never needs them.

**Electron version**
The window uses whichever Electron is on the machine — this project's, a global
one, or `electron` on `PATH` — and `--gui` prints which. Anything from v22 up runs;
older starts with a warning. See [which Electron it
uses](docs/gui.md#which-electron-it-uses).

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

`npm run build` ends by installing `minter` on `PATH`, so it is a normal command
from any directory — on Linux, macOS and Windows, without `npm link`, without
`npm install -g`, and without `sudo`:

```bash
cd ~/somewhere-else
minter --doctor
```

Every command in the [CLI reference](#cli-reference) written as
`npm start -- --x` can be written `minter --x`. Arguments are passed through
untouched; `minter` and `npm start` run the same `dist/index.js`.

The shim goes into a directory that is *already* searched, chosen at build time:

| | Directory | Chosen when |
|---|---|---|
| 1 | next to the `node` binary that ran the build | that directory is writable — nvm, volta, asdf, homebrew, a local node |
| 2 | npm's global bin (`npm prefix -g`) | writable — the place `npm link` would have used |
| 3 | `~/.local/bin` (Linux/macOS) · `%LOCALAPPDATA%\Programs\minter\bin` (Windows) | neither of the above was writable — created, then added to `PATH` |

There is no symlink into `/usr/local/bin`, because that is the one location that
needs root, which is the step this removes. Windows gets `minter.cmd`; POSIX gets
a `sh` shim that prefers `node` from `PATH` and falls back to the absolute one
that installed it, since version managers move `node`.

The `PATH` entry, when one is needed, is a single guarded block in the rc file of
the shell that ran the build (`.bashrc`, `.zshrc`, fish's `config.fish`) — or the
Windows **user** `PATH` via PowerShell's .NET setter rather than `setx`, which
truncates at 1024 characters. A new shell picks it up; `exec $SHELL` does it in
the current one.

| To | Do |
|---|---|
| install nothing | `MINTER_NO_PATH=1 npm run build` |
| install somewhere else | `MINTER_BIN_DIR=/path/to/bin npm run build` |
| see the decision without making it | `node scripts/install-bin.cjs --verbose --dry-run` |
| re-install and hear why | `node scripts/install-bin.cjs --verbose` |
| leave CI alone | nothing — it is already skipped when `CI` is set (`MINTER_PATH_IN_CI=1` overrides) |

Two things it cannot solve for you. The shim names the checkout that built it, so
a moved checkout leaves a stale command — the next `npm run build` rewrites it,
and switching `node` versions can do the same by moving the directory. And with
two checkouts, whichever was built last is the `minter` you get: `minter
--version` prints the build hash *and* the absolute path it is running from,
which is the answer to which one that is.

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
| **2b. NFT vs token** | Asks whether this run is about **NFT mints** or **fungible tokens (ERC-20 / BEP-20)** so the right handlers are called. Token mode runs a sub-menu over `--tokens-hot`, `--tokens-ape`, `--volume-sweep` (asks data source), `--classify`, `--lp-inspect`, `--token-buy`, `--lp-create` and `--lp-supply` (asks **create vs supply**, then **V2 / V3 / V4** pool-type tag, then a runtime-verified **counterpart menu**: native auto-wrapped, wrapped native, up to five on-chain-verified stables, discovered pools, or raw CA). **No operation dead-ends as a read-only screen:** discovery, sweep, classify and inspect each end with an actionable follow-up (buy, inspect, supply or create); broadcast paths always `--dry-run` first with explicit confirmation. Menus accept multiple numbers in order (e.g. `3,1,2`) and execute them in that exact arrangement, and discovered CAs are always reported in full for copy/paste. NFT mode continues to step 3. `--mode nft\|token` skips the question. |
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

Written `npm start -- --x` below. After the build, `minter --x` is the same
command with the same arguments ([running it from anywhere](#running-it-from-anywhere)).

| Command | What it does |
|---|---|
| `npm start` · `minter` | Interactive wizard — keys, chain, quantity, NFT link, RPC, gas, timing |
| `npm start -- --help` | Print all CLI flags |
| `npm start -- --version` · `minter --version` | Which build this is and the absolute path it runs from — the answer when a `minter` on `PATH` disagrees with the checkout you just pulled |
| `npm start -- --fcfs <slug\|0x…>` | FCFS/allowlist/OVR mode — multi-phase discovery, per-wallet pre-fetch, gas polling |
| `npm start -- --scatter <slug>` | Mint a Scatter.art collection — the Scatter API builds the transaction (proof + signature included) |
| `npm start -- --eligibility <slug\|0x…>` | Dry-run eligibility check — lists all active phases, whether your wallet can target each, and how many tokens it can mint |
| `npm start -- --doctor` | Read-only health report — config, wallets, key pool, SIWE sessions, and RPC latency/chain-id per chain. Exits 1 if anything will stop a run |
| `npm start -- --update` | Pull the branch this checkout tracks (fast-forward only) and rebuild what the new code needs: dependencies, the CLI, the window. `--check` reports whether you are behind and changes nothing. Refuses a dirty tree, a divergence, or a branch that tracks nothing — and names the files |
| `npm start -- --mints <target>` | Report every mint selector, then target several serially — proof, quantity, limits, `--at` / `--watch-phase`, RBF (see [All mint selectors](docs/selectors.md#all-mint-selectors---mints)) |
| `npm start -- --hot` | Rank contracts by distinct minters with a per-wallet limit column, then target several serially across chains; an exhausted target warns and is skipped (see [Hot contracts](docs/hot.md#hot-contracts---hot)) |
| `npm start -- --tokens-hot` / `--tokens-ape` | Rank newly active ERC-20s on-chain by distinct buyers + pool creation (enriched with swap logs and OpenSea market data), **load wallets and ask which wallet and token(s)**, print OHLCV + OpenSea/on-chain dossier, ask the amount in each token's chain gas token, then dry-run and buy through the full gates; `--no-buy` keeps it read-only (see [Interactive ape flow](docs/tokens.md#interactive-ape-flow---tokens-hot--tokens-ape)) |
| `npm start -- --token-buy <erc20> --amount <eth>` | Direct simulated swap with min-out calldata checks and wallet choice prompt — OpenSea quote, or runtime-verified V2/V3 pool discovery on BNB (including Flap.sh launches) where OpenSea has no swaps (see [Layer 2](docs/tokens.md#layer-2---token-buy)) |
| `npm start -- --lp-inspect <pool\|token> --chain <key>` | Read-only ERC-20 liquidity-pool screen (v2/v3): depth, window volume, fee APR, divergence loss and break-even turnover. A **token CA** auto-discovers its pools on-chain via verified factories (see [Liquidity provision](docs/tokens.md#liquidity-provision-read-only-inspection---lp-inspect)) |
| `npm start -- --lp-create <erc20> --chain <key>` | Seed the first v2/v3/v4 pool for an LP-less token — you set `--initial-price`, verified DEX/fee tier, dry-run and receipt-gated steps (see [Pool type tags and LP operations](docs/tokens.md#pool-type-tags-and-lp-operations---pool-type---lp-create---lp-supply)) |
| `npm start -- --lp-supply <erc20> --chain <key>` | Supply liquidity to an existing verified v2/v3/v4 pool — live ratio/PoolKey checks, dry-run then receipt-gated steps |
| `npm start -- --volume-sweep` | Read-only screen for high `5m`/`1h`/`4h`/`24h` volume ERC-20s with liquidity ≤ 10–20% of market cap, OpenSea + bounded on-chain fallback (see [Thin-liquidity sweep](docs/tokens.md#thin-liquidity--high-volume-sweep---volume-sweep)) |
| `npm start -- --classify <ca> --chain <key>` | Read-only contract standard tags and routing: ERC-20 / Base's native B20 precompile / BEP-20 (informal B20, BNB20, BSC20 on BNB) vs ERC-721 / ERC-1155 / ERC-5679, EOA, proxy, callable scripts (see [Contract classification](docs/selectors.md#contract-classification---classify)) |
| `npm start -- --challenge <url>` | Drops that gate minting behind a puzzle instead of a public `mint()`: asks the site for a grid for your wallet, decodes it, answers it, and submits the signed voucher with `mint(price, expiry, signature)`. `--count` (per wallet), `--wallets` (**every** selected wallet runs), `--parallel N` wallets at once, `--for 5m` as a budget, `--chain`, `--mints`, `--dry-run`, `--force`. Each wallet is its own pipeline — solve → simulate *that wallet's* voucher → send → confirm — and a voucher that would revert is thrown away for a fresh challenge instead of burning the wallet's only mint |
| `npm start -- --challenge <url>` | Challenge-gated mints. Detected automatically: `--scan` and a site resolution say `this drop hands out a challenge — use: minter --challenge <origin>` instead of dead-ending on "no mint selector". See the CLI reference row below |
| `npm start -- --scan <url>` | Exploratory any-site scan — list candidate contract addresses with their evidence, and for the top three, **which chain they are a contract on** (`code on ink`). A page whose drop lives on Ink says so rather than leaving you to guess; `--no-chains` skips the on-chain check |
| `npm start -- --reveal-scan <contract>` | Check whether a drop's token-id → artwork mapping is public; `--rarity` scores the metadata (see [Reveal scan](docs/marketplace.md#reveal-scan---reveal-scan)) |
| `npm start -- --snipe [target]` / `--buy <id>` | Rarity + listing prices, then buy one or several listed tokens in one transaction (see [Listings](docs/marketplace.md#listings---listings---snipe---buy)) |
| `npm start -- --drop-uri` | Read SeaDrop's `DropURIUpdated` event history |
| `npm start -- --confirm <tx…>` | Re-ask the chain whether a transaction landed — by hash alone, so it works for a tx from an earlier run. Also `--confirm --last` / `--log <file>` / `--all` |
| `npm start -- wallet <cmd>` | `status` \| `encrypt` \| `decrypt` the wallet file (`--wallet` also works) — see [Encrypting the wallet file](docs/wallets.md#encrypting-the-wallet-file) |

### Flags

Anything not passed as a flag is asked interactively: keys, chain, quantity,
NFT link, RPC, gas, timing and replace-by-fee. Values are validated before any
network call — a missing value, a negative number or an unknown flag is refused
with a message naming the problem, never silently defaulted or treated as a
target. Aliases are in parentheses; `npm start -- --help` prints the short list.

#### Timing and firing

| Flag | Value / default | Applies to | Effect |
|---|---|---|---|
| `--at <time>` | ISO 8601 (`2026-12-18T18:30:00Z`), unix seconds or ms, `"in 5m"`, `"30s"`, `"6h"`, local `"6:00"`, compact `26:12:18:18:30` or `2026:12:18:18:30:05` | wizard, `--fcfs`, `--mints` | Schedule against an **operator-supplied** time (not a chain-verified one). Wall-clock forms use this machine's local timezone; invalid compact dates are refused. The tx is re-simulated at fire time and retried for `--at-grace` ms if still closed. |
| `--at-grace <ms>` | default `120000` (120s) | `--mints`, wizard selector path | How long a selector scheduled with `--at` is re-simulated while still closed before that selector is reported failed and the next one is tried. |
| `--watch-phase <n>` | non-negative integer | wizard selector path, `--mints` | Poll `phase()` every 2s and continue once it reaches `n` — for owner-controlled phases with no on-chain start time. Combine with `--at` to pin both a phase and a wall-clock time. |
| `--watch-timeout <ms>` | default `3600000` (1h), minimum `1000` | `--mints` | Override the `--watch-phase` polling budget. |
| `--when-open` (`--open`) | boolean | wizard, `--fcfs` | Poll the chain and fire the moment the stage opens, instead of asking for a time. |
| `--token-id <n>` | positive integer | wizard, `--snipe` | Fire when the minted supply reaches this token **position** (not an NFT id to buy). Needs the id → artwork mapping from `--reveal-scan`; to buy a specific token use `--snipe --token-id`. |
| `--rbf` | boolean; asked interactively when omitted | public wizard, `--fcfs`, `--scatter`, `--hot`, `--mints` (including the wizard's selector path) | Replace-by-fee: after a 2.5s receipt stall, re-sign the **same nonce and calldata** at a higher tip (average of the last ten tips, 10% floor, cap `max(1.1×old, 2×baseFee + tip)`), up to three rounds. A receipt or consumed nonce stops it, so a mint that landed is never replaced. |
| `--yes` (`-y`) | boolean | `--mints`, `--hot`, `--reveal-scan`, `--snipe` | Skip the per-item confirmation prompt. The interactive wizard still confirms at step 15. |

#### Wallets, gas and spend

| Flag | Value / default | Applies to | Effect |
|---|---|---|---|
| `--wallets <spec>` (`-w`) | `all`, `N`, or `1,3,4` (1-based) | wizard, `--fcfs`, `--mints`, `--hot`, `--snipe`, `--tokens-hot`, `--tokens-ape`, `--token-buy`, `--lp-create` | Choose which loaded wallets send. An unknown spec, `0`, an out-of-range index or a duplicate is **refused** by name, not clamped. Interactive token flows also print a numbered wallet list and prompt for the choice (encrypted `wallets.json` asks for its passphrase once). `--mints` assigns wallets round-robin to selected selectors, `--hot` to targets, and `--tokens-hot`/`--tokens-ape` to picked tokens. |
| `--quantity <n>` (`-q`, `--amount`) | integer `1..10000`, default `1` | wizard, `--fcfs`, `--mints` | NFTs per wallet. `--mints` also accepts `1:2,3:4` to set a quantity per **table rank** (unlisted ranks stay at 1). Checked against `walletLimit()` / `allowlistLimit()` / `mintedBy()` **before** any `--at` or `--watch-phase` wait. |
| `--max-price <price>` (`-p`, `--maxprice`) | ETH decimal, `free`, `any` (`none` / `unlimited`), `0.05/unit`, `0.05total`; default no cap | wizard, `--fcfs` | Refuse a mint above the cap. A plain number is per NFT; `/unit` states that explicitly and `total` caps the whole mint. |
| `--chain <key>` (`--chains` in `--hot`) | `ethereum`, `base`, `robinhood`, `arc`, `soneium`, `ink`, `longyu`, `bnb` (`bsc` alias), `xlayer` (`x-layer` alias) | every command | Chain to mint or read on. **Required**: nothing has a default chain. Say it here, name it in the target (`0xabc… on base`, an OpenSea link), or set `CHAIN` in `.env`; with none of the three, the command refuses and lists the chains. `--hot` additionally accepts comma-separated, space-separated and repeated keys plus `all`; aliases collapse to one scan each. |
| `--mode <nft\|token>` | `nft` (default flow) or `token` | wizard | Answer to step 2b, skipping the prompt: `nft` continues to quantity/target/mint, `token` enters the fungible-token handler menu. |
| `--rpc <url>` | repeatable | `--mints`, `--hot`, `--reveal-scan`, `--snipe`, wizard token branch | Add an endpoint, overriding `.env` and the public fallbacks. Every endpoint is chain-id checked; ones on the wrong chain are dropped, not blasted at. |

#### Target, site and off-chain mint data

| Flag | Value / default | Applies to | Effect |
|---|---|---|---|
| `--site <url>` | URL | wizard, `--mints` | Attach a custom mint site to a target that is a bare contract address, so gated selectors can be probed for proof. |
| `--site-auth` | boolean | wizard, `--mints` | Probe the site's HTML/bundles for an auth mechanism; for a SIWE site, sign in with the wallet and look for a proof/eligibility endpoint. Opt-in because it signs a login message. |
| `--site-browser` | boolean | wizard, `--mints` | For injected-only sites, drive `window.ethereum` in installed headless Chrome to fetch proof. Read-only RPC is proxied and `eth_sendTransaction` is refused, so the browser cannot spend. `playwright-core` never downloads a browser — set `CHROME_PATH` if detection fails. |
| `--proof <hex,…>` | comma-separated `bytes32` values (`0x` + 64 hex each) | wizard selector path, `--mints` | Primary path for merkle proofs. Always re-simulated on-chain before a transaction is built; never fabricated. |
| `--signature <hex>` | `0x` + 64 or 65 bytes | wizard selector path, `--mints` | Mint signature for signature-gated selectors; also re-simulated before broadcast. |

#### Selector and hot-contract targeting

| Flag | Value / default | Applies to | Effect |
|---|---|---|---|
| `--select <spec>` | `N`, `N,M`, `N-M`, `all` | `--mints` | Pick which numbered selector rows to send. Chosen selectors are screened, built and broadcast **serially** with a result each (confirmation per selector unless `--yes`). |
| `--target <spec>` (`--targets`) | `N`, `N,M`, `N-M`, `all` / `*` | `--hot` | Pick which numbered hot rows to mint. Ranks are the printed table numbers across all chains and windows, deduplicated and processed in ascending order, serially. Required for a headless run. |
| `--window <w>` | `5m`, `15m` (default), `30m`, `1h`, `4h`, `6h`, `12h`; comma-separated for several | `--hot` | Log window used to rank contracts by distinct minters. |
| `--top <n>` | `1..100`, default `10` (`--hot`), `20` (`--reveal-scan`), `50` (`--drop-uri`) | `--hot`, `--reveal-scan`, `--drop-uri` | How many ranked rows to print. |
| `--new <hours>` | positive hours | `--hot` | Keep contracts deployed within N hours, on any chain, no key. Ages come from the chain's own history, then Sourcify, then Etherscan where a key is present; an unreadable deploy time is excluded, not guessed as old. |

#### Read-only and diagnostic flags

| Flag | Effect |
|---|---|
| `--eligibility <target>` | Dry run: all active phases, whether each wallet can target them and how many tokens it can mint. Sends nothing. |
| `--lp-inspect <pool\|token> --chain <key>` | Read-only v2/v3 pool screen: `--window 15m\|1h\|4h\|24h`, `--position-usd <n>`, `--price-move <pct>`, `--scan-blocks <n>`, `--top <1..10>`. A token CA discovers its pools via factory getters + creation logs; reports TVL, volume, fee APR, IL and break-even turnover; never signs. |
| `--lp-create <erc20> --chain <key>` | First-pool creation (v2/v3/v4): `--pool-type`/`--version` (`v2`\|`v3`\|`v4`), `--initial-price`, `--amount0`/`--amount1`, `--fee <pct>`, `--tick-spacing` (v4), `--dex`, `--pair-token`, `--factory`/`--npm`/`--router`, `--tick-lower`/`--tick-upper`, `--slippage-bps`, `--dry-run`, `--yes`, `--rbf`. Requires `--yes` to broadcast. |
| `--lp-supply <erc20> --chain <key>` | Supply to an existing pool: `--pool-type` (`v2`\|`v3`\|`v4`), `--amount0`/`--amount1`, `--fee`, `--pool <addr>` (v2/v3), `--pool-id <bytes32>` (v4), `--allow-hooks` (opt-in for hooked CL pools), `--dry-run`, `--yes`, `--rbf`. |
| `--volume-sweep` | Read-only: `--source auto\|opensea\|onchain`, `--native-usd <n>`, `--chain`, `--window`, `--tokens`, `--top`, `--max-liquidity-mcap-pct` (20), `--min-volume-mcap-pct` (10), `--all-windows`, `--min-volume-usd`, `--rpc`. Ranks high-volume tokens with thin liquidity vs mcap; never signs. |
| `--classify <ca> --chain <key>` | Read-only: ERC-20/BEP-20/NFT/EOA/proxy/callable tags with `confirmed`/`inferred`/`unknown` confidence, capability flags and command routing. Also shown at wizard step 6. |
| `--scan <url> [--timeout ms] [--no-bundles]` | Exploratory any-site scan — candidate contracts ranked with their evidence. `--timeout` defaults to `15000` ms; `--no-bundles` skips linked JS chunks. |
| `--reveal-scan <contract> …` | `--chain`, `--rpc` (repeatable), `--blocks <n>` (default `2000`), `--ids 1,2,3` (default `1..5`), `--gateway <url>`, `--no-deep`, `--ipfs <link>`, `--opensea`, `--rarity`, `--limit <n>` (default `100`, `0` = all), `--concurrency <n>` (default `8`), `--top <n>`, `--pick <n>`, `--listings`, `--verify-ipfs`, `--slug <slug>`. See [Marketplace and reveal tools](docs/marketplace.md). |
| `--drop-uri [--from-block n] [--to-block n] [--blocks n] [--top n]` | Read SeaDrop's `DropURIUpdated` log history. `--blocks` defaults to `50000`, `--top` to `50`; `--from-block` must not exceed `--to-block`. |
| `--confirm <tx…>` | Receipt audit by hash: SUCCESS / REVERTED / PENDING / NOT_FOUND / TIMEOUT. Alternatives: `--last`, `--log <file>` (`--file` alias), `--all`; `--chain <key>` (else `$CHAIN`, else the chain recorded in the log it is reading) and `--budget <ms>` (default `60000`). |
| `--logger [file]` | Digest a run log — newest, a specific file, or `-` for stdin. |
| `--doctor` | Read-only health check of config, wallets, key pool, sessions and RPC per chain. Exits 1 on a blocker. |
| `--update [--check]` | Fast-forward this checkout to its upstream, then rebuild only what the pull changed (`npm install` / `npm run build` / `npm run build:app`, planned by the same staleness check `--gui` uses). `--check` reports only. Says "already up to date" with the version and commit it means; rebuilds a stale `dist/` even when nothing was pulled. It also repairs what a pull leaves broken: a `dist/` older than its sources is rebuilt, and an Electron whose package is installed but whose program never downloaded (an npm holding install scripts) gets `npm rebuild electron` — with the approve-scripts line if that is what is holding it. Never merges, rebases, stashes, or pulls over a file you have modified — it refuses per file, exactly as git does, and names the ones it would have overwritten; changes to files the update does not touch are carried and said out loud. Exit 0 current/updated · 1 pull or build failed · 2 refused, nothing changed. |
| `--challenge <url> [--count n] [--chain key] [--mints addr] [--dry-run] [--force]` | Challenge-gated (voucher) mint. Reads a challenge from the drop's `/api`, decodes the code out of the grid, answers within the window, and mints with the returned voucher — one fresh challenge per mint. Stops instead of retrying when the drop is sold out or the wallet is capped, and reads supply from `totalSupply()` as well as the site's flags (`--force` asks anyway). Vouchers are wallet-bound and short-lived, so the whole loop runs in one go. |
| `--auth-scan <url>` | Read-only: can a headless run finish on this site? Reports third-party sign-in (X, Discord, Google, …), wallet gates and human challenges with the evidence for each, plus same-origin route probes. `--no-probe`, `--json`. Exits 2 when the answer is "no". |
| `--gui` | Opens **the window**: every action as a form, live output, no port and no URL. Falls back to the shell menu with the reason when this machine cannot draw a window (no Electron, not built, no display). See [the window and the menu](docs/gui.md). |
| `--menu` | The same actions as a numbered shell menu, one question per field, run attached to your terminal. For SSH and headless boxes; needs an interactive shell. |

**Buying (`--snipe` / `--buy`).** `--token-id` is repeatable or comma-separated
for batch mode; a trailing numeric positional after `--snipe` is also a token
id, and `--buy N` is shorthand for `--snipe --token-id N`. `--count <n>` picks
the first n listed ids in a headless batch run, and `--slug <slug>` overrides
collection resolution. See [Listings](docs/marketplace.md#listings---listings---snipe---buy).

A target may also be given positionally (`npm start -- <target>`) when it is not
passed to `--fcfs`. Full reasoning and edge cases for each mode are in
[`docs/`](docs/).

```bash
# Schedule a public FCFS phase, cap spend, two wallets, bump a stalled send
npm start -- --fcfs de-bots --at "in 5m" --max-price 0.01 --wallets 1,2 --rbf

# Owner-controlled phase: wait for phase() == 2, then fire 1 NFT per wallet
npm start -- --fcfs vibe-coders-genesis --watch-phase 2 --wallets 1,2 --quantity 1

# Custom-site selector 2 with an explicit proof, two ranks, no prompts
npm start -- --mints 0xabc… --site https://example.com/mint/ \
  --select 2,4 --proof 0xab…,0xcd… --quantity 1 --yes

# Per-rank quantities: rank 1 mints 1, rank 3 mints 4
npm start -- --mints 0xabc… --select 1,3 --quantity 1:1,3:4 --yes

# Interactive wizard in fungible-token mode (or omit --mode to be asked at step 2b)
npm start -- --mode token --chain bnb

# Hot: two chains, numbered targets 1 and 3, two senders, RBF
npm start -- --hot --window 15m --chain bnb,ethereum --target 1,3 \
  --wallets 1,2 --rbf --yes

# Reveal -> rarity -> position trigger, then buy that exact token
npm start -- --reveal-scan 0xabc… --chain base --rarity --limit 100 --pick 3
npm start -- --snipe 0xabc… --token-id 3255 --chain base --wallets 1 --yes

# Ask before scheduling: is this site even mintable headlessly?
npm start -- --auth-scan https://example.com/#/mint

# The same commands, in a window (Electron) …
npm start -- --gui
# … or the same window in your browser, with no Electron at all
npm run gui:web
# … or as a shell menu over SSH
npm start -- --menu

# Ask the chain about a tx from this or an earlier run
npm start -- --confirm 0xabc… --chain ethereum --budget 60000
npm start -- --confirm --last
npm start -- --logger .minter-logs/invocations.log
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
| X Layer | 196 | OKB | oklink.com/xlayer |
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
- **No chain given** — nothing has a default chain. A wallet file is not tied to
  a network (the same keys mint on every one), so the chain has to be stated:
  `--chain <key>`, the target itself (`0xabc… on base`, an OpenSea link), or
  `CHAIN` in `.env`. With none of the three the command refuses and lists the
  chains rather than quietly reading Ethereum.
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
- **A hot contract with no allowance left** — each ranked row shows remaining/cap
  for the loaded wallet, and the chosen target is re-checked for the actual
  sender before any plan is built; an exhausted allowance is skipped with the
  exact figures and the next rank still runs.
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
- [Mint selectors, site scan and custom-site login](docs/selectors.md) — `--mints`, selector classes and status, quantity and limit checks, `--at` / `--watch-phase`, proof and signature, SIWE login and the headless-browser fallback, and `--classify` ERC-20/BEP-20 vs NFT ERC contract tags.
- [Hot contracts](docs/hot.md) — `--hot` ranking, multi-chain and multi-target selection, wallet round-robin and the fast SeaDrop-public executor.
- [Fungible tokens](docs/tokens.md) — `--tokens-hot` / `--tokens-ape` enriched ERC-20 + pool discovery → wallet & target choice → OHLCV/market dossier → dry-run → buy, `--token-buy` with min-out/calldata/simulation gates + profit gate + `--auto-sell`, `--lp-inspect` pool screening/CA discovery, `--lp-create` / `--lp-supply` with V2/V3/V4 pool-type tags, and `--volume-sweep` with OpenSea + on-chain fallback.
- [Liquidity provision, explained](docs/lp-explained.txt) — plain-text primer on AMMs, impermanent loss, break-even turnover, concentrated liquidity and the risk tiers.
- [Marketplace and reveal tools](docs/marketplace.md) — `--drop-uri`, `--reveal-scan`, `--rarity`, `--listings` / `--snipe` / `--buy`, and late-mint confirmation.
- [Sell-after-mint](docs/sell-after-mint.md) — how the sell plan is made before the mint and why offers are re-read after it.
- [The window and the shell menu](docs/gui.md) — `npm start -- --gui` (or `npm run app`) opens the minter as a desktop application, screenshots included; `--menu` is the same actions as a numbered menu over SSH, and is where `--gui` lands when there is no window to open. `npm run gui:web` serves the same interface to a browser with no Electron installed — [audit and trade-offs](docs/gui-without-electron.md). Both drive the CLI rather than reimplementing it, and both say how the wallet passphrase is handled.
- [Wallet files and encryption](docs/wallets.md) — formats, passphrases and what encryption does and does not protect.
- [Verification scripts](docs/verification.md) — the `test` branch, CI and the latency/fire harnesses.
- [Known issues and troubleshooting](docs/troubleshooting.md) — non-blocking quirks and common error messages.

---

## License

MIT| `--selectors <contract>` | **Discovery first.** Reports every selector constant in the code — including the ones outside the compiler's ascending run that the old table hid — with each row marked `in run` / not, and **calls nothing**. Nothing is probed until you name rows: `--probe all`, `--probe run`, `--probe 2,5,9` (table indices) or `--probe 0x08dc9f42,…`. On a clone or proxy it reads the implementation's code and says which address the probes go to (`--probe-via address|implementation`). `--activity [N]` adds *what the chain actually called* in the last **N blocks** (`auto` = 150 blocks when `--probe` is present, `off` disables; `--activity-from <block>` anchors the window on a past block, for a mint that has already closed), tallied by distinct senders while the probes run — a stated window, never a verdict (see [Call activity](docs/selectors.md#call-activity-while-probing---activity)). |
