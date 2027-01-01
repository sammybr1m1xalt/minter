# The TUI flow — the wizard, and every tag

*Study of the tree at `0081b10`, 2026-12-31. Three live probes, all reproduced below:
`--menu` with a pipe, the wizard with a pipe, and the wizard with a key file. Nothing
here is inferred from naming.*

---

## 1. "TUI" is three drivers over one prompt layer

`src/prompt.ts` (264 lines) is the only prompt vocabulary in the product. What differs
is **who is on the other end**, and that is decided in two places:

| driver | detected by | questions | a report with pickable rows | typical exit |
|---|---|---|---|---|
| **Interactive TTY** | `process.stdin.isTTY` | asked normally; numbered menus; secrets masked by `askHidden` | the menu appears (`askChoices` / `askText`), and the run continues in-process | 0 |
| **Piped / headless** | stdin not a TTY | *still accepted* — lines are queued, not dropped, and each answer is echoed so a script leaves a transcript | `noTargetLine(count, driven=false)` → **❌ No TTY: pass `--target` … Nothing was sent.** | 2 |
| **Window-driven** | `MINTER_GUI_DRIVEN=1` (`src/gui-driven.ts`) | a prompt with no terminal is a ceiling, so gates refuse by name | `noTargetLine(count, driven=true)` → **"reported N — pick them in the window"**, a cue, not a failure | 0 |

The prompt primitives and their retry rules:

| primitive | shape | on a bad answer |
|---|---|---|
| `ask` | one line, fallback on blank | — |
| `askHidden` | one line, never echoed (`_writeToOutput` muted only where it would leak) | — |
| `askChoice` | `1) …` list, `defaultIndex` or `-1` = **nothing preselected** | `✗ Enter a number between 1 and N`, forever |
| `askChoices` | ordered multi-select: `3,1,2`, `1-3`, blank/`0`/`done` = none | `✗ "<x>" is not a valid choice` |
| `askNumber` | numeric with min/max | `✗ Enter a number ≥ … and ≤ …` |
| `askYesNo` | `y/N` or `Y/n` | `✗ Answer y or n.` |

Exit codes, which the reports and the window both key off:

| code | meaning | where |
|---|---|---|
| 0 | finished cleanly | everywhere |
| **1** | a refusal or a throw (`❌ …`) | e.g. no keys available |
| **2** | no terminal *and* nothing that could carry the decision | `--menu` without a TTY; `❌ No TTY: pass --target` |
| **3** | wallet file is encrypted and no passphrase is in hand | `WALLET_LOCKED_EXIT`, `src/wallet-gate.ts`; the window offers the passphrase on this code |
| **130** | stdin closed mid-question (Ctrl+D, EOF on a pipe) → `Input closed — aborting. Nothing was sent.` | `finish(130)` in `prompt.ts` |

---

## 2. Entry points: 29 tags, 26 menu actions, one wizard

`src/index.ts` dispatches in this order — the order matters, because `--wallet`-family
verbs and `--confirm` are handled *before* `--help`, and the wizard is the **fallthrough**:

```
debug update menu gui confirm version help logger auth-scan scan selectors
all-selectors site-plan hot tokens-hot token-buy lp-inspect classify tokens-ape
volume-sweep lp-supply lp-create mints drop-uri snipe buy reveal-scan doctor
                             ↳ no tag matched ⇒ interactive wizard (the default)
```

`--gui` opens the window; if the window cannot open a display it prints
`falling back to the shell menu (--menu)` and enters `runGuiTui()`. So `--menu` is not
a side feature — it is the window's own fallback.

The shell menu (`src/gui/tui.ts`, 383 lines) is built from `src/gui/actions.ts`, the
same registry the window renders from: **26 actions in 7 groups**, first-appearance
order —

| group | n | actions |
|---|---|---|
| Mint | 5 | mints, hot, snipe, scatter, fcfs |
| Discover | 1 | scan |
| Health | 3 | doctor, auth-scan, update |
| Inspect | 6 | classify, selectors, site-plan, reveal-scan, drop-uri, eligibility |
| Trade | 4 | tokens-hot, token-buy, volume-sweep, confirm |
| Liquidity | 3 | lp-inspect, lp-create, lp-supply |
| Wallet | 3 | wallet, logger, wizard |

**Coverage gaps, found by diffing the dispatch list against the registry:**

- **`--tokens-ape` has no action.** It is the one feature that calls `noTargetLine` (so
  the *window* can pick its rows) and has no menu entry at all — reachable only by
  typing the flag.
- **`--buy` has no action of its own.** It exists as a field inside `snipe`
  (`Buy these ids — this is the --buy 42 form`), which is right for the flow but means
  the tag itself is not a menu entry.
- `--debug`, `--version`, `--help`, `--menu`, `--gui` are meta and deliberately absent.

---

## 3. The `--menu` flow

```
not a TTY?  ── yes ─▶ ❌ "the shell menu needs an interactive terminal: every screen
                              here is a question." → exit 2      [probe 1, verbatim]

render menu (grouped, numbered, ⚡ marks an action that can send)
   └─ input:  number │ text (filters by id/label/summary) │ q │ blank (re-print)
        └─ 10 unreadable answers in a row ⇒ "stopping rather than spinning" → exit 2

form (collectValues)
   ├─ type "secret"  ⇒ NOT asked here: "you will be asked for this by the run itself"
   │                    (the child inherits the terminal and does its own masked prompt)
   ├─ type "bool"    ⇒ askYesNo
   ├─ type "select"  ⇒ numbered choice
   └─ text           ⇒ coerceAnswer; malformed ⇒ 5 attempts then abandon,
                       required + empty ⇒ 3 attempts then abandon

buildArgv(action, values) ⇒ argv + warnings
   └─ prints the command, every warning, and ⚡ when the action can send
        └─ "run it?" (default NO)
             └─ spawn(node, [argv], { stdio: "inherit" })   ← the child sees the real TTY
                  ├─ closePrompts() before, reopenPrompts() after
                  └─ exit 0 ⇒ "✓ finished cleanly"; else "exit N. Anything refused
                              above was refused by the CLI, not by the menu."
                       └─ "press enter to return to the menu"
```

Two properties worth naming, because they are the reason this design holds: the menu
**never re-implements a decision** (`buildArgv` is the same function the tests pin), and
the child **inherits the terminal**, so the CLI's own prompts — including the masked
passphrase — work untouched, and streaming is free.

---

## 4. The wizard — the spine, from a live run

Probe 3, verbatim (`printf '1\n1\n' | WALLETS_FILE=… node dist/index.js`), with `.env`
backed up and restored because step 3 **writes**:

```
╔══════════════════════════════════════════════════════════╗
║  NFT MINT SNIPER — Universal (public + signed + allowlist)  ║
╚══════════════════════════════════════════════════════════╝
  Probes wallet eligibility across all phases before minting.

Private keys
  1 wallet(s) from wallets file.
  ✓ 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A

Which chain?
    1) Ethereum — chain id 1        6) Longyu — chain id 668800
    2) Base — chain id 8453         7) BNB Chain — 56
    3) Robinhood Chain — 4663       8) Soneium — 1868
    4) Arc — 5042                   9) X Layer — 196
    5) Ink — 57073
  › choose 1-9 [2]: 1
  ✓ Ethereum
  CHAIN=ethereum saved to .env

What are you operating on?
    1) NFT mint — drops, allowlists, SeaDrop / custom mint sites
    2) Fungible token (ERC-20 / BEP-20) — swap, LP inspect/create, sweep, classify
  › choose 1-2 [1]: 1
  ✓ NFT mint

Quantity
  › NFTs per wallet [1]:
  Input closed — aborting. Nothing was sent.          ← exit 130
```

The spine in order — **keys first, chain second**:

| # | step | source | default | notes |
|---|---|---|---|---|
| 0 | banner + "probes wallet eligibility…" | `runWizard` | — | |
| 1 | **keys** | `promptKeys` (`wizard.ts:2413`) | wallets file / env | paste is `askHidden`, one per line, blank ends it; "Nothing is saved to disk" |
| 2 | encrypted file? | `promptWalletPassphrase` (`:2515`) | — | `askHidden`; on a window this is where exit **3** comes from |
| 3 | **chain** | `askChoice` (`:233`) | `CHAIN` from `.env` as the *preselected row*, else `-1` (nothing) | the answer is **written back**: `CHAIN=<key> saved to .env` |
| 4 | **domain** | `askChoice` (`:261`) | NFT mint (index 0) | `token` diverts to `token-wizard.ts` |
| 5 | NFT: quantity | `promptQuantity` (`:2763`) | 1, 1–100 | |
| 6 | NFT: target | `promptTarget` (`:2792`, `:2892`) | — | link or `askChoice` of candidates |
| 7 | phases / proof / site | `:650`, `:687`, `:740` | — | SIWE probe, sign-in, re-probe |
| 8 | gas ceiling | `wizard-helpers.ts:76` | computed | `askNumber` with base fee as min |
| 9 | RBF | `:790`, `:910`, `:1183` | false | **the same question appears in three branches** |
| 10 | confirm | `:919`, `:2731` (`Fire?`, `Mint N NFT(s)?`) | false / true | `wizard-helpers.ts:232` renders `Fire?` |
| 11 | after a cap is hit | `reconcileQuantityWithCap` (`:2245`, `:2258`) | Y/n, y/N | "Mint N instead?" |

