# Why "No TTY: pass --target" keeps appearing

Reported: the window keeps ending a ranking run with

```
❌ No TTY: pass --target <rank> (or 1,3 / 1-3 / all) to target contracts headlessly. Nothing was sent.
```

and contracts should be targetable whether or not `--target` is typed. Audited by
running the real driver against the real CLI, and by scanning the same chain twice.
Artifacts: `ui-check/audit-first-press.png`, `audit-tokenshot-pick.png`;
probes `deploy-age-probe/rank-drift.mjs`, `rank-stability.mjs`,
`audit-first-press.cjs`, `audit-pick-argv.cjs`, `audit-tokenshot.cjs`.

## What is happening

`hot-cli.ts:1432` is the whole of it:

```ts
if (!opts.target && !process.stdin.isTTY) {
  console.error("❌ No TTY: pass --target <rank> … Nothing was sent.");
  return 2;
}
```

The window spawns every run with piped stdio, so `process.stdin.isTTY` is false for
**every** run it starts. A ranking action with no `--target` therefore always takes
that branch: table printed, refusal printed, exit 2. The window knows what it means
(`app.js` sets `state.awaitingTarget` and prints its own "tick the rows…" line), but
the refusal and the exit chip are already on screen, and the advice in them —
"pass `--target`" — is the one thing a person looking at a picker cannot do.

So this is not an occasional failure. **Every first press of a ranking action ends
in a red refusal and exit 2**, which is why it keeps happening.

## D1 — HIGH: a rank is not a stable name for a contract

Ticking a row writes `--target 1` (measured: `minter --hot --window 15m --chain ink
--target 1 --top 3`). The second press re-runs the whole scan — the CLI has no memory
of the first report — and then targets *the rank in the new ranking*.

Ranks move. Three scans of ink, 5m window, 25s apart:

```
pass 1: 1:0x4857db  2:0x1b35d1  3:0x646c64  4:0xdc7e65  5:0x7dee01  6:0x9761dd
pass 2: 1:0x1b35d1  2:0x4857db  3:0x646c64  4:0xdc7e65  5:0x7dee01  6:0x9761dd
pass 3: 1:0x1b35d1  2:0x4857db  …
```

Rank 1 and rank 2 **swapped contracts** between the report the operator read and the
scan that would act on it. Ticking "1" and pressing again can mint into a contract
the operator never saw at that rank. A 60s re-scan at a 15m window showed the same
class of drift plus rows disappearing entirely (rank 4 gone, rank 6 gone).

That is the real defect behind the complaint: targeting in the GUI is not just noisy,
it is unsound, because the picker names contracts by a number that expires.

**Fix:** the window must send the address it ticked, and the CLI must accept it.
`--target` already means "which reported contracts" — a `0x…` token is unambiguous
beside a number, so `--target 0xabc…,3` needs no new flag: ranks for a terminal,
addresses for a window. The CLI then refuses, by name, any address that is not in
the ranking it just built, instead of silently acting on whatever now sits at that
rank.

## D2 — MEDIUM: the window's normal path is painted as a failure

Measured on the first press of `hot` in the window:

```
exit chip: "exit 2"
transcript: ❌ No TTY: pass --target <rank> (or 1,3 / 1-3 / all) to target contracts headlessly. Nothing was sent.
            ranked 3 contracts — tick the rows in the picker, then press again to target them (a window has no terminal…)
toast:      "awaiting a pick — 3 contracts ranked. Tick the rows under the form to target them."
```

Two voices: the child says "refused, nothing sent, pass --target", the window says
"this is going fine, tick a row". The operator believes the red one — that is what
red is for.

**Fix:** the driver already sets `FORCE_COLOR` and the passphrase in the child's
environment; it should also say *this run is driven by the window*. Then the CLI
prints "ranked N contracts — pick them in the window" and exits 0. No flag is added
(a flag would be user-visible); the terminal keeps the old refusal, which is correct
there.

## D3 — MEDIUM: only one action's table becomes a picker

`view-model.js:parseReport` requires the table header to contain the word
**"minters"**:

```js
if (/^\s*#\s+contract\b/i.test(line) && /minters/i.test(line)) { inTable = true; }
```

`hot` prints `# contract … minters`, so it gets a picker. `tokens-hot` prints
`# contract (full CA) … buyers`, so it gets **none**: measured, exit 0, three ranked
tokens in the transcript, `picker rows: 0`, and a line telling the operator to use
`--target <rank>` — which, per D1, is the unstable thing to do. The same rule drops
`snipe` and `reveal-scan` (listing tables) and `lp-inspect` (pool table).

**Fix:** recognise the *shape* — a `#`-prefixed header naming a contract column, then
`<rank> 0x<40 hex> … <int> <int>` rows — not a word from one table's caption, and add
a parse test per table actually printed by these CLIs.

