# The window's design

A design pass on `src/gui/app/renderer/`, made against the brief rather than against
a template. This file records the direction, the tokens, and what was rejected.

## The brief

**Subject.** minter is a command line for minting NFTs and trading tokens on EVM
chains, with a window over it. Its vernacular is the minting house: dies, planchets,
proof, bullion, assay, counterfoil — and the press log that records what was struck.

**Audience.** One operator, technically fluent, already lives in a terminal, and
works against clocks — a mint opens at 16:00:00Z and is over in seconds.

**The window's job.** Choose an action, state the terms, run it, read what the
chain said. Everything else is in service of those four things.

**Medium's limits.** `file://`, `default-src 'none'`, no network, no CDN. Any
typeface must be vendored in the renderer, so "a font nobody else has" costs bytes,
not a link.

## What the previous version was, honestly

It was a competent implementation of a default: near-black canvas (`#05080c`),
one bright accent (`#7deaff`), a single rounded-card radius on every surface, soft
drop shadows, ALL-CAPS section eyebrows (`ACTIONS`, `LIMITS`), a `mint / mints`
crumb, `·`-joined meta strings, and monospace for every small label. That is the
same set of choices a dashboard for almost any subject would have got. Tidy is not
the same as designed.

## Direction: the assay office

A docket, not a dashboard. The window is a printed document about metal: paper,
hairline rules, one ink, one stamp. The machine's own voice — the CLI's raw, ANSI-
coloured output — is a **transcript on the same paper**, not a video screen floating
above it. The single heavy black object in the whole window is the Run bar: the
press handle, the one thing you push.

This is why it is not the templated dark terminal: the subject here is a *record of
things struck*, and a record is printed.

**Rejected directions.** (1) *Phosphor terminal* — deep near-black, one acid accent,
glow. That is the default this window already was, and it is what a crypto tool is
"supposed" to look like. (2) *Cream + display serif + terracotta* — the other
template, and it would fight a monospace log. (3) *Blueprint/cyanotype* — attractive
for technical drawing, but mid-tone backgrounds are tiring for a hundred lines of
log.

## Tokens

### Colour

| Token | Hex | What it is for |
|---|---|---|
| `paper` | `#E8E9E2` | the sheet — cool cartridge grey-green, deliberately not cream |
| `paper-2` | `#DEDFD5` | recessed: fields, table stripes, the tape's tint |
| `paper-3` | `#D1D3C6` | pressed/hover |
| `ink` | `#1B211A` | green-black, the text and the one solid block |
| `ink-2` | `#59614F` | secondary text |
| `ink-3` | `#8A9184` | faint: help text, disabled |
| `rule` | `#C2C4B6` | hairlines and field outlines |
| `rule-2` | `#9CA091` | rules that mean "section", and the masthead's double rule |
| `stamp` | `#A83A1B` | vermilion stamp: sends a transaction, refusal, stop, errors |
| `seal` | `#2E5B44` | what finished cleanly |

Nothing else carries colour. Colour means state, never decoration — kept from the
old design because it was the right rule.

The 16 ANSI colours are re-inked for paper (they arrive from chalk tuned for a dark
terminal, which would be unreadable here): red→`stamp`, green→a lighter seal,
yellow→ochre, blue→indigo, magenta→plum, cyan→teal, white→ink. Bright variants are
the darker, heavier ink; dim variants lighter. Same mapping table, new values.

### Type

| Role | Face | Why |
|---|---|---|
| Interface, headings, labels | **Archivo** 400/500/600 | an industrial grotesque with tight, hard-edged caps; not the system stack, not Inter |
| Data: flags, commands, log, numbers, keycaps | **IBM Plex Mono** 400/500/600 | designed for technical readout, holds up at 12.5px in long runs |

Both are OFL, vendored as `fonts/*.woff2` (~90 KB total) with their licences beside
them. Two families, clearly distinct, no display face on top.