The token branch (`token-wizard.ts`, 23 prompts) has the same shape: `runTokenWizard`
asks **Token operation** (`:283`) → dispatches to `buyTokenFlow` / `lpFlow` /
`dispatchOperation` (sweep) / classify / inspect → `offerFollowUp` asks
**What would you like to do next?** (`:182`) → `runTokenWizard` re-asks
**Another token operation?** (`:296`). It is a loop, not a one-shot.

---

## 5. The report menus: TUI prompt ↔ flag ↔ window field

The post-report question is where the TUI and the window diverge most, so here is the
same decision in its three spellings:

| feature | TUI prompt (verbatim) | headless flag | window |
|---|---|---|---|
| hot / tokens-hot | `› ranks (e.g. 1,3,5 / 1-3 / all), blank = none:` | `--target 1,3` | `pickPlan` rows → `--target` |
| mints / selectors | `› target which selectors? (1,3 / 1-3 / all), blank = none:` | `--select 1,3` | rows → `--select` |
| mints quantity | `How many NFTs per selected selector? (blank = 1, or 1:2,3:4):` | `--quantity` | quantity field |
| snipe | `Token id to snipe (1, 2, 3…), blank t…` | `--token-id` | rows → `--token-id` |
| reveal-scan | token ids, then `[snipe]` | `--ids` | rows → `--ids` |
| any send | `Broadcast this transaction? (y/N)` | `--yes` | `--yes` after the confirmation panel |

`noTargetLine` is called from `hot-cli.ts`, `mint-inspect.ts`, `snipe-cli.ts` and
`token-ape.ts` — the four features that report pickable rows.

---

## 6. Findings

**F1 — the wizard's key gate precedes every question, and dead-ends a pipe.**
Probe 2 (`printf '1\n1\n' | node dist/index.js`, no key file) printed the banner, the
"Paste one key per line — typing is hidden" screen, then
`❌ No wallet keys available. Set PRIVATE_KEY (or PRIVATE_KEYS) or WALLETS_FILE, or run
interactively so keys can be pasted.` and **exit 1**. The chain menu is never reached.
So the wizard is not "a piped flow with missing answers" — with no key it is a *refusal*,
and the same is true under a window that has not yet supplied keys.

**F2 — two contracts for the same prompt layer.** `--menu` refuses a pipe outright
(exit 2, probe 1), while the wizard accepts piped lines, queues them and echoes answers
into the transcript (probe 3). Both are defensible; together they mean "can I drive this
from a script?" has two different answers depending on which door you came through.

**F3 — answering the chain question writes `.env`.** `CHAIN=ethereum saved to .env`.
Intended (the comment explains it replaces hand-editing), but it makes any probe of the
wizard a mutation: this study backed `.env` up and restored it. Worth knowing before
anyone automates the wizard.

**F4 — `--tokens-ape` is unreachable from the menu** yet is window-aware (it calls
`noTargetLine`). It is the one action with a cue and no entry.

**F5 — `wallet encrypt` / `wallet decrypt` need a TTY.** In a terminal they ask
`New passphrase:` / `Repeat passphrase:` (`wallet-cli.ts:107–112`); piped or from a
window they refuse with *"needs a terminal to type the passphrase on — the file is
unchanged"*. That is a dead end in a GUI binary, and the reason the vault work
(`promptsAvailable()` → read the passphrase from stdin) is a prerequisite, not a nicety.

**F6 — the parent menu and the child's prompts share one terminal.** The menu closes
its readline before spawning and reopens after (`closePrompts` / `reopenPrompts`), which
is what keeps the child's masked passphrase prompt from fighting the parent's queue. The
seam to watch is the `press enter to return to the menu` prompt: a line queued for the
child but never consumed is still waiting when the parent asks. Worth a test rather than
an assumption — marked unverified here.

**F7 — RBF is asked in three places** (`wizard.ts:790`, `:910`, `:1183`). If those
branches ever stop being mutually exclusive, an operator sees the same question twice.
Duplication risk, not a current defect.

---

## 7. What this means for the window

The window is the *third* driver, and it already has the two things this study shows
matter: `MINTER_GUI_DRIVEN=1` turns "no terminal" from a refusal into a cue
(`gui-driven.ts`), and every question the TUI asks is either a registry field
(`actions.ts`) or a `wallet`-gate hand-over (exit 3). The gaps to close, in order:

1. **`--tokens-ape`** needs an action — it is a cue without a door.
2. **Wallet passphrase over stdin** so `encrypt` / `decrypt` / `rekey` stop needing a
   terminal (F5) — the vault plan, §7 of the port plan.
3. **One answer to "can this be driven"** (F2): either `--menu` accepts a pipe with
   echoed answers like the wizard, or the wizard refuses one like the menu. Today both
   exist.
4. **A test for the parent/child queue seam** (F6), and a note where RBF is asked (F7).

---

## 8. Resolutions

Every finding above was fixed, and each fix is held by `test/tui-findings.test.ts`
(15 assertions) rather than by this paragraph.

| # | what changed | how it is held |
|---|---|---|
| **F1** | `noKeysError()` now words itself per driver: a window is pointed at the **Wallet screen** (Import or Create) plus `WALLETS_FILE`; a pipe is told what to export; a terminal still gets the paste prompt. Telling a window to "run interactively" was advice it could not take. | `noKeysError()` read under `MINTER_GUI_DRIVEN=1` and without |
| **F2** | one predicate, `driver(): "tty" \| "pipe" \| "window"` in `prompt.ts`. The menu still refuses a pipe — deliberately, because a menu nobody answers only spins — and now says so *and* says that the wizard does read piped answers, so the asymmetry reads as a decision rather than an inconsistency. | `driver()` returns `window` / `pipe`; the refusal text is generated from it |
| **F3** | `CHAIN` is written to `.env` only when a **person** answered. A piped run prints `CHAIN=… for this run only — nothing was written to .env (no terminal answered)`. | every `rememberChain(` call is inside `promptsAvailable()` |
| **F4** | `tokens-ape` is an action: `Trade` group, can send, picks carry to `token-buy`. Its `--tokens-ape` flag went into `COMMAND_FLAG`, and the window's argv preview stopped keeping a second copy of that table — the flag now travels with the action (`actionsWithFlags()`), which is why the preview first read `minter --chain ink`. | registry + `COMMAND_FLAG` + a live probe: `minter --tokens-ape --chain ink` |
| **F5** | `wallet encrypt` / `decrypt` take the passphrase from **stdin**. The refusal that made them a dead end in a GUI binary — "needs a terminal to type the passphrase on" — is gone. A closed stdin ends as `Input closed — aborting` (exit 130), not as a guess. | encrypt → decrypt over a pipe, twice, plus an EOF case |
| **F6** | `dropQueued()` clears lines that arrived while the child owned stdin, called on the child's exit before `reopenPrompts()`. A stale `2` typed for a prompt the child never reached can no longer pick action 2. | the hand-over order is asserted |
| **F7** | one `askRbf()`. The three branches had already drifted in wording ("a mint has no receipt" vs "the mint has no receipt"). | the sentence appears exactly once; three call sites |

Still open, and deliberately: the menu's refusal of a pipe is a **decision**, not a
bug — if automation of the menu is wanted, that is a new contract to design, not a
guard to remove.

## 9. A pick acts on the contract, not on the scanner that found it

Same rule as the window's target pick (task 99), one layer down and missed then: in
the window, ticking a row of a `--hot` table ran `--hot --window 15m --target 0x…`,
which **fell through the whole scan** and only then looked the address up in the
table it had just built. Picking row 16 meant paying for the window a second time.

Measured on xlayer, same command, before and after (the window's own driver, so
this is the path the rail uses):

| | before | after |
|---|---|---|
| lines for one pick | 52 (a 47-line table, then the screen) | 11 |
| first line | ~20s (all of it arrived in one burst at the end of the scan) | 2s (0.95s in-process) |
| if the contract left the window meanwhile | `invalid --target … it may have left the window or never been reported` — a pick that was valid when it was made could not be acted on | not asked; the name is the answer |
| scan time actually spent | 20-100s depending on which xlayer RPC answered | none |

`directTargetAddresses()` decides: a `--target` spec of nothing but addresses goes
straight to `enrich()` + the pre-mint screen + `targetOne()` — the same mint path,
entered at the contract instead of through a ranking. Ranks (`1,3`, `1-3`, `all`)
still scan, because they only mean something relative to a table, and a **mixed**
spec keeps the old behaviour rather than acting on half of itself.

