# GUI audit — v1.9.1 (e1fb5dc)

Three sweeps and live runs, not an impression:

1. **static wiring** — every DOM id the scripts look up, every `#f-` control, every
   field flag against the CLI module that parses it (`deploy-age-probe/gui-audit-*.mjs`).
2. **argv sweep** — for all 25 actions, the argv the form produces from its defaults,
   run against the real CLI (`gui-audit-defaults.mjs`).
3. **live window** — Playwright against the real driver: paint, preview, press, exit
   (`audit-shots.cjs`, `audit-snipe.cjs`, `audit-siteplan.cjs`).

Shots: `ui-check/audit-siteplan-yes.png`, `audit-wallet.png`, `audit-window24h.png`,
`audit-snipe-prompt.png`.

## What is sound

- **78 of 78** ids the scripts look up exist in the markup; no dangling selector, no
  control nothing reads, no `#f-` id without a field behind it.
- No GUI flag is one the CLI does not parse (the `--buy`/`--snipe` aliasing, `--targets`,
  `--token`, `--read-only` all resolve).
- `target` is marked required on the 12 actions whose CLI hard-requires it, so those
  forms refuse before they start rather than dying in the console.
- Exit mapping works: 2 → "refused", 3 → the wallet prompt, 130 → stopped.
- Wallet subcommands (`status|encrypt|decrypt`) reach the CLI as bare words, which it
  accepts.

## G1 — CRITICAL: an action painted read-only can broadcast

`site-plan` is declared `canSend: false` (`src/gui/actions.ts`), so the window:

- paints the strip **MODE = read-only**, hides the hazard strip,
- writes **"read-only, nothing is signed"** under the press,
- gives it the plain click, not the hold.

And the argv it builds is:

```
minter --site-plan plan.json --chain ink --yes
```

`--yes` is not decoration. `src/site-plan.ts:426-442`:

```js
const ok = yes || (process.stdin.isTTY && (await askYesNo("Broadcast this site-plan transaction?", false)));
if (!ok) { /* cancelled, nothing sent */ }
...
out = await executeUniversalMint(plan, [wallet.key], urls, chain, gas, 1);
```

So with a usable wallet key, one click on an action the window calls read-only signs and
broadcasts a transaction. The `--yes` switch is real, it is exposed (under "More options"),
and its own help says "skip the confirmation prompt". Measured in the window:

```
mode: "read-only"    hazard strip visible: false    note: "read-only, nothing is signed"
argv the window would send: "minter --site-plan plan.json --chain ink --yes"
```

**Fix:** `site-plan` → `canSend: true` (it already has `needsWalletPass: true`, so the hold,
the hazard strip and the passphrase gate all follow). Alternatively remove `--yes` from its
fields, but then the action cannot be completed from the window at all — painting it as a
spending action is the honest answer, because it is one.

## G2 — HIGH: the window offers values the CLI rejects

One `--window` options list (`5m,15m,1h,4h,24h`) is shared by four actions, and there are
three different allowlists behind it:

| action | CLI accepts | window offers | broken |
|---|---|---|---|
| `hot` | 5m 15m 30m 1h 4h 6h 12h | 5m 15m 1h 4h **24h** | 24h rejected; 30m/6h/12h missing |
| `tokens-hot` | same | same | same |
| `volume-sweep` | same | same | same |
| `lp-inspect` | 15m 1h 4h 24h | **5m** 15m 1h 4h 24h | 5m rejected |

Live, in the window, on Ink:

```
$ minter --hot --window 24h --chain ink
❌ hot failed: Unknown --window "24h". Use 5m, 15m, 30m, 1h, 4h, 6h, 12h.        exit 1, 1.0s
```

A form control that can only produce an argv the CLI refuses — the standing invariant, in
its plainest form.

**Fix:** each parser exports its own allowlist (`WINDOW_SECONDS` / `VOL_WINDOWS`), so derive
the options per action from it, and add a guard test: every select option must be accepted
by the parser behind it. That test would have caught this and the `--new` switch defect
(Task 91) in the same sweep.

## G3 — MEDIUM: the MODE strip claims spending for a file operation

`wallet` is `canSend: true`. The window says:

```
mode: "can spend"
note: "can spend, wallet locked — the run does its reading first, then asks for the key"
```

`wallet status|encrypt|decrypt` reads and rewrites `wallets.json`; `wallet-cli.ts` and
`wallet-verbs.ts` contain no send primitive. Nothing can be spent, and the strip says it can.
**Fix:** `canSend: false`; keep `needsWalletPass: true` (encrypt/decrypt do ask for a
passphrase) so the passphrase still reaches the child.

## G4 — MEDIUM: `--drop-uri` still says "not set"

From the argv sweep, `--drop-uri` with its defaults ends at:

```
UNKNOWN — could not read DropURIUpdated logs: ETHERSCAN_API_KEY is not set
```

That is the sentence v1.8.3 replaced everywhere else with the diagnosis that names the
`.env`, lists what it assigns and says where the key must live. This path did not move.
**Fix:** route `dropuri-cli.ts` through `keySource`/`missingKeyLines` like `hot-cli.ts` and
`doctor.ts`.

## G5 — LOW: snipe's collection is optional, and its ending reads like a crash

`target` is `required: false` for `snipe`, but the CLI prompts for the contract when it is
missing. Live, with the chain set and the collection empty:

```
› Contract address or IPFS link to score:
Input closed — aborting. Nothing was sent.      exit 130
```

Safe — the driver closes stdin, so nothing hangs (checked explicitly; a `sleep | node` pipe
does hang, the window does not) — but the window reports 130 and a prompt line rather than
"fill the collection". **Fix:** mark `target` required for `snipe`.

## G6 — LOW: the Wizard action starts the interactive menu in a window

`COMMAND_FLAG` has no `wizard` entry, so its argv is just `--chain ink`: the CLI's
interactive menu. Its own summary says to use it in a terminal, and it exits
`No wallet keys available` here — but with a key it would ask its questions on a closed
stdin. **Fix:** render it as parked (disabled with the reason) or drop it.

## G7 — informational: CLI flags with no control

`confirm --file`, `selector-inspect --etherscan-key`, `doctor --name-only`, `update
--check/--name-only` variants. None of these blocks a job from the window; listed so the
next audit does not re-derive them.

## Fix order

1. **G1** — the only finding where money moves behind a label that says it cannot.
2. **G2** — the only finding where a control cannot do its job at all; the guard test
   generalises it.
3. **G3, G4** — two sentences that are untrue, one about spending and one about a key.
4. **G5, G6** — rough edges; each is a one-line declaration.