Scale — 11.5 / 12.5 / 13.5 / 15 / 21 px, line-height 1.45 for text and 1.55 for the
tape, title at 21px/600 with −0.015em tracking. Line length is held under 80
characters by the column widths, not by measurement at runtime.

### Layout

```
┌────────────────────────────────────────────────────────────────────────────┐
│ minter  mint console                         ⌕ Search actions        Ctrl K │ nameplate
├──────────┬───────────┬─────────────┬────────────┬─────────┬────────┬────────┤
│ action   │ chain     │ wallet ▾    │ mode       │ clock   │ run    │ build  │ readouts
│ mints    │ ink-sepol│ 2 unlocked  │ ▲ can spend│ in 4m 3s│ idle   │ v1.6.0 │ (7 cells)
├──────────┼───────────┴─────────────┴────────────┴─────────┴────────┴────────┤
│ Actions  │  Mint                                                      can send │
│ 24       │  Mints                                                          │
│          │  Full selector report for a contract or site, then send.         │
│  Mint  5 │  Details ──────────────────────────────────────────────────────  │
│   Mints  │  Contract or site  required  [0x2291D8128b1A5A4a4F0A9b1…]        │ label · flag ·
│   FCFS   │  Chain   required  --chain   [Ink Sepolia (763373) ▾]            │ value, one
│   …      │  Limits ───────────────────────────────────────────────────────  │ ruled row each
│  Discov 1│  Max price  --max-price  [0.001]                                 │
│   Hot    │                Hard ceiling on what one transaction may spend.    │
│  Health 2│  Timing ───────────────────────────────────────────────────────  │
│   Doctor │  Fire at  --at  [in 30s | 6:00 | 2026-12-24T15:00:00Z]           │
│          │▚▚▚▚▚▚▚▚▚▚▚▚▚▚▚▚▚▚▚▚ hazard, only where money can move ▚▚▚▚▚▚▚▚▚▚▚ │
│          │  wallets 2   ceiling 0.002 ETH   fires in 4m 03s                │ totals, mono
│          │  $ minter --mints 0x2291… --chain ink-sepolia --max-price 0.001  │ argv + copy
│          │  [      hold to run      ⌘↵ ]                                   │ the press
│          │  this run can send a transaction; hold the bar to actuate        │ says the stakes
├──────────┼──────────────────────────────────────────┬──────────────────────┤
│ (rail    │ Output  Table  Runs    ⌕ filter  follow  │  tape head           │
│  contin- │ ────────────────────────────────────────  │  ink, mono,          │
│  ues)    │ mint --mints …                            │  columns never       │
│          │ selectors: 3 found                        │  wrapped             │
│          │ ! no route: --max-price 0.001             │                      │
│          │ 12 lines                                  │  count only          │
└──────────┴──────────────────────────────────────────┴──────────────────────┘
```

Left-aligned everywhere. Rules do the dividing, not cards. A field's row reads
label → flag → value, so the window teaches the CLI as it is used; that is
information, not ornament. The seven readouts at the top are the panel a person
glances at — what the machine is set to, and what it is doing — and two of them are
also handles, because on a real panel the gauge and the switch are the same object.

### Principles

1. **One black object.** The Run bar. Everything else is hairlines, paper and ink.
2. **Rules encode grouping.** A rule is a real section boundary or it is not there.
3. **The tape is paper.** The CLI's output is printed, in the same ink, on the same
   sheet — the window is the record of what happened, not a screen above it.
4. **No decoration that is not state.** No glow, no gradient, no shadow, no
   rounded-card kit, no eyebrow labels, no `·` strings.
5. **Quiet where it is boring.** The index and the tape are dense and repetitive on
   purpose; that density is the interface.
6. **A readout that can be turned is a switch.** Where the state is also something
   you change, the cell is the control — the wallet readout opens the passphrase,
   the run readout carries stop.
7. **Irreversible gets a hold.** Anything that spends is actuated by 400 ms of
   continuous pressure, mouse or keyboard; letting go aborts. Lookups keep the
   click, because ceremony on a read is friction.