## Answer to "targetable whether or not I use --target"

Today:

| action | pick rows in the window | works without typing `--target` |
|---|---|---|
| `hot` | yes | yes, but the press reports exit 2 and the rank may re-point (D1, D2) |
| `tokens-hot` | **no** | **no** — the report is not parsed (D3) |
| `snipe`, `reveal-scan`, `lp-inspect` | no | no, same cause as D3 |

After D1+D2+D3 the answer is yes for all four: tick the row you can see, the window
sends that address, the CLI refuses an address it cannot find instead of guessing.

## Fix order

1. **D1** — targeting the wrong contract is the one defect with money behind it.
2. **D3** — without it, three actions can never be picked at all, and D1 has nothing
   to be safe about.
3. **D2** — the paint: a cue is not a refusal.

---

# Fix — v1.10.0

All three defects are fixed, plus the menu the operator asked for after the audit:
*"after every report there should be a menu that asks for the user's choice(s) of
target, and it should be able to target more than one contract sequentially, like
the TUI does."*

## D1 — a rank expires; an address does not

* `hot-cli.ts` and `token-ape.ts` resolve `--target` through
  `resolveTargetPicks(spec, addresses)`: a `0x…` token is mapped to its position in
  **this** run's ranking; `N`, `N-M` and `all` keep their meaning, so a terminal
  needs no change. An address that is not in the ranking is refused **by name** —
  silently skipping it would look like a run that worked.
* The flag parser now accepts either spelling (`--target 1,3`, `--target 0x…,0x…`,
  and a mix), so the window's argv is legal before a scan is spent on it. Before
  this, the first address-bearing press died on `--target must be a rank…` — the
  window's own validation was the last thing still insisting on ranks.
* The picker writes **addresses**: a tick holds `0x…`, the target field shows
  `0x…,0x…`, and the command line under the form shows the same thing.

Measured, live (`hot --window 15m --chain ink --top 3`, a throwaway zero-balance
key, so every target stops at the pre-mint screen):

```
── target 1/2: rank 1 · 0xc0fd9481f1ae7125f7dbec2c1b8526a9585b49a8 (ink) ──
⚠ target 1 failed: Pre-mint screen blocked 0x… — moving on.
── target 2/2: rank 2 · 0x646c6488da55233f0aab9e9061861ab6fffacd6d (ink) ──
⚠ target 2 failed: Pre-mint screen blocked 0x… — moving on.
0 sent, 0 cancelled, 2 failed of 2 targets.
```

That is the TUI's loop, driven from the window: one contract at a time, in the
order shown, one failure never aborting the rest.

And the guarantee itself, measured: ticking two rows and pressing after a 30 s gap
produced

```
❌ invalid --target "0x0bca…,0x0898…": 0x08987fb44aa6e8d8968034bc07ece728bbc0368d is
   not in this ranking — it may have left the window or never been reported.
   Re-read the report and pick again; nothing was sent.
```

Nothing was sent, and the window says so in its own words ("left the window")
rather than as a bare exit code. Refusing is the point: the alternative is minting
whatever now occupies "rank 2".

## D2 — a cue is not a refusal

`driver.ts` sets `MINTER_GUI_DRIVEN=1` in the child's environment, beside
`FORCE_COLOR`. `noTargetLine(count, driven)` then returns a grey cue and the run
exits **0**; with nothing driving it the line stays the red `❌ No TTY: pass
--target … Nothing was sent.` and exit 2. Measured in the window: `exit chip:
"exit 0"` on the first press, where it used to be `exit 2`.

## D3 — every ranked table is a menu

`parseReport` no longer requires one table caption's word. The header test is
`/^\s*#\s+.*contract/i`, and the row shape comes from **that header**: `minters` ⇒
the NFT pair (`mints`, `minters`, cost, limit), `buyers` ⇒ a single count column.
Reading the shape off the row instead made `tokens-hot`'s `xfers`/`decimals` look
like a mint/minter pair, so the menu printed `8 minters · 8` for a token with 8
buyers — fixed, and pinned by a test built from the CLI's real output.

Measured in the window: `tokens-hot` now renders `menu rows: 4`, `7 buyers`,
`exit 0`, and a tick writes the token's address.

## The menu

After **every** report, under the fields, the window asks the question in the
operator's words:

> TARGET WHICH CONTRACTS? · ink · 5 reported — tick one or more, they run in order

* rows are the report's own rows, in its order, with the address they will send;
* `all` / `none` / `N picked`, and a **`target N contracts ›`** button that presses
  the press. For an action that can spend, that button drives the same run bar and
  therefore the same 400 ms hold — the deliberate-act gesture is not bypassed by a
  shortcut beside it;
