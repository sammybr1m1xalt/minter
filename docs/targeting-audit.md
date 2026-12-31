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