## After the first build — self critique

Judged from rendered screenshots at 1440 and 1100 px wide, against the brief:

- **The transcript wrapped and turned to porridge.** Tables the CLI prints with
  aligned columns reflowed into unreadable blocks. Lines are now kept whole
  (`white-space: pre`), so the tape scrolls sideways the way a terminal does — the
  machine's columns are the information.
- **Two black objects competed.** The wallet popover's Unlock button was solid ink,
  like Run. Solid ink now belongs to the Run bar alone; primaries elsewhere are a
  1px ink border with 600 weight.
- **The `can send` badge was a box.** It became plain stamp text — state, not chrome.
- **`⚡` was decoration.** Replaced by a 5px stamp square: same information, no glyph.
- **The palette was loose.** Two-line rows became one line (group, name, summary,
  mark) over a stronger scrim, so a keyboard user can scan eight hits at once.
- **The masthead kept a tagline** ("on-chain, headless") at 11px next to the name —
  removed: a tool whose first output line says what it is does not need a motto.
- **Fields sprawled to 880 px and stopped.** Capped so the docket reads as a column;
  at ≤1280px the console tools wrap rather than being pushed off the edge.
- **Type ran at 12.5 px** in the tape; at 11.5 px with 1.65 leading, roughly twenty
  more columns of a table fit before the scroll, and long runs read more calmly.

Chanel's rule, applied on the last pass: the action icon tile, the send mark and the
status bar were the accessories. The status bar stayed at the time (it was then the
only place the wallet state was always visible — the third pass replaced it with the
readout strip, which says more in less), the tile stayed (it is the only place the
group icon appears), the third was already gone.

## Second pass: the docket commits itself

The first pass made the window look like a document about metal. The second made it
*behave* like one — a docket that totals, times and stamps itself, rather than a form
that happens to be printed on paper.

- **The total line.** Quantity × wallets × the `--max-price` ceiling, over the command
  line, above the press: `6 tokens · 3 wallets · 0.006 ETH · fires in 4m 12s`. This is
  the one piece of arithmetic a minting tool owes its operator before they spend
  anything. It mirrors `src/price-protection.ts` exactly and is tested against it
  spec-for-spec; unknowable cells are omitted, never filled with a guess.
- **The clock.** A fire time becomes a countdown with a hairline of elapsed wait,
  `due` in stamp red when it arrives, `fired` once the run it described is over.
- **The stamp.** Every finished run gets `exit 0, 12.4s` ruled across the tape where
  it ended — the record showing it was checked, which is what a stamp is for.
- **The transcript became navigable.** Addresses and hashes are click-to-copy (they
  are the content of a mint log), the filter reports `4 of 12 lines`, and scrolling
  up offers `jump to latest` instead of either yanking the view or silently dropping
  the follow.
- **A real bug, found by looking:** the Run bar's label was invisible — `.btn.primary`
  (two classes) outranked `.run` (one) on `color`, painting ink text on an ink bar.
  The bar is its own control now (`.btn.run`), and a test asserts no `.btn.run` rule
  sets a background without stating its colour, because a blank label on the one
  control that spends money is the worst possible CSS bug to ship quietly.

## Third pass: the instrument

The docket read as a document about a machine. The third pass makes it *be* the
machine's face: nothing on the sheet that a careful operator would not want engraved
on the panel.

- **A nameplate, not a masthead.** `minter` in Archivo 700 with `mint console`
  beside it in mono, a rule, then the search field pushed to the far edge. The old
  masthead was a page header; this is the plate riveted to the casing.
- **Seven readouts replace the status bar.** `action · chain · wallet · mode · clock
  · run · build`, label over value, hairline between, permanently visible: what the
  machine is set to, in one line, without reading a sentence. The footer status bar
  is gone — it was a paragraph with a version number in it, and it could disagree
  with the state above it. There is now exactly one place each fact may live.
