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
│ minter   on-chain, headless        ⌕ search actions              wallet  ⏻  │ masthead
├════════════════════════════════════════════════════════════════════════════┤ double rule
│ Actions                                                                    │
│ 24        Mints                                        can send            │ title + summary
│           Inspect selectors, then fire.                                    │
│  Mint     ──────────────────────────────────────────────────────────────   │
│   Mints   Terms                                                            │
│   FCFS      Contract or site  --target   [0x2291…]                          │  label left,
│   Scatter   Chain             --chain    [Ink Sepolia ▾]                    │  flag in mono,
│  Discover ──────────────────────────────────────────────────────────────   │  field right
│   Hot     Limits                                                           │
│             Max price  --max-price  [0.001]                                 │
│  Health   ──────────────────────────────────────────────────────────────   │
│   Doctor  Timing                                                           │
│             Fire at  --at  [in 30s]                                         │
│                                                                            │
│ ┌────────────────────────────────────────────────────────────────────────┐ │
│ │ minter --mints 0x2291… --chain ink-sepolia --max-price 0.001  Copy     │ │ argv, mono
│ ├────────────────────────────────────────────────────────────────────────┤ │
│ │  █ Run                                                             ⌘↵  │ │ the one solid block
│ └────────────────────────────────────────────────────────────────────────┘ │
├──────────────────────────────────────────┬─────────────────────────────────┤
│ (sidebar continues)                      │ Output   Table   Runs   ⌕ ⏎     │ tape head
│                                          │ ─────────────────────────────   │
│                                          │ mint --mints …                  │ ink, mono,
│                                          │ selectors: 3 found              │ transcript
│                                          │ ⚠ no route: --max-price …       │ err: stamp rule
│                                          │ 0x9f… submitted  gas 24 118     │
├──────────────────────────────────────────┴─────────────────────────────────┤
│ wallet locked                                    24 actions      one run at a time  v1.3 │
└────────────────────────────────────────────────────────────────────────────┘
```

Left-aligned everywhere. Rules do the dividing, not cards. A field's row reads
label → flag → value, so the window teaches the CLI as it is used; that is
information, not ornament.

### Principles

1. **One black object.** The Run bar. Everything else is hairlines, paper and ink.
2. **Rules encode grouping.** A rule is a real section boundary or it is not there.
3. **The tape is paper.** The CLI's output is printed, in the same ink, on the same
   sheet — the window is the record of what happened, not a screen above it.
4. **No decoration that is not state.** No glow, no gradient, no shadow, no
   rounded-card kit, no eyebrow labels, no `·` strings.
5. **Quiet where it is boring.** The index and the tape are dense and repetitive on
   purpose; that density is the interface.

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
status bar were the accessories. The status bar stayed (it is the only place the
wallet state is always visible), the tile stayed (it is the only place the group icon
appears), the third was already gone.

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