No new flag: the argv the window sends is byte-for-byte what it was, so nothing in
the operator's way changed — `test/hot-direct-target.test.ts` pins the argv as well
as the behaviour. A named pick also stopped calling itself `rank 1`: `rank` is a
number the operator never saw, and the note and outcome lines now use the address.

The `--new` filter was extracted (`filterByDeployAge`) so both paths apply it: the
age of a named contract is still worth checking, and it costs two calls rather than
two minutes.

**The token rails have the same shape and have not been changed.** `--tokens-hot` /
`--tokens-ape` resolve `--target 0x…` through `resolveTargetPicks` against the scan
they just did (`token-ape.ts:169`), so a token pick re-scans and can be refused the
same way. It is a bigger change than the NFT side — the dossier's pool and swap data
come out of the scan's candidate, not out of the address — so it is recorded here
rather than guessed at.

## 10. What the window around a pick now says

Three follow-ups, all of them consequences of §9 plus the silence it exposed. Each
is held by `test/gui-report-context.test.ts`, `test/scan-progress.test.ts` and
`test/token-direct-target.test.ts`, and each was also driven in a real window.

**A scan says it is paging.** `scanChainRpc` and `scanTokenChain` take an
`onProgress(done, total)` and call it once per page; `src/scan-progress.ts` decides
how that looks. A terminal gets one line rewritten in place (`\r`, cleared when the
table is about to print). A pipe — and the window's line pump splits on `\r` too, so
a rewritten line would arrive as debris — gets whole lines, at most one every 5s,
always including the first page. Measured on xlayer: two lines instead of 47
arriving in one burst, and `progress line while scanning: true` from the window
probe.

**A silent run says so.** The readout adds `· no output for 45s` after 20s without a
line, measured from the run's start before the first line lands. Stop works
(SIGTERM → exit 143 in 1s), so the note points at something real.

**The table says how old it is.** `state.reported.at` was written on every report and
read nowhere; the rail now prints `· scanned 4m ago` and refreshes it on its own, so
the label cannot sit there frozen at a value that was true once. This is the guard
the pick needs now that it no longer re-validates: `20 reported — tick one or more ·
scanned 24s ago`.

**The run before this one stays readable.** Starting a run folds the previous one
above the new output (`previous run · 49 lines · minter --hot --window 15m --chain
xlayer --top 20`), collapsed, rendered from `state.prev` rather than spliced into
`state.lines` — so the Table tab and Copy still describe exactly one run. Clear
drops both. The one seam this exposed: the run-start path cleared `#out` by hand
instead of going through `rerenderConsole()`, which is the only place the fold is
painted; the fold therefore never appeared until the clear went through the renderer.

**The token rails take the shortcut too.** `--tokens-hot` and `--tokens-ape` resolved
`--target 0x…` against the scan they had just run (`token-ape.ts:169`), so a token
pick re-ran the window and could be refused the same way an NFT pick was.
`scanHotTokens` now answers a named address directly, using `findTokenPools` — the
discovery `--lp-inspect <ca>` uses. Not `discoverPools`: it found nothing for a base
token that `findTokenPools` answers with one v2 pair. What a scan knows and a named
pick does not — distinct buyers, maker counts — reads `unknown`, which is the truth
for a token nobody scanned. Live: 6.7s to a picked token, one pool found, price
read, no scan.

**And the fungible-token refusal names its door.** A contract declaring ERC20 and no
NFT standard is still refused by the mint path (a wrong target, not a failed mint),
but the refusal now says where tokens are handled — `--tokens-hot` → `--token-buy`
(or `--token-buy <contract> --chain <key>` for one) — and names the DN404/ERC-404
case, which is exactly this: the mint lives on the fungible side.

## 11. What a field contributes: the menu's rule, now the builder's too

The terminal menu never sent more than it had to. `collectValues` asks a field only
when `shouldAsk` says it applies, so a run launched from `--menu` carries the flags
the action needs and nothing else.

The window did not have that property, because nothing enforced it below the menu:

* `buildArgv` emitted **any** field that had a value, consulting neither `showWhen`
  nor anything else. The menu happened to hand it a filtered set; a caller that
  submitted values directly did not.
* `--window` and `--top` had no condition at all, so a pick — which now names a
  contract and never scans — still carried `--window 15m` and `--top 20` into a run
  that reads neither. That is the "bunch of unnecessary tags": the command did not
  describe the work.

One predicate now decides, in the registry: `fieldApplies(field, values)` honours
`showWhen` and a new `whenTarget`. `whenTarget: "ranks"` means the field applies only
while the run would scan — a rank (`1,3`, `1-3`, `all`) or nothing typed yet — and
never for a named address. `buildArgv`, the menu's `shouldAsk` and the window's
evaluator all answer with it.

Where each flag now lands, in the window (driven live, `ui-check/pick-argv.png`):

| typed | preview | window/top shown |
|---|---|---|
| nothing | `minter --hot --window 15m --chain xlayer --top 20` | yes |
| `0xc811…48a0` | `minter --hot --chain xlayer --target 0xc811…48a0` | **no** |
| `1,3` | `minter --hot --window 15m --chain xlayer --target 1,3 --top 20` | yes |

`--window` stays on the token rails even for a named token, and that is not an
oversight: there it sets the swap window the dossier reads (`enrichHotToken`), not
the scan. `--top` goes, because a named pick has no table to limit.

`test/field-applies.test.ts` holds the rule, and its last test is the important one:
the menu predicate, the builder and the window's evaluator are compared over every
field of seven actions across five target shapes. Two spellings of "does this field
apply" is how the defect arrived; one test now fails if they diverge.

**Not done, and deliberately:** the window does not call the CLI's handlers
in-process. Neither does the menu — `gui/tui.ts` spawns the entrypoint with inherited
stdio, and says why in one line: the child's prompts, colours and passphrase read are
the real thing, and every refusal that applies to a terminal applies to it. Calling
`runHotCli()` directly would mean capturing `console.log` in-process, losing the
SIGTERM stop (proven: exit 143 in 1s), and putting a long job in the window's own
process. "Imitate the TUI" here means *send the command the TUI would send*, not
*stop being a child process*.

## 12. A picked contract is probed — the core's probe, not a table row

§9 stopped a pick from re-running the scan. It still built a table row first:
`enrich()` — name, type, minters, and an allowance probed for a *scan-time* wallet —
and only then did what the core does with a target after a report.

What the core does (and what §9 should have gone straight to) is `targetOne`
(`hot-cli.ts:1123`), for each picked rank, in this order:

1. `fetchPublicDrop` — a **fresh** SeaDrop cap, because the table's was read before
   the wallet was unlocked (`:1142`);
2. `probeHotLimit(row.address, provider, wallet.address, …)` — the allowance for the
   wallet that will actually send (`:1150`);
3. `buildGenericMintTx` — the full pre-mint screen and a simulation (`:1162`), with
   the comment that says why it runs again: *"Scanner output is not a safety signal;
   a hot contract is exactly where rugs live."*

Everything that step needs from the row is `row.address`. The rest was re-read by the
probe a moment later. Measured on the same pick on xlayer:

| | §9 (row, then probe) | now (probe only) |
|---|---|---|
| first line | 945ms | 784ms |
| contract line / enrichment | 11.7s | — |
| verdict | ~31s | **9.2s** |

The direct branch now builds a bare row (`limit: UNKNOWN_HOT_LIMIT`,
`seadropCap: null`) and hands it to the same target loop, so a pick and a rank reach
the identical probe by the identical code. `--new` still applies, because deploy age
is a fact about the contract rather than about the scan.

The token rails are unchanged on purpose: there the enrichment *is* the probe — the
dossier (`enrichHotToken`: screen, swap window, market) is what `runTokenApePicks`
prints before handing off to `--token-buy --dry-run`. Removing it would remove the
probe.

## 13. `--hot` in a real terminal: what the transcript said

§9–§12 were measured on runs whose stdout was piped into a file. A pipe is not a
terminal: readline never redraws a line, so anything that only goes wrong on a redraw
stays invisible. Running the same `--hot` under a pty (`script(1)`, then a small
pty driver that types answers at human speed) produced a transcript that disagreed with
the piped one in three places.

### The marker was printed twice

```
  ›   › ranks (e.g. 1,3,5 / 1-3 / all), blank = none: : 1
```

`ask`, `askText` and `askYesNo` each prepend `  › ` and append `: ` themselves; two call
sites (`hot-cli.ts`, `mint-inspect.ts`) passed a string that already carried the
decoration, so a terminal — which shows the prompt as written — printed the marker twice
and the colon twice. It now reads:

```
  › ranks (e.g. 1,3,5 / 1-3 / all), blank = none: 1
```