- **Two of the readouts are handles.** The wallet cell opens the passphrase panel —
  and the panel opens *under the cell*, not in a corner — because a gauge you can
  turn is a switch. The run cell carries `stop` while a child is live. Facts you
  cannot act on are labels; facts you can act on are controls.
- **The spec sheet.** One field per ruled row: `name  required  --flag` in the
  margin, the control on the value side, help text under it, error text in its
  place. No two-up cards, no rounded inputs floating in whitespace. `required` is
  the word, not an asterisk with no legend.
- **Machine switches, not checkboxes.** The track is 30 × 16 px with a knob that
  travels 14 px; black when on, paper with an ink-3 knob when off. Position, not
  colour, is the state — the switch is legible in greyscale.
- **Hazard tape only where money can move.** A 45° stamp stripe sits at the top of
  the commit panel *only* for actions that can send, and the `mode` readout says
  `▲ can spend` in the same place. The glyph and the words travel with the colour,
  always.
- **The press is held, not clicked.** Irreversible work takes 400 ms of continuous
  pressure: the bar fills from the left in stamp while you hold, the label changes
  from `hold to run` to `keep holding`, and releasing early cancels with nothing
  sent. Read-only actions keep the ordinary click. The line under it says which
  case you are in (`this run can send a transaction; hold the bar to actuate` /
  `read-only, nothing is signed` / `a child process is live; stop it from the run
  readout`), so the mechanics are never a surprise.
- **The press panel is fixed to the bottom of the sheet.** The terms scroll under
  it and the readout strip stays put; a paper apron covers the sheet edge so no
  half-cut row shows above the rule.

### Bugs this pass found, by looking

- **Boot deleted the press's label.** `boot()` still rewrote the whole Run button
  with `innerHTML` to localise its keycap, which threw away the `.run-fill` and
  `#run-label` nodes that `refresh()` writes to: six `Cannot set properties of null`
  errors and a press with no state copy. The keycap is now set on the keycap, and
  a test asserts every id `app.js` names exists in the markup — the class of bug a
  missing-node runtime error is, and nothing was catching it.
- **`.hazard` was two things.** The tape and the readout state shared a class name,
  so `▲ can spend` painted itself as diagonal stripes. The tape is `.hazard-tape`
  now; the state class is free to mean state.
- **The window's contrast guard caught its own gap.** The hold-fill paints a
  background and carries no text, so the guard now exempts exactly one rule — by
  selector and by the markup it paints — instead of being loosened; and the two
  hover states that repaint the bar had to state their colour like every other.

## Fourth pass: the frame you can move

The window is a workspace now, not a fixed picture of one. Every vertical segment can
be resized, and everything that depends on a width had to learn to live in a pane
rather than a window.

- **Two grab strips, 7 px wide around a hairline.** Drag to resize, or focus one and
  use `←`/`→` (`Shift` for a long step, `Home`/`End` for the extremes); double-click
  or `Enter` puts both panes back. Each is a real `separator` in the tab order with
  `aria-valuenow`, because a control you cannot reach by keyboard is not a control.
- **The rail remembers pixels; the console remembers its share.** A list is a fixed
  thing, so its width is pixels. The transcript is a proportion of the frame, so
  narrowing the window narrows it with the window instead of eating the sheet. A
  saved width is clamped on the way in — a layout chosen on a 4K screen must not make
  a 900 px window unusable — and the intent is stored separately from what the clamp
  allowed, so shrinking the window never quietly rewrites what you chose.
- **The sheet adapts to its pane, not to the window.** Dragging the console wide is a
  change no media query can see, so the form is a container query: under 500 px of
  sheet the spec rows stack (term above value), help and error text go full width
  instead of sitting in a 200 px column, and the `can send` mark drops under the
  summary.
- **The press panel is part of the frame.** The terms scroll in their own box that
  ends at the panel's rule, on a surface of their own (`paper-2`), so the one control
  that spends money is always in the same place and never floats over a half-hidden
  row.

### What the audit found