* the menu scrolls itself into view when it arrives, because a menu nobody can see
  is not a menu;
* ticks survive a re-scan only while the address is still in the report.

Boundary, stated: `volume-sweep` and `drop-uri` print ranked contracts but take no
`--target` of their own, so they get no menu. A control that produces an argv the
CLI rejects would be worse than no control.

---

# Every feature that reports — v1.11.0

*"implement it for every minter feature that reports contracts … contracts reported
from volume sweep can be targeted for buys, and selectors reported from a contract
can be targeted for mints, and everything that it reports can be worked on from the
tool."*

## The audit: what each feature reports, and what a tick can become

Nine features print pickable rows. Only two can act on a contract by themselves; the
rest were audited for the honest route, and every route is declared in the registry
(`src/gui/actions.ts`) rather than sniffed in the window.

| feature | rows printed | a tick means | field / destination |
|---|---|---|---|
| `hot` | contracts | `--target 0x…,0x…` | `target` (list) |
| `tokens-hot` | tokens | `--target 0x…,0x…` | `target` (list) |
| `mints` | mint selectors | `--select 1,3` | `select` (list) |
| `snipe` | token ids | `--token-id 12345` | `tokenId` (one) |
| `selectors` | all selectors | carry the contract to the mint path | `mints` |
| `volume-sweep` | tokens | carry to a buy | `token-buy`, `tokens-hot` |
| `scan` (site) | contracts | carry to a report or a mint | `classify`, `selectors`, `mints`, `hot` |
| `drop-uri` | contracts | carry to a report or a mint | `mints`, `selectors`, `hot` |
| `reveal-scan` | token ids | carry one id to the snipe | `snipe` |

Two things are deliberately separate:

* **`pick`** — what a feature REPORTS (so its own menu knows the field to write);
* **`accepts`** — what a feature can RECEIVE from another menu.

Conflating them is what would let a menu write a contract address into `logger`'s log
path, or a site URL into a contract field. A test holds every `pick.writes` to a
field the CLI reads and every `pick.then` to an action that declares `accepts` of the
same kind.

## Two printers say the same thing twice, and the last one wins

Found by running them, not by reading them:

* `--mints` prints the **full** selector report (53 rows on INKTERNS) and then its
  mint-targetable subset (3 rows). `--select` numbers the subset. Reading both
  tables together gave a 53-row menu for a 3-row answer, and because ranks 1 and 3
  existed in *both* tables two ticks wrote `--select 1,3,1,3`.
* `--volume-sweep` prints a table whose symbol is padded **into** the address column
  (`sentoraUS…0x9761…`, unreadable), then "Discovered contract addresses (full CAs,
  copyable)" — the list meant for copying. Reading both gave five rows for three
  contracts, with two rows per address, so one tick counted twice.

Both now reset on their second list, and every contract appears once per report.

## The cue, wherever a picker used to be

`mints` and `snipe` had their own copies of "no TTY, refuse": `--mints` threw
`no TTY: pass --select <ranks>`, and `snipe` fell into readline and died with
*Input closed — aborting*. Both read `MINTER_GUI_DRIVEN` now (through
`src/gui-driven.ts`, shared with `hot`), so a window gets a grey cue and exit 0 and a
pipe still gets the refusal that names the flag.

## Verified live, in the window

* `mints` on INKTERNS: `exit chip: "exit 0"` on the first press, menu
  *MINT WHICH SELECTORS? · 3 selectors — tick one or more, each is minted in turn*,
  two ticks → `select field: "1,3"` → `$ minter --mints 0x646c… --chain ink --select 1,3`.
  The run's own answer was "Nothing was scheduled or sent." — selector 1 is GATED and
  3 is UNKNOWN on that contract. That is the CLI's verdict, not the menu's.
* `volume-sweep --chain ink`: 3 reported, two ticks, `Token buy` offered, and pressing
  it landed on Token buy with `target = 0x9761…` and the toast *"carried target — 1
  left behind, it takes one."*
* a site `scan` of a local mint page: 3 candidates, destinations Classify / Selectors /
  Mints / Hot, hand-off into Classify with the target filled.
* `hot` and `tokens-hot` still sequence as before (re-run after the picker rewrite:
  `target 1/2 … target 2/2 … 0 sent, 0 cancelled, 2 failed of 2 targets`).

**Not verified live:** `snipe`, `reveal-scan`, `drop-uri`. `drop-uri` needs
`ETHERSCAN_API_KEY` (absent here, and it prints *"UNKNOWN — could not read
DropURIUpdated logs"*), and the two OpenSea paths need a collection scan worth of
calls. Their parsers are pinned by tests built from their own printers, and their
plans by the registry tests — but no session has driven a menu from them, and this
document will not claim otherwise.