`test/prompt-decoration.test.ts` holds both halves: a behaviour test that a bare question
prints the marker exactly once, and a source guard that no `ask…()` call site passes a
string containing `›`. The marker has one owner — the prompt layer.

### 294 redraws where 76 belong

The in-place progress line rewrote itself on every page — 294 carriage returns in one
15-minute window — which on a real terminal is a line flickering faster than it can be
read. `scan-progress.ts` now has `ttyEveryMs` (default 100ms) and always paints the last
page. Same run, measured: 294 → 76, and 291 → 71 in the pty captures.

### Input that ended between two questions

The close handler acted only `if (waiter)` — a question already pending. Input that ran
out *between* two questions therefore left no trace: the next question set a waiter on
an interface that had already closed, nothing could resolve it, and Node, out of work,
**exited 0** with the question still on screen. On the product's own prompt layer, one
answer then a gap then a second question:

| | old | now |
|---|---|---|
| question 2 asked | yes | yes |
| what follows | nothing | `Input closed — aborting. Nothing was sent.` |
| exit code | **0** | **130** |

A Ctrl+D typed at a terminal during that gap does *not* reproduce this: the line
discipline handles EOT at receive time, so a `^D` typed while nothing is reading never
becomes EOF for the reader that comes next. A hang-up does not reproduce it either —
`process.stdin.isTTY` goes false, and `--hot` refuses earlier with `No TTY: pass
--target`. The reproducible shape is a **piped** answer stream running out during the
work between two questions, which is exactly the contract `driver()` documents for the
wizard. `prompt.ts` now latches `inputClosed` on any close that is not a hand-over, and
`getRl()` latches it immediately for a stream that had already ended before readline
attached.

Two things the trace ruled out, recorded so they are not re-diagnosed:

- the answer appearing twice in the raw bytes (first `1\r\n`, then `1\r\r\n`) is the
  harness writing a whole line before readline took the terminal. Typed at human pace —
  key, pause, Enter — the capture is a single `1\r\r\n`.
- both revisions abort (SIGABRT/SIGSEGV) inside Node's `ResetStdio()` when the pty is
  yanked out from under them. That is the runtime reacting to stdio that changed under
  it, after the run had already printed `No TTY … Nothing was sent.`, and it is not
  this code.

## 14. What happens to the answer after a report

Reading §13's own prompts led back through the whole path between the table and the
probe. It is one function and one loop, `runHotCli` (`hot-cli.ts:1609–1719`):

| step | where | what the answer does |
|---|---|---|
| flatten | `:1609` | `allRows` → `flat`: chain order, then row order. A rank is an index into that. |
| `--target` given | `:1612` | `resolveTargetPicks`: `0x…` → its position here, `1,3`/`1-3`/`all` as before. An address not in this ranking is refused by name and exits 2 — a silent skip would look like a run that worked. |
| no `--target` | `:1620` | `askTargetRanks`: the numbered list, then `askText`. Blank or `none` → `[]` → `No target selected. Nothing was sent.`, exit 0. |
| a bad entry | `:1376` | `parseTargetRanks` throws, the `✗` line prints, **the same question is asked again** — the list stays above it, so nothing is reprinted. |
| ranks chosen | `:1622` | Empty → the same "No target selected" exit as blank. |
| replace-by-fee | `:1626` | Asked only when `--rbf` was not given *and* stdin is a terminal; the default is off, and a pipe gets `false` rather than a question nobody can answer. |
| wallets | `:1640` | `loadHotWallets`; a locked wallet returns 3, which the window turns into a passphrase offer instead of a bare failure. |
| the loop | `:1652` | In the order the operator typed (`parseTargetRanks` keeps first-seen order). Round-robin wallet per target, `targetOne` per target, then `sent` / `cancelled` / `failed` tallied. A failure never aborts the rest: `— moving on.` |
| exit | `:1717` | 2 if anything failed, else 0. A cancelled target does not fail the run. |

### The defect this turned up

The `✗` line named a flag. Typing `9` into the picker printed

```
  ✗ invalid --target "9": rank 9 is outside 1..3
```

`--target` was never typed — the person was answering a question. The message comes from
`parseTargetRanks`, whose label defaults to `--target`, and three surfaces ask for a pick
and each said something different about a bad one: `--target` (this picker), `--select`
(the selector list in `mint-inspect`), `"rank"` (the ape list in `token-ape`). One
constant, `PROMPT_PICK_LABEL`, is now passed by all three, and only by them — a
flag-driven call keeps its flag, because there the operator did type it:

```
  ✗ invalid pick "9": rank 9 is outside 1..3
  › ranks (e.g. 1,3,5 / 1-3 / all), blank = none:
```

The detail still says `rank`, so the wording that made the refusal useful is intact. The
regression test asserts the sentence verbatim and that no prompted answer
(`parseTargetRanks(raw, …)`) is ever labelled with a flag.

## 15. The window's pick, after a pick stopped re-ranking

§9–§14 were about the CLI. This is the window's copy of the same question, and it is
where the operator saw the scan run *again*:

```
minter --hot --window 15m --chain xlayer --target 0x4a57…aaaa --top 20
```

That command is not produced by this code any more, and it is worth being precise about
why it used to be. `--window` and `--top` are declared `whenTarget: "ranks"` in the
registry (`src/gui/actions.ts`), and `fieldApplies` is the single predicate both drivers
obey — so a named target drops them. Replaying the registry with that one predicate
removed reproduces the old line exactly:

| | argv |
|---|---|
| HEAD | `--hot --chain xlayer --target 0x4a57…aaaa` |
| with `whenTarget` stripped | `--hot --window 15m --chain xlayer --target 0x4a57…aaaa --top 20` |

### What each press does now

The pick bar offers two presses, and the order is the registry's (`pick.primary`):

| press | argv | what runs |
|---|---|---|
| `target 1 contract ›` (primary) | `--hot --chain xlayer --target 0x…` | hot's own `targetOne`: fresh SeaDrop cap, `probeHotLimit` for the sending wallet, the generic mint builder's full screen — **no table, no scan** |
| `probe 1 in Mints ›` | `--mints 0x…` | the same contract through Mints' rails |

The primary used to be the hand-off to Mints, and the reason was written down in
`pickPrimary`: filling hot's own field meant `--hot --target 1,3`, "which re-ranks the
market and then takes ranks 1 and 3 of the NEW ranking". That was true when a rank and
an address both went through the scan. §12 ended it for addresses: a named contract
takes the direct branch, so filling `--target` costs no scan and sends the probe down
exactly the path a terminal's continuation takes. The reason expired; the button order
outlived it, and the tooltip still said "(re-ranks first)". Both are fixed.

Measured in the window itself (browser mode, headless Chromium, a real 15m xlayer scan
of 273 pages):

```
scan command   : minter --hot --window 15m --chain xlayer --top 20          (20s, 20 rows)
after the tick : minter --hot --chain xlayer --target 0x228765a3c18065c923f23a0ccb6c7cefb3ea2223
pick bar       : all | none | target 1 contract › | probe 1 in Mints ›
job command    : minter --hot --chain xlayer --target 0x228765a3c18065c923f23a0ccb6c7cefb3ea2223
console        : xlayer — the picked contract: probed, not scanned or tabulated
                 ❌ Pre-mint screen blocked 0x2287…2223: nothing was sent.  (exit 2, 5.0s)
```

The same contract through the CLI alone took 9.6s in a pty; the window's 5.0s is the
same three steps with nothing to render.

One rule still holds from §10: the window cannot continue in-process the way a terminal
does — the menu spawns the CLI with inherited stdio and the pick happens *inside* that
process. The window has to start a new one, so "just like a terminal" means "the same
probe the terminal reaches", which is what `--target 0x…` now is.

## 16. A pick runs the probe, not the command

§15 left one thing wrong and this section is that correction. The window's pick still
*spawned* `minter --hot --chain xlayer --target 0x…`. It did not scan — §12 saw to that —
but it was still the command that produced the rows, started again to act on one of
them, and the console showed a command line for work that is not a command.

A terminal never does that. After a report, `--hot` continues *into* the probe in the
process that already ran: `fetchPublicDrop` for the sending wallet, `probeHotLimit`, the
generic mint builder's full pre-mint screen, the simulation. Nothing is re-decided, so
nothing is re-run.

The window cannot continue that process. What it can do — and now does — is call the same
function:

```
pick  →  GuiDriver.probe()  →  hot-cli.ts probePickedContracts()  →  runTargets()  →  targetOne()
```

- `runTargets` is new and is the old inline loop from `runHotCli`, extracted: the CLI's
  post-report step and the window's pick now go through one copy of it, so the two cannot
  drift. The CLI's `--hot` path calls it with the rows it has; the window calls it with
  bare rows for the addresses that were ticked.