- **The window's own small type failed contrast.** `--ink-3` measured **2.66:1** on
  the paper, and it carried the flags, the readout keys, the help text and the
  console's line count. It is now `#616958` at **4.68:1**, `--paper-2` was lifted so
  the same ink clears 4.5:1 on the strip, and a test computes the ratios from the
  tokens so this cannot drift back.
- **A media query silently disabled both splitters.** The `max-width: 1280px` block
  restated `grid-template-columns`, which outranks the custom properties the
  splitters write: dragging did nothing below 1280 px. It now sets the defaults only.
- **The console's tabs were three buttons that looked like tabs.** They are a
  `tablist` with `aria-selected`, the rail's current action says `aria-current`, and
  the toast stack is a polite live region — a refusal is now spoken, not just
  printed.
- **The palette leaked Tab.** It is modal, so Tab now cycles inside it and focus
  returns to whatever opened it. The wallet popover closes when you click away and
  hands focus back to its readout.
- **Click-to-copy tokens at the right edge were cut in half** by the transcript's
  scroll edge — the token you most want to click. The transcript has padding now.
- **A six-column table squeezed into a narrow console** produced clipped headers
  (`buck`, `seac`). Tables keep their columns (`min-width: max-content`), scroll
  sideways, and pin the first column so a row's identity never scrolls away.

## Fifth pass: the wallet is reached for, not waited on

The report was one line long and it was a design failure, not a bug in one branch:

```
Passphrase for wallets.json: Input closed — aborting. Nothing was sent.
```

A windowed run of `hot` ranked the contracts, printed the table, reached for the
wallet — and died asking a closed stdin for a passphrase. The work was already
done and visible; it was thrown away at the last question. Three things had to be
true at once for that: the child had no stdin, the loader prompted anyway, and the
action was registered as read-only so the window never handed it a passphrase.

**The rule now.** A run does its reading first and reaches for a wallet when it
needs one. If the wallet is locked, that is an outcome: the output stands, one line
names the fix, the command exits 3, and the window asks for the passphrase itself —
after the run, where there is someone to answer. Nothing dies on a closed stdin;
no feature prompts a process that cannot hear it.

What that changed, in order of how much it was hiding:

- **`hot` was not marked as a spend.** `--target` mints the rows you name, but the
  registry called the action read-only: no held press, no warning, and — the part
  that caused the abort — no `WALLETS_PASSPHRASE` handed to the child, so even an
  unlocked window would have hit the prompt. It is `canSend` + `needsWalletPass`
  with the `--yes` field, and `--site-plan` is marked for reading the wallet
  without sending.
- **`promptWalletPassphrase()` asked with no terminal.** It now checks
  `promptsAvailable()` and returns; the loaders that follow say "the file is
  encrypted", name the fix, and stop with exit 3 (`src/wallet-gate.ts`). The exit
  code is the whole mechanism: it is how the window tells "stopped at the gate"
  from "refused".
- **The same trap in eight other places.** `snipe`, `wallet-pick` (and through it
  `token-buy`, `token-ape`, `lp-create`, `lp-fund`, `lp-supply`, `lp-v4`),
  `mints`, `mint-inspect`, `site-plan`, `fcfs` and `wallet encrypt|decrypt` all
  reach a prompt. Every one now answers "can anyone hear me?" first and takes a
  named, non-fatal route; `--wallets` indices keep meaning the same wallet, because
  a locked file loads nothing rather than loading something else.
- **The window's own honesty.** With no passphrase held, the note under the press
  reads *"can spend, wallet locked — the run does its reading first, then asks for
  the key"*, and the warning strip says it before the hold. A run that ends at the
  gate opens the passphrase popover with the run's output still on screen; on
  unlock the cursor goes to the bar and nothing starts by itself. The press panel
  still decides when a transaction happens, and only the press.

The design intent is unchanged: colour is state, the ink is the interface, and the
sentence case reads like a docket. Only the order of operations changed — ask the
question when it is the next thing that matters, not before the work is done.
