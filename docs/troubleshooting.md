# Known issues and troubleshooting

[← Back to the README](../README.md)

---

## Known issues

None of these block a mint.

1. **`--fcfs` lists public phases as targetable.** `fetchSignedPayload` only
   returns data for signed stages, so picking a public phase in that branch ends
   at "Could not fetch signed mint data for this phase". The public phase is
   meant to be run through the wizard, not `--fcfs`.
2. **Intermittent empty discovery.** `--fcfs <slug>` has occasionally returned
   "No active phases found" and fallen back to on-chain, finding only the public
   stage, while a direct probe found more. Not reproducible since; the leading
   suspect is transient GraphQL throttling.
3. **Sell-after-mint broadcast is unverified.** See [Sell-after-mint](sell-after-mint.md#sell-after-mint).
4. **Soneium ABI lookups depend on Sourcify alone** — Etherscan V2 rejects chain
   ID 1868.
5. **The suite is offline by design.** `npm test` runs the whole suite on `main`
   (46 files), and CI builds before it runs, because some tests read `dist/`. Nothing
   in it reaches a chain or an API: those paths take injected providers, and the ones
   that cannot run here (Electron) are guarded and skip. See
   [Verification scripts](verification.md#verification-scripts).

---

## Troubleshooting

**`Passphrase for wallets.json: Input closed — aborting. Nothing was sent.`**
Seen on versions before 1.7.1, when a child process with no terminal (the window,
docker, CI, any `stdio: ignore` parent) reached the wallet prompt. The wallet is now
loaded only when the run needs it, and a locked file stops with `exit 3` and a named
fix instead of asking a question nothing can answer. Unlock in the window's wallet
readout, or set `WALLETS_PASSPHRASE`. See [wallets](wallets.md#the-wallet-is-reached-for-when-the-run-needs-it-not-before).

**`--selectors` says everything is "not-probed"**
By design. Discovery reads the bytecode and reports the whole surface — every
`PUSH4` constant, with the compiler's ascending run marked — and calls nothing.
Probing is a separate, explicit act: `--probe all`, `--probe run`, `--probe 2,5,9`
(table indices) or `--probe 0x08dc9f42,…`; only the rows you name are called, one
zero-argument `eth_call` each. Bare `--probe` asks on a terminal and refuses to
guess on a pipe. On a clone or proxy the report names the implementation the code
came from and the address the calls go to, and `--probe-via implementation` sends
the calls to the template instead of the clone.

**`--mints` finds no mint selector on a drop that clearly mints**
Two causes, and the report now names both. First, a compiler is not obliged to
lay its dispatcher out as one ascending run of `PUSH4`s, so the sorted-run
heuristic can miss a real function: the report lists any catalog selector that is
*in the bytecode* but outside that run, with the `--mint-fn` line to target it.
Second, the mint may not be a quantity mint at all — a voucher mint
(`mint(uint256,uint256,bytes)`) takes the server's signature, so it is reported as
needing an off-chain signature and the run points at `--challenge <site>`.

**A clone / proxy reports "0 dispatcheable selectors"**
The address may be a clone: an EIP-1167 stub is 45 bytes that hard-code their
implementation, so the address you mint on has no dispatch table of its own.
`--selectors` and `--classify` follow the stub to the implementation (as they
already did for EIP-1967 slots and beacons) and say which one they read. Diamond
facets (EIP-2535) are still not followed — the report says so rather than
pretending the surface is complete.

**A challenge-gated drop says "sold out" or "wrong code"**
`--challenge` reads the code out of the grid and answers it; the site signs a
one-time voucher only if the answer is right and there is supply left.
`sold out` means the collection is exhausted — checked against `totalSupply()`,
not just the site's `open` flag, which has been stale on a live drop (NULL on Ink
answered `open: true, supply 10000/10000` with `totalSupply() == 10000`).
`wrong code` means the grid was misread; the tool refuses to submit a grid it
cannot read unambiguously rather than burning the challenge on a guess. `expired`
means the answer missed the window — request a fresh challenge by re-running.
A voucher is wallet-bound, one-time and expires in minutes: solving now and
minting later is not a thing, so the tool does both in one run.

**A challenge run used one wallet when I selected ten**
Fixed — but worth knowing why it mattered. Every selected wallet now runs as its
own pipeline: `solve → simulate that wallet's voucher → send → confirm`, with
`--parallel N` wallets in flight and `--for <duration>` as a budget. The measured
reason: on NULL (Ink) **5,068 mints came from 5,064 wallets** — one mint per
wallet, enforced on-chain — while winners paid a median tip of **0.000 gwei**. So
a challenge drop is scored in wallets equipped with valid vouchers, not in gas or
latency. The old path solved one voucher at a time for `wallets[0]` and ignored
the rest of the selection entirely.

Two consequences that cost tokens when they are wrong:

- **A voucher that would revert is thrown away, not sent.** It is simulated with
  the address that requested it (vouchers are wallet-bound, so simulating with
  another `from` proves nothing), and a definitive revert means a fresh challenge
  instead of a burned mint. The five wallets that lost on NULL all sent a real
  voucher that reverted in the closing block.
- **A simulation that cannot answer is not a revert.** A dead endpoint is "we
  could not tell"; the run says so and sends anyway, because the voucher expires
  in minutes and the window is worth more than the gas.

**A custom site "found" the wrong contract, or found none at all**
Addresses are independent per chain, and a deterministic deployment can sit at
the same address on many chains — so "has code on this chain" is not "is this
drop's contract". `https://mathglyphs.xyz/` ranks `0x28a2…` first (Mathglyphs, on
**Ink**); `0x265bb2…` is a `ToolRegistry` that exists at that address on Base and
Ethereum. Aimed at Base, the old resolver took the registry and called it a
verified contract. `--scan` now prints `code on <chain>` next to the top three,
and the resolver follows the top-ranked address to the one chain it lives on,
says so, and asks before a run is aimed there. When the top address lives on
several chains it refuses instead of choosing. If a lower-ranked candidate is
used because a higher-ranked one is not a contract anywhere, the report names
what was skipped — and a same-address stranger that is not an NFT is refused
rather than trusted.

**`minter: command not found` after a build**
The shim is installed next to the `node` that ran the build, in npm's global bin,
or in `~/.local/bin` (`%LOCALAPPDATA%\Programs\minter\bin` on Windows) — and in
that last case the directory is added to `PATH` in your shell's rc file, which
only a *new* shell picks up. Open one, or `exec $SHELL`. To see where it went and
why: `node scripts/install-bin.cjs --verbose`. To put it somewhere else:
`MINTER_BIN_DIR=/path/bin npm run build`. To turn it off entirely:
`MINTER_NO_PATH=1`. A moved checkout leaves a shim pointing at the old path; the
next `npm run build` rewrites it.

**`minter` runs an older build than the checkout you just built**
The shim points at `dist/index.js` of the checkout that installed it, so two
checkouts means one of them wins `PATH`. `minter --version` prints the build hash
and the absolute path it is running from — that is the answer to which one you got.

**`No usable RPC endpoint for <chain>`**
Every candidate was on the wrong chain or unreachable. Paste a working URL at the
prompt, or set `RPC_URL_<CHAIN>` in `.env`.

**`No phases found`**
OpenSea isn't hosting a drop for that contract. The wizard then tries the
universal adapter; if that also fails, the contract simply has no discoverable
mint function.

**`Account can not perform trading operations`**
The sell path needs the fulfiller to own a token covered by the offer. It's a
OpenSea-side restriction, not a bug.

**The process hangs after printing its final line**
Fixed — a provider cleanup hook now runs on every exit path. If you still see it,
upgrade; you're on an older build.

**`--at "HH:MM"` fires at the wrong time**
`HH:MM` is interpreted in the machine's local timezone, matching the times the
wizard prints. `6h` / `in 6h` are relative to now; `26:12:18:18:30` (or
`2026:12:18:18:30:05`) is a compact full date in local time. Use ISO 8601 or unix
seconds for anything unambiguous. All human-facing time reports use that same
local wall clock and print the zone label; ISO strings stay in machine-readable
payloads and caches. Invalid compact dates (e.g. month 13) are refused.

**"needs a merkle proof — none available"**
This is now a diagnostic report, not a single line: it lists the target type,
site classification, SIWE/browser result with observed API responses, and
whether `--proof` was supplied, then explains what the tool cannot distinguish
(proof not yet published, wallet not on the allowlist, or an auth flow it could
not reproduce). Supply a proof obtained from the site with `--proof`, try another
wallet, or accept the fire-time re-probe when scheduling.

**`--site-browser` says no Chrome/Chromium found**
`playwright-core` never downloads a browser. Install Chrome/Chromium, or set
`CHROME_PATH=/path/to/chrome`. The tool prints this instead of failing silently.
WalletConnect-only sites are detected but not driven — they need a relay
handshake, so supply the proof manually.

**`git pull` wants to commit `package.json`, or refuses to pull over it**
Provisioning the window used to run `npm install --save-dev electron`. npm 7+ writes
the version it resolved into `package.json` — replacing the `>=41.0.0` range with a
concrete `^42.…` — and rewrites `package-lock.json` as well. Because the lockfile pins
the version, "newest" is never the one already there, so every run of that step left a
tracked file modified; the next pull then had to reconcile it, and either declined
over local changes or folded it into a merge commit.

The setup step now runs `npm install --no-save electron@<the version in
package-lock.json>`, which touches neither manifest (`test/setup-script.test.ts` keeps
it that way).

`minter --update` repairs the window's engine as part of the rebuild: when the
`electron` package is installed but its program is not, it runs
`npm rebuild electron` (and names `npm approve-scripts` if that is what holds it),
so a pull does not leave you with a window that cannot open.

If your checkout is already in that state, the change is only the pin — check with
`git diff package.json`, then:

```bash
git checkout -- package.json package-lock.json   # accept the repository's versions
git pull --ff-only
```

If you made real edits and want to keep them while pulling, `git pull --rebase
--autostash` puts them back on top instead of merging.

**No proof from a custom site even though the wallet is allowlisted**
The site may only publish proofs once the allowlist phase is live. Schedule with
`--at` / `--watch-phase` and accept the fire-time re-probe, or fetch the proof
from the site in a browser and pass it with `--proof`.

---

## `npm install <anything>` fails with `ERESOLVE`

The versions in the message are almost never the ones in this repository. Check first:

```bash
git status --short          # is package.json modified?
git diff --stat -- package.json package-lock.json
```

`npm audit fix` (and `npm audit fix --force`) rewrites `package.json`: majors on dev
dependencies that nobody chose, plus the whole file re-serialised. That is a **different
dependency graph** to resolve, so an install that worked yesterday can fail today — and
the error blames whichever package was being installed at the time, which is the
misleading part.

```bash
git checkout -- package.json package-lock.json   # take the repository's versions
npm ci                                           # install exactly the lockfile (what CI does)
```

`minter --doctor` now reports this as the first line of its report, so it is visible
before an install rather than after one.

## Installing something that is not a dependency

`node-gtk` (the GTK window) is deliberately not in `package.json`. Install it without
saving, so it can never change the dependency graph that this project tests against:

```bash
npm install --no-save node-gtk
npm run gui:gtk
```

## `Electron is not installed` — and reinstalling does not help

If `node_modules/electron` has a `package.json` but no `path.txt` and no `dist/`, the
package is installed and **its postinstall never ran**. Reinstalling repeats exactly that
— same package, same policy, same skipped script — which is why it changes nothing.

There are three mechanisms, and they are indistinguishable from the outside:

```bash
npm config get ignore-scripts          # true → no dependency script ever runs
npm --version                          # >= 11.16 → dependency scripts blocked until allowed
npm install-scripts ls                 # what is waiting for approval (read-only)
npm rebuild electron --foreground-scripts   # run it with output: shows a *failed* download
```

Fix, by cause:

```bash
# 1. never runs scripts
npm config set ignore-scripts false --location=user

# 2. npm >= 11.16 holds dependency scripts until they are listed in allowScripts.
#    --no-allow-scripts-pin matters: a pinned approval (electron@41.7.1) blocks again
#    the moment the dependency is bumped, which is how this comes back.
npm approve-scripts --no-allow-scripts-pin electron esbuild
#    …or keep package.json untouched and set the policy for this user:
npm config set allow-scripts=electron,esbuild --location=user

# 3. the download itself failed (proxy, no network): the --foreground-scripts run says so

# then, whichever it was, fetch the program:
npm rebuild electron --foreground-scripts
ls node_modules/electron/dist/electron     # this file is the proof
```

`npm approve-scripts` writes `allowScripts` into `package.json`. `minter --doctor` reads
that as an approval (`info`), not as manifest drift, so the remedy never contradicts the
diagnosis.

### It now repairs cause 2 by itself

You should not have to run any of the above for cause 2. When the GUI provisions itself and
finds the package installed but the program missing, it asks npm three questions
(`npm --version`, `npm config get ignore-scripts`, `npm install-scripts ls --json`) and, if
Electron is genuinely listed as pending, plans `electron-approve` **before** `electron-rebuild`:

```
  electron-approve   npm approve-scripts --no-allow-scripts-pin electron
  electron-rebuild   npm rebuild electron
```

The approval is never guessed. If npm cannot say what is pending, or says nothing is, no
approval is planned — an approval you did not need is a change to `package.json` nobody
asked for. On npm before 11.16 the probe reports `unknown`, the plan is unchanged, and the
commands above still apply. `--no-allow-scripts-pin` is not optional: a pinned approval
re-blocks the moment the dependency is bumped.