- `probePickedContracts` (exported) is what the window imports. It resolves the chain
  (unknown is a refusal, never a default), the RPCs, `--new` if it was set, and the
  wallets, prints what it is doing, and probes.
- The driver's `probe()` is a job like any other — same line stream, same exit code, same
  wallet-locked → exit 3 — but there is **no argv at all** (`argv: []`) and no child. The
  console header says `probing 0x… on xlayer`, and the pane says:

```
$ probing 0xe538905cf8410324e03a5a23c1c177a474d59b2b on xlayer
xlayer — probing the picked contract 0xe538905cf8410324e03a5a23c1c177a474d59b2b
  no scan, no table: the pre-mint screen and the simulation run here, on what was picked.
❌ Pre-mint screen blocked 0xe538…0223: nothing was sent.
   info: erc165-absent — …
exit 2, 8.3s
```

The probe prints with `console.log`, because it is CLI code. In the window there is no
terminal to print to, so `captureStdio` routes the process streams into the job while the
probe runs and puts them back when it ends.

### Two things this cost, said plainly

- **A line race.** The probe starts printing the moment it is called, which can be before
  the window has adopted the job id — and adopting it clears the pane. The first run of
  this lost exactly those lines. The renderer now holds lines for a job it has not adopted
  and replays them when it does.
- **Stop is cooperative.** A child was killed with SIGTERM; a function cannot be. The
  probe is checked between contracts, and what it has not reached is reported as
  cancelled, not failed. A contract already in flight finishes.

`test/gui-driver.test.ts` pins the contract that matters: a pick spawns nothing, has no
argv, and its output lands in the job.

## 17. Waiting for a token, then buying it once

`--token-buy` could already buy an ERC-20 at the moment it was asked. What it could not do
is wait — for a pool to exist, or for a price to arrive. Two flags, on the same command,
no new subcommand:

```
npm start -- --token-buy <erc20> --chain <key> --amount <native> --wait
npm start -- --token-buy <erc20> --chain <key> --amount <native> --mcap <usd>
```

`--wait` fires on the first usable pool. `--mcap` fires when the market cap rises to the
target. The size flag is `--amount` in both modes: one name for one thing.

### The buy is not a second implementation

The one-shot path was split in two. `runTokenBuyCli` resolves the chain, the amount, the
backends, the wallet and the provider, and builds a `BuySetup`; `executeBuy(setup, confirm)`
is the part that spends — quote → `assertQuoteSafety` → the profit/risk gate → `simulateTx`
→ gas → balance → sign → `blastToAll` → receipt → auto-sell. The sniper calls `executeBuy`
and nothing else. `src/token-snipe.ts` contains no signing, no broadcast, no gas code, and
`test/token-snipe.test.ts` fails if it ever grows one.

That matters because it is the whole safety story: a snipe cannot reach the chain through
a gate the ordinary buy does not have. Live, on Base, the same token and the same amount
produced the same wall, in both modes:

```
❌ swap simulation reverted: missing revert data
  Nothing was sent.
exit 2
```

The confirmation is asked **once, before the loop** (`Snipe: buy automatically when the
condition is met?`) and never at the moment it fires — a snipe that stops to ask has
already missed the tick. `--yes` skips it; `--dry-run` skips it and stops at the quote.

### The trigger is a window, not a comparison

```
target ────────────────────────────────────────────────►
below        at target … target × 1.05        past that
wait         FIRE                            keep watching
```

- **below** — not there yet.
- **in-window** — at the target, and at most 5% past it. Fire. The 5% is lag: a price feed
  is older than the block it describes, so a trigger that demanded an exact number would
  never fire or would fire late and call it success.
- **above** — the token ran without us. Do not fire, and *keep watching*: a token that ran
  can come back into the window, and the operator asked for a price, not a rejection.
- **no-price** — an unknown market cap is never read as zero. The loop waits.

A live run, target set below the token's actual cap:

```
Token snipe — Base
  Token:      0x532f27101965dd16442e59d40670faf5ebb142e4
  Spend:      0.0002 ETH · slippage 50 bps
  Condition:  market cap ≥ $24,000,000 · fires up to $25,200,000 (5% lag tolerance) · above that it keeps watching
  No deadline: Ctrl-C (or Stop in the window) ends it. Nothing is sent before the condition.

  condition met — firing
  [1] pool: 5 native-quoted pools (on-chain) · market cap $24,837,579 — at the target $24,000,000 (ceiling $25,200,000)
```

and the same token with a target it had blown past:

```
  [1] pool: 5 native-quoted pools (on-chain) · market cap $24,837,579 — 2383.8% past the target $1,000,000, past the 5% tolerance
⏹ stopped by SIGTERM
```

No buy, no clock. There is **no deadline**: an impatient operator should not have to guess a
timeout, and an abandoned sniper should not poll all night. Ctrl-C, or Stop in the window,
ends it.

### Where the market cap comes from

OpenSea's `stats.market_cap_usd` — circulating supply × price, which is what "market cap"
means to the person setting the target. When OpenSea reports a price but no market cap (a
very new token), the fallback is `fdv_usd` **said out loud as FDV**; comparing a target
against a different quantity silently is the same class of mistake as calling an unknown
limit zero. No key at all is a refusal, not a guess:

```
❌ --mcap needs an OpenSea API key: the market cap comes from OpenSea's token stats,
   and no key is configured. Use --wait to fire on the first usable pool instead. Nothing was sent.
```

The probe for "is it tradeable yet" has two forms for the same reason the buy does. Where a
verified DEX router is registered (Ethereum, Base, BNB), pools are read on-chain through
`discoverPools` and a pair with no depth is not liquidity. Elsewhere OpenSea's
liquidity-pool list is the answer, and a pool with no reserve in USD is not liquidity. With
neither, the snipe says so instead of spinning:

```
  [1] no usable pool yet — no DEX router and no OpenSea key — cannot see pools (none)
```

Repeated states are printed at most once every 15 seconds, so a long wait reads as a
watch, not a flood.

### In the window

The action's form carries both flags (`--wait` as a toggle, `--mcap` as a number), because
`test/gui-flags.test.ts` holds every module's flags to its form — a flag the window cannot
express is a flag only half the product has. Stop kills the wait the same way it kills any
other run.

## 18. The window asks the question, and the sheet stops looking like a printout

§17 put two ways to wait on `--token-buy`. The window offered them the way the parser
sees them — a switch (`--wait`) and a number (`--mcap`) — which is honest about argv and
wrong about the decision: two controls, one of which silently wins, and the operator has
to know which. The form now asks what the CLI actually asks:

```
WHEN TO BUY
┌───────────────┬───────────────────┬──────────────────────┐
│ Now           │ First pool        │ At a market cap      │
│ quote once    │ wait for liquidity│ wait for a price     │  ← one control
└───────────────┴───────────────────┴──────────────────────┘
▶ Nothing waits: this is the quote on this screen, sent once.
```

Each position contributes its own tokens, declared in the registry beside the label:

| choice | argv | press |
| --- | --- | --- |
| Now | — | `hold to run` |
| First pool | `--wait` | `hold to snipe` |
| At a market cap | *(the number field emits `--mcap <usd>`)* | `hold to snipe` |

The chosen position is also **what the press says**: `HOLD TO SNIPE` appears on the one
control that spends, and the note under it stops saying "this run can send a transaction"
and starts saying `sends nothing until the trigger fires, then takes the one buy — no
deadline, stop ends the wait`.

Nothing about the buy changed. Every position ends in the same `executeBuy`, with the
same quote, caps and simulation; the window only chooses when.

### The number under the switch is derived, and it is the CLI's number

Under the control, the consequence is spelled in money rather than in flags:

```
◷ Fires when the market cap rises to $250,000 — up to $262,500 still counts (5% feed lag);
  past that it keeps watching.        No deadline — Ctrl-C, or Stop, ends the wait.
```

`$262,500` is not a number typed into the window: it is `target × (1 + tolerance)`, and the
tolerance is read from the same place the sniper reads it. `test/gui-snipe.test.ts` pins
`SNIPE_TOLERANCE_PCT` in the view model to `SNIPE_TOLERANCE_PCT` in `src/token-snipe.ts`, so
a window that promised 5% while the CLI refused at 3% fails the build instead of the trade.

Two more rules hold the control to the product:

- **"Now" is the default**, so an operator who never touches it gets exactly the one-shot
  buy the action has always been — an untouched form cannot sneak a wait into a run.
- **"At a market cap" with no number refuses.** The dangerous failure is not a wrong
  number, it is a blank one falling back to "buy now"; `buildArgv` throws and the form
  marks the field, so the press cannot be held on a buy that was really a snipe.

### Preview and run are one rule again

The renderer used to build its own argv for the preview under the form. That is the same
mistake `tokens-ape` made in public (a rail entry previewing as `minter --chain ink`), and a
choice control would have split the two again: the preview has to know that `--wait` is the
*First pool* position, and so does the child. `VM.argvFor(field, values)` is that rule, the
preview calls it, and `test/gui-snipe.test.ts` compares its output with the real `buildArgv`
for all three positions.

### The design pass

The window was square-cornered, hairline-flat and correct — it read like a printout of a
console rather than an instrument. The identity that matters is kept: mono micro-labels,
hairlines, one accent, and colour that means state and nothing else. What changed:

- **Surface depth.** The desk is a shade deeper than the panels; panels carry one border
  and one two-layer shadow with an inner top light, so a pane boundary is felt without a
  rule drawn through the page. Radii step up (14 / 9 / pill).
- **The trigger is a card**, not another row: the question the whole sheet answers gets a
  surface, and the market-cap field lives *inside* it, not under it.
- **The command line is dark.** It is code, and it is the sentence the form composes; on
  the same paper as the fields it read as one more value. It now wraps too — a command you
  have to scroll sideways to finish reading is a command you skip checking.
- **Typography.** Section heads became small-caps keys with a hairline that fades; flag
  chips became pills; the sheet's title gained weight and lost tracking; help text dropped
  a step so the values own the eye.
- **The console** wraps long lines, its tabs are a segmented pill again, and the blank pane
  is a card that says it is waiting rather than a void.
- **Motion** is 120–160ms on colour and shadow only, and `prefers-reduced-motion` turns it
  off entirely.

Every ink still clears 4.5:1 on every paper — `test/gui-app-assets.test.ts` measures the
ratios rather than trusting them — and the Run bar keeps its rule: a rule that paints a
background states its colour.

The window, live, running the snipe it just described:

```
$ minter --token-buy 0x532f…42e4 --chain base --amount 0.0002 --wait --dry-run --yes
  Condition:  first usable pool
  pool is live — firing
  [1] pool: 5 native-quoted pools (on-chain)
❌ swap simulation reverted: missing revert data
  Nothing was sent.
exit 2, 4.2s
```

Same command the CLI runs, same refusal, and the press said `HOLD TO SNIPE` before it was
held.

## 19. OpenSea does not call BNB "bnb"

Every OpenSea read in this repo was built from our own chain key:

```ts
`/api/v2/chain/${encodeURIComponent(chainKey)}/token/${encodeURIComponent(token)}`
```

OpenSea's slug for that chain is `bsc`. Asked with `bnb` it does not degrade — it answers
400, and the body reads like a fact about the chain rather than a mistake in the request:

```
GET /api/v2/chain/bnb/token/0x0e09…ce82   →  400 {"errors":["Unrecognized chain: bnb.
                                              Recognized chains: … bsc, …"]}
GET /api/v2/chain/bsc/token/0x0e09…ce82   →  200 {"chain":"bsc","symbol":"Cake",…}
```

What that cost, on one of the three chains this tool trades most:

- `swapSupported("bnb")` cached OpenSea's answers by *its* slugs and then looked them up
  by ours, so it answered **false** for a chain OpenSea supports swaps on. BNB therefore
  never used the OpenSea route; it fell back to the PancakeSwap V2 router and nobody
  noticed, because that fallback works.
- `fetchTokenMarketData` — the market cap, liquidity and volume the profit/risk gate is
  built on — returned nothing on BNB, so the gate was blind there and said so politely.
- `--mcap` on BNB could never fire: the sniper's own market-cap read goes through the same
  path, and "no market cap reported yet" was the truth about the request, not the token.

One table now answers it, beside the chain profiles it maps (`openseaChainSlug` in
`src/chains.ts`), and every module that builds an OpenSea path consults it: `token-buy`
(including the swap quote's `from_chain`/`to_chain` **query** parameters, which failed the
same way), `token-profit` (all three of its paths), `token-hot`, `token-snipe`,
`sell-after-mint`.

Live, after the fix:

```
slug(bnb)          : bsc
swapSupported(bnb) : true          ← was false, so OpenSea was never used here
market cap on bnb  : $470,189,384  ← was null (CAKE)
```

and a BNB buy now quotes through OpenSea rather than only PancakeSwap V2:

```
$ minter --token-buy 0x0e09…ce82 --chain bnb --amount 0.001 --dry-run --yes
❌ swap simulation reverted: missing revert data
  Nothing was sent.
```

That refusal is the gate doing its job, not a regression: the probe wallet holds
`0.000000` BNB and `0.000000` ETH on Base, so simulating a transfer of value it does not
have reverts with no data, exactly as it does on Base.

`test/opensea-slug.test.ts` pins the table and, more usefully, pins that no line building
an OpenSea chain path or a `from_chain`/`to_chain` parameter uses a raw key — which is how
the swap-quote query was caught after the token paths had already been fixed.

Still open, and deliberately not folded in here: the on-chain path is only reached when
OpenSea is *unsupported*, never when a quote *fails*; and the "is there an on-chain
backend?" gate tests for a V2 router, so robinhood's verified PancakeSwap V3 is
unreachable. Both are the next commit.

## 20. OpenSea is the first try, not the only one

§19 fixed the slug. Two more props were holding the buy in a box narrower than its label:

**The on-chain path was only reached when OpenSea was unsupported.** The branch was
`if (osSupported && apiKey) … else …`, so a chain that supports swaps — Base, say — could
never fall back. A token minted an hour ago with a live Uniswap V3 pool was refused because
OpenSea had no route for it, while the verified-pool quote sat one function away. That is
the common case for exactly the tokens a sniper is pointed at.

The sources are now a list, in order, as data:

```ts
quoteSources(osSupported, apiKey, backend)
  → ["opensea", "onchain"]   // supported chain: OpenSea first, pools second
  → ["onchain"]              // no key, or unsupported chain
  → ["opensea"]              // nothing registered on-chain
  → []                       // neither: refuse, and say so
```

and `executeBuy` walks it. An OpenSea failure is reported and *continued* from, not
returned:

```
  OpenSea could not quote this token — swap quote refused: Swap not supported
  Trying the verified on-chain pools.
❌ no verified pool produced a safe quote (OpenSea: swap quote refused: Swap not supported |
   registry V2: no verified V2 DEX router for robinhood)
  Nothing was sent.
```

Every source that was tried is named in the refusal, which is what makes the next question
answerable.

**The gate asked for a V2 router.** `dexRouterForChain` is V2-only, so robinhood — whose
only verified deployment is PancakeSwap **V3** — was answered "no swap backend", its pools
were never discovered, and the sniper's probe could not see them either. The gate now asks
`onchainQuoteBackend`, which admits any verified deployment the quote path can use:

| chain | backend the gate admits | quote path |
| --- | --- | --- |
| ethereum | uniswap-v3 (+ uniswap-v2, pancakeswap-v3) | V3 QuoterV2, or V2 router |
| base | pancakeswap-v3 (+ uniswap-v2) | V3, or V2 |
| bnb | pancakeswap-v3 (+ pancakeswap-v2, v4 CL) | V3, or V2; V4 refused by name |
| robinhood | pancakeswap-v3 | V3 — router re-verified on the call |
| xlayer | uniswap-v3 (at X Layer's own addresses — see §21) | V3 via that chain's SwapRouter02 |
| longyu | none | refused: OpenSea does not list it either |

Admitting a V3 chain cannot smuggle a guessed router sight-unseen: `fetchV3Quote` re-reads
`factory()` and `WETH9()` off SwapRouter02 on every call and refuses on a mismatch, so a
chain that has the factory but not the router fails there with evidence. That is why the
robinhood refusal above names the router rather than the chain.

V4 / Infinity CL stays refused by name — routing it needs a verified PoolKey and Universal
Router, and this tool does not guess.

### The labels now describe the code

The window said *"Quote and buy an ERC-20 through OpenSea or a verified PancakeSwap V2
pair"*, which was wrong twice: it named one exchange and one pool version out of a set that
was already larger. It now reads *"Buy an ERC-20 through OpenSea's swap route, or through a
verified on-chain pool (V2 router, or a V3 pool via SwapRouter02/QuoterV2) when OpenSea has
no route for it — or wait for it: on the first usable pool, or at a market-cap target."*
`test/buy-sources.test.ts` fails if either label drifts back to the single-DEX sentence.

One thing this run also showed, and did not change: a `--dry-run` on a machine whose key
pool is short of its target **mints an OpenSea key and writes it back to `.env`**. That is
the key manager's standing behaviour, not the buy path's, and it is why the no-key
experiment above produced a key rather than the refusal it was looking for.

## 21. X Layer is readable on-chain, at addresses nobody expects

X Layer is one of the chains OpenSea does not list, so the on-chain path is the *only* path
there — and it was shut. The registry had no entry for chain 196, so the gate answered "no
swap backend", `discoverPools` never asked a factory anything, and the sniper's probe could
not see a pool that plainly exists.

The reason it stayed shut is a trap worth recording: **Uniswap V3 is on X Layer, but not at
the canonical addresses.** The addresses everyone hardcodes have no bytecode on chain 196:

| canonical | X Layer |
| --- | --- |
| factory `0x1F98431c8…31F984` | **none** |
| SwapRouter02 `0x68b3465833…6Fc45` | **none** |
| QuoterV2 `0x61fFE014bA…0B21e` | **none** |
| NPM `0xC36442b4a4…1FE88` | **none** |
| PancakeSwap V3 factory `0x0BFbCF9fa4…091865` | **none** |

Uniswap's own docs warn about exactly this (*"no longer assume that they are deployed to the
same addresses across chains"*). Probing the canonical four and concluding "no DEX here" is
how a chain with $1.2M in a single pool gets called unreadable.

What is actually deployed, each verified live on `https://xlayerrpc.okx.com` (chainId 196)
before it was written into `src/lp-dexes.ts`:

```
factory       0x4b2ab38dbf28d31d467aa8993f6c2585981d6804
              feeAmountTickSpacing 100→1, 500→10, 3000→60, 10000→200
              getPool(WOKB, USDC, 500) = 0x9f73888f…e148 (liquidity 435586736252159061)
              and two more pools report the same factory
NPM           0x315e413A11AB0df498eF83873012430ca36638Ae  factory() ✓  WETH9() = WOKB ✓
SwapRouter02  0x4f0c28f5926afda16bf2506d5d9e57ea190f9bca  factory() ✓  WETH9() = WOKB ✓
QuoterV2      0xd1b797d92d87b688193a2b976efc8d577d204343  factory() ✓  WETH9() = WOKB ✓
WOKB          0xe538905cf8410324e03a5a23c1c177a474d59b2b  symbol ✓ decimals 18 ✓
```

### The router had to become data

`fetchV3Quote` had PancakeSwap's SwapRouter02 and QuoterV2 baked in as constants. That works
on the chains where PancakeSwap is the V3 venue and fails everywhere else — on X Layer the
only correct router is Uniswap's, and the constant has no code there. So a registry entry may
now carry its own `router`, and the quote path asks for it:

```ts
v3Wiring(chainKey, pool.factory)   // → { router, quoter, label }
```

A `router`/`quoter` pair in the registry wins; anything else keeps the PancakeSwap default,
which is what ethereum, base, bnb and robinhood use — so this widened coverage without
changing a single existing chain's wiring. The quote's `costs` label is now `${wiring.label}`,
so it names the router that was actually called instead of saying "pancakeswap-v3" while
calling Uniswap.

### Live proof

Discovery through the registered factory, on the real chain:

```
registry : uniswap-v3 v3 0x4b2ab38dbf28d31d467aa8993f6c2585981d6804
gate     : uniswap-v3 (v3)
sources  : [ 'onchain' ]
  Pool: V3 0x9f73888fb725a3409548bc8d2e42365ac063e148 (0.05%) · uniswap-v3-factory
  Pool: V3 0xf7ab6fcd72570720e1184465ebeff28cdbc8ef9b (0.01%) · uniswap-v3-factory
quote    : 0.01 OKB -> 912883 USDC-wei (min 899189) via 0x4f0c28f5926afda16bf2506d5d9e57ea190f9bca
           costs=uniswap-v3:0.05%   calldata selector 0x04e45aaf (exactInputSingle)
```

and through the CLI, including the sniper's probe — the part that used to have no eyes here:

```
  OpenSea swaps are not supported on xlayer — quoting verified uniswap-v3 (v3) pools on-chain.

Token snipe — X Layer
  Condition:  first usable pool
  pool is live — firing
  [1] pool: 2 native-quoted pools (on-chain)
```

The wallet in this sandbox holds `0 OKB`, so the buy itself stops at simulation:

```
❌ swap simulation reverted: missing revert data
  Nothing was sent.
```

That is money, not routing, and it is worth proving rather than assuming — the same calldata
replayed with only the sender's balance overridden returns output instead of reverting:

```
sim with real balance : REVERT {"code":-32003,"message":"EVM error: OutOfFunds"}
sim funded (override) : 0x…ded9a = 912282 USDC-wei out
```

`test/xlayer-probe.test.ts` pins the registry entry, the gate, the wiring and the fact that
discovery reads the registry rather than a hardcoded chain list.

## 22. A Scatter drop has phases; the tool had one answer

A Scatter collection publishes its phases as a list, and one wallet is usually eligible for
several at once. The tool picked **one** — native first, cheapest first — and treated that
choice as the answer. On `scatter.art/c/pilk` that read:

```
[W0] 0x5B13…
  ✗ "free mint" does not have 1 left (list limit 500, 500 minted).

W0 refused: "free mint" does not have 1 left (list limit 500, 500 minted).
```

while the phase one row below it was live and empty:

| phase | price | phase cap | wallet cap | state on chain |
| --- | --- | --- | --- | --- |
| `free mint` | 0 ETH | 500 | 5 | `listSupply(root 0x00…) = 500` — exhausted |
| `public` | 0.00306 ETH | 1427 | 15 | `listSupply(root 0x…01) = 0` — untouched |

The cheapest phase is not the mintable phase, and the difference was a whole phase that the
TUI, the CLI and the window all failed to mention.

### The fix is a report and a question, not a fallback

Choosing between a free phase that is gone and a paid one that is open is the operator's
decision — the money is theirs. So the run now prints **every phase** with its real state and
then asks, in the same shape as the OpenSea phase inventory (§`printDropsInventory`):

```
All phases for pilk (Scatter)
  Chain:      Ethereum
  Wallet:     0x41fa124Eccd0C08cB7E928bE18d341ebd4E7cB4e
  Contract:   0xc9D235e4255B575dB2C9bd11Ff3bc805030C80ec
  Minted:     530/2027
  Phases:     2 for this wallet

  Phase 1: free mint
  ──────────────────────────────────────────────────────────────
    Window:      01/01/2027, 11:00:00 AM UTC → open-ended
    Status:      SOLD OUT — window open, 500/500 claimed
    Price:       free × 5 per wallet
    Allocation:  500/500 used — 0 left
    You have:    0/5 minted in this phase
    You can mint: 0 — this phase's allocation is used up
    ✓ eligible — Scatter returned this phase for this wallet

  Phase 2: public
  ──────────────────────────────────────────────────────────────
    Window:      01/01/2027, 11:20:00 AM UTC → open-ended
    Status:      LIVE — 1424 of 1427 left, 15 for this wallet
    Price:       0.00306 ETH × 15 per wallet
    Allocation:  3/1427 used — 1424 left
    You have:    0/15 minted in this phase
    You can mint: 15
    ✓ eligible — Scatter returned this phase for this wallet

  1 of 2 phase(s) can mint right now.
  › Phase number (1-2, default 2):
```

Every number in it is read, not inferred. `Status` is the **runtime** verdict, because the
schedule alone lies by omission: `free mint` has no end time, so a clock-only status called
it `LIVE (open-ended)` while the next line admitted `500/500 used — 0 left`. `Status` now
folds the window together with what the chain says about supply and about this wallet, and
names which of them decided it:

| status | when |
| --- | --- |
| `LIVE — 1424 of 1427 left, 15 for this wallet` | window open, room for this wallet |
| `SOLD OUT — window open, 500/500 claimed` | window open, phase allocation gone |
| `WALLET USED — window open, this wallet has taken 5/5` | window open, this wallet's cap reached |
| `NOT YET LIVE — opens in 12.3min` / `ENDED — ended …` | the window |
| `MINTED OUT — the collection is at max supply` | collection cap |
| `LIVE window, but the claimed count could not be read` | unreadable, so not claimed as live |

`Allocation`
comes from `listSupply(root)` against the list's cap, `You have` from `minted(wallet, root)`, and
`You can mint` as the smaller of what the phase has left and what the wallet has left. An
unreadable count prints `unknown` — never `0`, which would read as "sold out".

### Choosing

- **Interactive** (TUI, or the CLI on a terminal): numbered prompt, default = the first phase
  that can mint. An answer that cannot mint is refused with its reason and the prompt repeats
  — it never silently substitutes a different phase.
- **Headless never chooses.** The window, a pipe, or `--yes` cannot be asked, so the run prints
  the report and stops: `"public" is the only phase that can mint — pass --phase 2 … Nothing
  was sent.` Not even when only one phase can mint: a phase costs money, and "there was only
  one" is the tool deciding that the choice did not matter. `--yes` means *do not stop to
  confirm*, not *pick the phase for me* — which is exactly how a paid phase got minted with
  nobody choosing it. The refusal happens before any scheduled wait, so a `--at` run does not
  sit for twenty minutes to then decline.
- **`--phase <n|name>`**: pick it explicitly, by number from the report or by name
  (`--phase public`, `--phase "free mint"`, `--phase pub`). An ambiguous fragment
  (`whitelist`) is refused rather than resolved by guessing.
- **`--yes`** (and every window run): no prompt and no silent pick — see above. With
  `--phase` set, `--yes` skips the confirmation and mints; without it, the run reports and
  stops.

The plan is then **pinned** to that phase (`onlyListId`), so a phase the operator declined
cannot be minted by a later fall-through.

### Two flags that existed and did nothing

- **`--max-price`** is on the window's Scatter form and was never read by the branch, so
  typing a ceiling changed nothing. It is now a per-NFT ceiling: a phase above it is reported
  `Not usable: 0.00306 ETH per unit is above the 0.001 ceiling per NFT`. A phase priced in
  another token is skipped too — an ERC20 price cannot be checked against a native ceiling,
  and "probably cheap" is not a ceiling.
- **`--yes`** was rejected by the flag parser while the form offered it, so the window's
  Scatter action died on `❌ Unknown option "--yes"` whenever the box was ticked. It is
  accepted now.

`src/scatter.ts` no longer exports `pickBestList`. A single-list chooser is not wrong about
the ranking; it is wrong about being asked a question whose answer is then acted on as a
verdict.

## 23. Waiting for a phase instead of firing at whatever is open

`--at` and `--when-open` were parsed, handed to the FCFS/OpenSea branch and **never reached
Scatter at all**. Pointing the tool at a drop whose usable phase opened in ten minutes
therefore fired at once at whatever else was open — the report was right, the timing was not
the operator's.

Scheduling is decided once per collection, before the wallet loop, by
`planScatterWait` — in this order:

| input | behaviour |
| --- | --- |
| `--at <time>` | fire at that time. A time already past means *now*, and says so |
| `--when-open` | fire at the first phase that opens; if one is open already, that is now |
| `--phase <n\|name>` on a phase that has not opened | wait for **that** phase |
| `--phase` on a sold-out or ended phase | refused — waiting cannot bring it back |
| nothing | fire now. Waiting is never inferred from the state |
| interactive, nothing mintable, a phase coming | prints the report and asks *"Fire when the phase opens?"*, as the OpenSea flow does |

```
⏰ Scheduled — --at 01/01/2027, 3:30:04 PM UTC
  Fires 01/01/2027, 3:30:04 PM UTC (15s from now)
  Nothing is sent before then. Ctrl-C ends the wait.
  …  Waiting... 14s remaining  🟢 FIRING!
  Re-read at fire time:
  …  (the whole phase report again, fresh)
```

Two properties matter more than the countdown:

- **The state is re-read at T-0.** A plan built twenty minutes early is a guess about
  supply, price and caps; the re-read prints the report again so the decision is made on
  what is true at the trigger, not at the schedule.
- **The report is not printed twice.** The fire-time re-read suppresses the first wallet's
  duplicate; later wallets still print their own, because eligibility and cap use are per
  wallet.

Nothing here invents a deadline. `--at`, `--phase` and `--when-open` all name a real
absolute time, and Ctrl-C ends the wait — the same rule the token sniper follows.

## 24. The phase menu

The report says what each phase is doing. The menu is how that becomes a choice — in all
three surfaces, from the same rows:

```
  Choose a phase:
    [1] free mint  SOLD OUT — window open, 500/500 claimed
    [2] public     LIVE — 1424 of 1427 left, 15 for this wallet
  ›   Phase number (1-2, default 2):
```

- **Terminal** (wizard and CLI): printed immediately before the question, so the numbers
  being asked for are on screen rather than remembered. The prompt, its default and its
  re-prompt on an unusable answer are unchanged.
- **Window**: the report is parsed back into rows (`kind: "phase"` in the registry, which is
  also what says a tick writes `--phase`) and offered as the same menu — "mint from which
  phase?", one row per phase, status and price on the row. A phase that cannot mint stays on
  the menu, dimmed: the row is the answer to "why not that one?". Ticking writes the number
  into Phase and the press becomes `mint this phase ›`.
- **Headless**: the same menu is printed, followed by the refusal that names what to pass.

`You can mint` from the run is what marks a row usable — the window never re-derives supply
from the status text, so it cannot disagree with the process that will send the mint.

## 25. Probing a contract that has no ABI: say what it CAN do

On a contract with no verified ABI, `--mints` had two ways of lying about the same
table:

1. **The count contradicted the rows.** `53 dispatcheable selector(s): 0 named, 53
   unnamed` printed above rows reading `approve(address,uint256)`, `totalSupply()`,
   `owner()`. "Named" counted the ABI only, so seventeen rows named by the standard
   signature catalog were announced as nameless. The counts are now split by source
   and add up to the table:

   ```
   ABI none · code 20547 bytes · dispatch table 53 · 0 named by ABI · 17 by standard
   signature · 36 unknown · 28 answered
   53 dispatcheable selector(s): 0 named by an ABI, 17 by standard signature, 36
   unknown · 28 answered a zero-arg call
   ```

   "Answered" is the availability signal: a dispatched selector whose zero-arg call
   succeeded is proven live; one that reverts with data has parameters this tool
   cannot invent.

2. **The dead end said nothing.** `No mint-looking selectors found … Nothing was
   sent.` was the whole answer, after a 53-row table the reader had to scan
   themselves. It now names the surface, lists every selector it can name, and says
   how to get the rest named:

   ```
   No mint selector answered — nothing in the mint catalog reached this contract and
   no verified ABI named one.

     The contract dispatches 53 selector(s): 0 named by an ABI, 17 by standard
     signature, 36 unknown · 28 answered a zero-arg call.
     Named selectors it dispatches:
       0x095ea7b3  approve(address,uint256)   revert-data
       0x18160ddd  totalSupply()              ok
       …
     Full surface:  npm start -- --selectors 0x… --chain ink
     Add names:     --abi-file <path> | --abi-url <url> | --abi-from-site <site url>
     Nothing was sent.
   ```

The window relays this output rather than re-rendering it, so both surfaces say the
same thing. It also stops offering a menu it cannot honour: `--mints --select 3` means
the third row of the **mint catalog**, and when there is no catalog the window was
offering the 53 rows of the dispatch surface as picks — ranks the flag cannot address,
which would have written `--select 3` and targeted a row that does not exist. Only the
catalog table is pickable for `mints`; `--selectors` still offers its own surface,
because there the rows are the report.

## 26. A mint function nobody published: declare it, then schedule it

`--mints` could only see mint functions it already knew: ABI-named ones, or the
built-in catalog. A drop whose site calls `mint(string)` and publishes no ABI was
therefore a dead end — 53 dispatcheable selectors, none of them a candidate.

`--mint-fn` names it. The selector is derived from the signature and checked against
the dispatch table, so a typo cannot invent a function:

```
npm start -- --mints 0x28a2… --chain ink \
  --mint-fn "mint(string)" --args-json '{"args":["(x*7+y*13+5)*3"],"maxTotal":"0"}'
```

```
  Declared mint function: mint(string) → 0xd85d3d27 · in the dispatch table · args ["(x*7+y*13+5)*3"]

Mint selectors on Ink (1 found)
  # | selector | function | class | status | stage | price | note
   1 | 0xd85d3d27 | mint(string) | public-shaped | ACTIVE | LIVE (simulated) | ? | simulated successfully from this wallet
```

From there it is an ordinary row: `--select 1`, `--quantity`, `--at` and `--max-price`
all apply, so "mint this at 17:00 UTC, whatever the report says now" is one command
— which is the whole point when the operator knows when the drop opens and the
contract only says `Minting is not open yet`.

Three rules this holds:

- **Arguments are positional.** `--args-json '["…"]'` for the declared function
  alone, or `{"args":[…],"maxTotal":"0"}` when a value ceiling has to come with it.
  The merged map is what the send path receives; handing it the raw flag instead
  encoded an empty string, and the contract answered "write a formula first" after
  the wait had already been spent.
- **An unreadable dispatch table is not evidence of absence.** When the RPC returned
  no code the set was empty, and "the contract does not dispatch 0xd85d3d27" blamed
  the operator's signature for a transport failure. Only a table that was actually
  read can contradict a signature.
- **An unnamed custom error keeps its selector.** `execution reverted (custom error
  0x589ed34b)` is a handle; "unknown custom error" was not — the site's own table
  says that code means "Minting is not open yet".

### An unhealthy endpoint is not a fact about the contract

While this was being tested, an Ink gateway answered `eth_chainId` with 200 and
`eth_blockNumber` with `0x0` while every `eth_call` and `eth_getCode` came back
`503 no backend is currently healthy to serve traffic`. Every read path took
`urls[0]`, so the report said **0 bytes of code, 0 selectors** — a statement about
the contract that was simply false, and the pre-mint screen said "not-a-contract"
about a deployed ERC-721.

`firstAnsweringUrl` now picks the first endpoint whose chain id matches **and whose
head is above zero**, and the read paths, the pre-mint screen and the send all use it.
Ink lists both official gateways (gel and ten), because one of them can be the broken
one.

