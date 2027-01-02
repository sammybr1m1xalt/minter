# The window (`npm run app`)

`npm run app` opens **minter** as a desktop application: its own window, action list
on the left, the form in the middle, a live console on the right.

![The minter window](img/gui-window.png)

```bash
npm run setup:window     # dependencies, Electron, and what the window still needs
npm start -- --gui       # open the window (same thing as `npm run app`)
```

## One command, first time

`minter --gui` provisions itself. If the window cannot open because something is
missing or stale on this machine, it installs it and compiles it — once, in the
open, before it plans the launch:

| what it finds | what it does |
|---|---|
| `node_modules` missing, or Electron not installed | `npm install --include=dev` |
| `dist/index.js` missing, or older than `src/` | `npm run build` |
| `dist/gui/app/main.js` missing, or older than `src/` | `npm run build:app` |

then it opens the window. What you see on a first run is one line of why, npm's own
output, and `window ready`. A rebuild is never attempted on a timestamp it cannot
trust: sources must be more than two seconds newer than the build, so a build that
just finished is not rebuilt on the next launch.

Two cases it handles differently, both on purpose:

- **A read-only copy** (a system-wide `npm i -g minter`, a root-owned checkout, a
  Nix store) cannot be compiled into. If it only lacks the engine, Electron is
  installed **machine-wide** (`npm install -g electron@<the range package.json
  asks for>`); if its build is stale, it says so with the exact command instead of
  failing halfway through a compile it was never going to be allowed to finish.
- **A packaged build** ships its own `dist/` and no `src/`. It has nothing to
  install and nothing to compile, so it does nothing — or, if its compiled window
  is missing entirely, it says the package is incomplete rather than trying to
  build one.

`MINTER_GUI_NO_PROVISION=1` switches the whole thing off, for a machine where
somebody else manages the build (a package manager, a CI image, a read-only mount).
`npm start -- --gui` keeps its own `scripts/start.cjs` preflight — install what is
missing, compile what is missing — and the two agree: by the time the CLI runs,
there is usually nothing left for it to do. `MINTER_SKIP_AUTOBUILD=1` turns off
that older shim as before.

### Keeping it current: `--update`

The provisioning above fixes a *broken* build. `--update` fixes an *old* one: it
fast-forwards the checkout to the branch it tracks, then rebuilds. After a pull it
knows exactly which files moved, so it recompiles only the half they belong to — a
one-line CLI fix does not recompile the window. When there is nothing to pull it
falls back to the same staleness plan `--gui` provisions with.

It updates the checkout the binary belongs to, or — when the binary lives elsewhere
(a machine-wide install, `npm link`) — the checkout you are standing in. The first
line of its output prints which directory it is acting on.

```bash
npm start -- --update          # pull, then rebuild what changed
npm start -- --update --check  # are we behind? change nothing
```

The window has the same action under **Health → Update**, with `check only` as a
tick box. Afterwards, close and reopen the window: the one you have is a process
running the code it started with, and a fresh `dist/` does not refresh it.

If `--update` answers **"Unknown option"**, the `minter` on your `PATH` is an older
copy than the checkout you are pulling into — a machine-wide install, an `npm link`
from another directory, a stale symlink. The refusal now names the version and the
script path it came from; `npm start -- --version` prints the same line on demand.
Run the update from the checkout itself (`npm start -- --update`), and point
`minter` at that checkout if you want the two to stay together.

It will not merge, rebase or stash. A dirty tree (tracked files) stops it with the
file names; a divergence stops it with the two counts and the command to look; a
branch that tracks nothing stops it with `--set-upstream-to`. `--check` fetches,
reports and touches nothing else.

## If the window does not appear

Start here — it is five seconds and it separates "this machine cannot draw a
window" from "minter's window is broken":

```bash
npm run window:doctor
```

It prints the Electron/Chromium version, the session type, `DISPLAY`/Wayland, the
screen size and the GPU, then opens one plain window (no preload, no IPC, no
minter code). If that window appears, Electron and the display are fine and
minter's own output will say what failed; if it does not, the problem is the
session, not the app.

Then get the app's own words:

```bash
npm run window:selftest             # boot the real app, print ✓ or the reason, exit 0/1
MINTER_GUI_DEBUG=1 npm run app      # paths, renderer console, devtools
```

`window:selftest` is the fast one: it starts `dist/gui/app/main.js` exactly as the
app does, waits up to eight seconds, and then either says `window is up` or names
the link that broke — `ready-to-show` never fired, `did-fail-load` with the
failing URL, the preload's error, or the process exiting first. Its exit code is
0 or 1, so it also works in a script.

Since 1.2.3 the main process boots whenever it is the process — it no longer guesses
whether it was "the entry point", which on Electron 45 could be false and skipped
the entire startup in silence. `MINTER_GUI_NO_BOOT=1` is the only thing that stops
it, and it says so when it does.

Since v1.2.1 the window never fails silently: a failure to load, a dead renderer,
a preload that throws, an unhandled rejection in the boot path and a second
instance holding the single-instance lock each print a line saying which, with the
renderer/preload/CLI paths attached.

| Symptom | Cause | Fix |
|---|---|---|
| `npm run window:selftest` says ✓ but `npm run app` shows nothing | the app decided it was not the entry point (fixed in 1.2.3 — it no longer decides) | `npm run app` again; `MINTER_GUI_DEBUG=1` prints the boot decision |
| `another copy is already running (single-instance lock)` | a previous window is still alive | close it, or `pkill -f 'electron .*gui/app/main.js'` |
| nothing at all, and the doctor's window also does not appear | no usable display/compositor (WSL without WSLg, SSH without `-X`, bare container) | `ssh -X`, `xvfb-run -a npm start -- --gui`, or `--menu` |
| window appears but is blank | the renderer failed to load — the terminal now says why | the message names the path |
| `libgtk-3.so.0: cannot open shared object file` | system libraries | `npm run setup:window` prints the command |
| runs as root, or in a container | Chromium's sandbox needs a setuid helper | `MINTER_NO_SANDBOX=1 npm run app` |
| Wayland session that refuses X11 clients | Ozone backend | `MINTER_ELECTRON_ARGS="--ozone-platform=wayland" npm run app` |

`MINTER_ELECTRON_ARGS` is a plain passthrough of extra Electron flags, and
`MINTER_NO_SANDBOX=1` is the only sandbox opt-out — both are explicit, never
guessed.

### Chromium's X11 chatter, and why the terminal stays quiet

On Linux, Electron's X11 backend interns the MIME atoms it needs for
drag-and-drop through `xdg-desktop-portal`, and Chromium logs every one of them at
ERROR level:

```
[67311:1228/223845.688815:ERROR:ui/gfx/x/atom_cache.cc:236] Add application/vnd.portal.filetransfer to kAtomsToCache
[67311:1228/223845.689133:ERROR:ui/gfx/x/atom_cache.cc:236] Add application/vnd.portal.files to kAtomsToCache
```

Nothing is wrong when you see them, and nothing in this repo can stop Chromium
doing it: the atom table is Chromium's, and an app cannot decline to register
atoms it does not own. They reached your shell only because `--gui` hands the
window its own stdio.

So the window's **stderr is piped and filtered by exact shape** on its way past:
those `atom_cache.cc … to kAtomsToCache` lines are dropped, and one line at exit
says how many were set aside. Everything else still prints — a missing library, a
GPU refusal, a renderer crash — because silencing a whole severity level to quiet
two lines is how a real failure ends up invisible. `MINTER_GUI_STDERR=all` turns
the filter off:

```bash
MINTER_GUI_STDERR=all npm start -- --gui
```

## What you need installed

| What | Who needs it | How |
|---|---|---|
| **Node 18+** | everyone | [nodejs.org](https://nodejs.org), or `nvm install 20` |
| npm packages | everyone | `npm run setup` (or `npm install`) |
| a built `dist/` | everyone | `npm run setup` (or `npm run build`) |
| **Electron** — ~100 MB, a devDependency | the window | `npm start -- --gui` installs it on the first window run (or `npm run setup:window` to do just that). Any copy already on the machine is used instead: see below |
| GTK / NSS / GBM libraries (Linux) | the window | the command `npm run setup:window` prints |
| a display (`DISPLAY`, Wayland, or Xvfb) | the window | `ssh -X`, or `xvfb-run -a npm run app` |
| Chrome/Chromium, via `CHROME_PATH` | `--site-plan --browser` only | install Chrome, or `npx playwright install chromium` |

`npm run setup` covers the first three, and `--window` adds the rest:

```bash
npm run setup                        # CLI only: deps + dist/
npm run setup:window                 # …plus Electron and the system libraries
npm run setup:window -- --system     # …and let it prompt for sudo to get them
```

(`npm run setup -- --window` is the same thing; the bare `--` is what stops npm from
eating the flag as a config setting.)

What it does on its own, and what it will not:

- It **installs npm packages itself** — only the ones that are missing — and builds
  `dist/`. Safe to re-run; on a ready machine it is a ~12 ms no-op that prints a summary.
- It installs **OS packages by itself only when it already has the right to**: running
  as root, or with passwordless `sudo`. Otherwise it prints the exact command for your
  distro (`sudo apt-get install -y libgtk-3-0`, `sudo dnf install -y gtk3`,
  `sudo pacman -S gtk3`) and exits non-zero, so a wrapper script stops instead of
  launching into a missing library.
- It **never waits on a password prompt** unless you asked for one with `--system`, and
  it is **not** wired into `npm install` — installing OS packages should never be a
  side effect of installing npm ones.
- `npm run app` runs it first (`--window --auto`), so a first-time runner can go
  straight to `npm run app` and be told what is missing instead of meeting
  `libgtk-3.so.0: cannot open shared object file`. `npm start -- --gui` does not
  install anything: it reports what is missing and opens the menu instead.

On macOS and Windows there are no system libraries to chase; the table's Linux rows
simply do not apply.

It is a **driver over the CLI**, not a second implementation. Pressing *Run* builds
argv with the same `buildArgv` the tests already pin and spawns the same
`dist/index.js` a terminal would. So every refusal the CLI makes is still made here:

- `--max-price` is still the ceiling, and a missing ceiling still refuses.
- The contract screen still runs before anything is signed.
- `unknown ≠ zero`: an unreadable price, balance or gas estimate is still a refusal.
- The third-party auth-gate scan still runs first on `--mints`.
- A blank required field is refused before a child process exists.

## Which Electron it uses

The window runs on whatever Electron the machine already has. In order:

1. **this project's** `node_modules/electron` (the devDependency),
2. a **global** install (`npm i -g electron`, or whatever `npm prefix` points at),
3. a bare **`electron` on `PATH`** — a distro package or a system-wide install.

The first one found wins, and `--gui` says which it used:

```
opening the minter window… (Electron 45.8.2)
opening the minter window… (Electron 41.7.1 from global npm)
```

Versions are not gated. The window's code targets Electron **22 or newer** (that is
where `senderFrame`, `preload-error`, `render-process-gone` and
`setPermissionCheckHandler` all exist); anything older still starts, with a warning
line, because refusing to open a window that might work is worse than opening one
that might not. Newer is fine — 41 and 45 are both tested, and
`MINTER_GUI_DEBUG=1` reports the exact version and paths at boot.

That is also why `package.json` asks for `electron >= 41` rather than one major: a
machine that already has a newer Electron should not be forced into a downgrade.

## Building a single binary

The window is normally started as *two* processes: `npm run app` builds, then
spawns `electron dist/gui/app/main.js`. Packaging collapses that into one
executable:

```bash
npm run package:linux     # or package:mac / package:win / package:current
```

That runs `build` + `build:app` and then
[`@electron/packager`](https://github.com/electron/packager), producing a
self-contained folder:

```
release/minter-linux-x64/
  minter          # the app:  ./minter --gui
  minter-cli      # the CLI:  ./minter-cli mint --chain base …
  resources/app/  # dist/ + the runtime node_modules only
```

What packaging actually buys you:

| | `npm run app` | packaged `./minter --gui` |
|---|---|---|
| processes to reach the window | shell → npm → node → Electron → window | `./minter` → window |
| needs Node installed | yes | no — node and Chromium are inside |
| needs `npm install` / `dist/` | yes | no |
| cold start | ~1–2 s | ~1 s |

What it does not buy you: Electron still initialises Chromium, so the window
takes about a second no matter how it is started. Packaging deletes the
`CLI → spawn electron` hop and the double boot, not the engine. If a
sub-second start is the goal, the honest options are to leave the app running
(the window is cheap once it exists) or to skip Electron entirely — see the note at
the end of this section.

Two entry points are written into the folder on purpose:

- `minter` is the app. It needs a display, for *every* invocation, including
  `--help`, because it is an Electron binary.
- `minter-cli` runs the same binary in node mode (`ELECTRON_RUN_AS_NODE=1`) with
  the bundled CLI, so a machine with the app installed gets the command line
  without installing Node. It still needs the Electron runtime's shared libraries
  (GTK and friends) present — on a bare server use `npx minter` under Node
  instead.

`release/` is gitignored; it is a build artifact, roughly 330 MB (Chromium is
most of it).

What this packaging does **not** solve is a binary that runs on a machine with no
Electron runtime at all, or one a person can download and double-click without a
signing conversation about Chromium. That port — a Tauri v2 shell over a single-file
CLI sidecar, an in-app config editor, and the config ownership rules that go with it
— is planned (not built) in [`binaries/PLAN.md`](../binaries/PLAN.md). `MINTER_PACKAGE_PLATFORM` / `MINTER_PACKAGE_ARCH` override the
target, and the first run for a platform downloads that platform's Electron.

If you are on a desktop that already has Chrome and you want a window with no
Electron in the loop at all, `google-chrome --app=file://…/src/gui/app/renderer/index.html`
draws the same HTML — but that path has no `minter` bridge behind it, so it is a
preview of the UI, not the product.

## The window icon

<img src="../assets/minter-icon.png" alt="The minter app icon" width="96" align="right">

A window icon is not a decoration: the taskbar entry, the alt-tab list, the dock
and a packaged binary's file icon all come from it, and when it is missing Electron
quietly substitutes Chromium's — the app then looks like a browser wearing someone
else's logo.

The brand is drawn as `assets/minter-icon.svg` (the same cube-and-M as
`assets/minter-mark.svg`, redrawn without the glow and hairline detail, because a
16 px icon keeps two shapes and one letter and nothing else). That SVG is the
source; the three files a desktop actually reads are committed next to it:

| file | what reads it | sizes inside |
|---|---|---|
| `assets/minter-icon.png` | Linux, and any fallback | 512 px |
| `assets/minter-icon.ico` | Windows — the exe and the taskbar | 16, 24, 32, 48, 64, 128, 256 |
| `assets/minter-icon.icns` | macOS — the bundle and the dock | 16 → 1024, including the @2x entries |

Regenerate all three after changing the SVG:

```bash
npm run icons
```

That renders each size through the same headless Chromium the screenshots use and
packs the two containers by hand (an `.ico` is a directory of PNGs, an `.icns` is
four-character tags around them) — so no image dependency, no network, and no
platform-specific tooling is needed to change the icon.

Where it is applied: `BrowserWindow({ icon })` for the window on every platform,
`app.dock.setIcon` for the unpackaged macOS case, `app.setName("minter")` so the
desktop and the config directory agree on who this is, `app.setAppUserModelId` so
Windows groups the window with the app instead of beside it, and the packager's
`icon` option so a packaged `./minter` carries the icon on disk as well as in the
window. `npm run window:doctor` prints the three files and their sizes, so a stale
checkout says `ico MISSING — run: npm run icons` instead of showing nothing.

## What is on screen

| Region | What it does |
|---|---|
| **Left** | Every action, grouped with a count per group. `⌘K` / `Ctrl K` opens a command palette over the same list. A ⚡ marks the actions that can send. |
| **Top** | A strip of seven readouts: `action · chain · wallet · mode · clock · run · build`. What the machine is set to and what it is doing, label over value, without reading a sentence. Two of them are also handles — click **wallet** to open the passphrase, and **stop** appears in the **run** cell while a child is live. |
| **Middle** | The form for the selected action — labels, help text, `required`, conditional fields, select options and validation, all generated from the action registry. One field per ruled row: `Contract or site  required  --target` in the margin, the control on the value side. Fields are grouped into **Details / Limits / Timing**, with the rare ones folded under **More options**. Under it the **total line**: how many tokens, across how many wallets, against what ceiling, and how long until it fires. Then the exact command line, then the **press**. Nothing runs on its own. |
| **Right** | The run, live: the child's real output with its colours, a `filter` box that reports how many lines matched, `follow`, `copy`, and a **Table** view that turns `--selectors` / `--lp-inspect` output into columns (and widens itself to make room). Every finished run is **stamped** where it ended (`exit 0, 12.4s`). Addresses and hashes are click-to-copy, and scrolling up out of the newest lines offers a way back rather than moving the view for you. **Runs** lists past jobs; click one to replay it. |

![A finished run](img/gui-run.png)

The **Table** view of the same run — parsed from the raw output, columns taken from
the header line, and it widens itself to make room:

![The Table view of a selector report](img/gui-table.png)

### The ledger: what a run did, after the window is gone

A run lives in the window's memory, and the window closes. Every finished run is
also appended to one line of `runs.jsonl` in the window's own folder
(`MINTER_STATE_DIR`, else Electron's per-app folder, else `~/.minter`), and the
**Runs** pane lists the last twenty of them under *Earlier runs*: when, which
action, how it exited, and — when the run described itself — minted against fleet
size, vouchers refused, and why it stopped.

- **One line per run, JSON, no index.** A person can `tail -f` it; a script can
  `jq` it. Read back is the last N lines, so the history needs no tool of its own.
- **The file cannot grow forever.** Past 256 KB the newest 500 runs are kept and
  the rest dropped — checked with one `stat` per append, rewritten only past the
  mark.
- **A corrupt line cannot invent a run.** Parsing is strict: a half-written or
  hand-edited line is skipped, and the good lines around it still show.
- **A failed write cannot stop a run.** The append returns a boolean, the window
  carries on, and a run is never blocked by its own bookkeeping.
- **No keys, ever.** The record holds the argv, the exit code and counts. The
  passphrase is never in argv and never in this file.

These rows are read-only on purpose: the transcript is gone, so there is nothing to
replay, and a click copies the command line instead of pretending to reopen a run.

### The Fleet view — a run as wallets, not as prose

A challenge run is a fleet: every selected wallet goes `solve → simulate → send →
confirm`, and the wallets move at the same time. Printed, that is interleaved
prose nobody can scan, and the one question that matters — *which wallets have a
token?* — is the hardest to answer. So such a run is shown twice, from the same
data:

- **Output** keeps the human lines, which now arrive on **stderr**;
- **Fleet** is a table built from the run's **JSON event stream** on **stdout**
  (`--events json`, which the window appends for actions that declare
  `events: true` — there is nothing to choose). One row per wallet: state chip,
  `minted/goal`, the token id, the block, and the reason it stopped. The tab
  appears with the first run that can fill it, and the headline answers the whole
  run in a line: `1 mint(s) from 1/2 wallet(s) · 1 voucher(s) refused before
  sending · stopped: sold-out`.

The window never parses a log line to draw that table. A field is a promise; a
sentence is not — rewording a log line would silently blank the panel.

**Preflight, before anything is signed.** On a challenge action the console
toolbar gains **preflight**: it reads the wallets' addresses (never keys — they
stay in the main process), their balances, the fee data and the remaining supply,
and answers one question: *can each wallet pay for its own mint?* It says what it
cannot know: a challenge voucher carries the price and does not exist until the
puzzle is answered, so an unpriced run makes **no** funding claim rather than
guessing, and an unreadable balance is a warning, never a pass.

**Every pane resizes.** Drag the hairline strip between the action list and the sheet,
or between the sheet and the console — or focus it with `Tab` and use `←`/`→`
(`Shift` for a long step, `Home`/`End` for the extremes). Double-click a strip (or
press `Enter` on it) to put both panes back. The action list remembers its width in
pixels, the console remembers its share of the window, and both are clamped so no
drag can crush the sheet to nothing; the widths are remembered between launches.

The sheet adapts to whatever width it has: drag the console wide and the form stacks
its terms above their values rather than squeezing inputs into a column.

Keyboard: `⌘K` search, `⌘↵` hold-to-run, `↑↓↵` inside the palette, `←→` on a pane
divider to resize, `Esc` closes the palette and the wallet popover.

**The press is held, not clicked.** An action that can send a transaction is
actuated by holding the bar for 400 ms — it fills from the left, the label changes
from `hold to run` to `keep holding`, and letting go early sends nothing. The bar
only offers the hold when the action can actually spend; read-only actions keep the
ordinary click, and while a job is live the bar reads `running` and the `stop` control
sits in the `run` readout. The line under the bar always says which case you are in.

**The total line is the point of the window.** Quantity × wallets × the
`--max-price` ceiling gives the run's worst case before you press anything:
`6 tokens · 3 wallets · 0.006 ETH (0.001 ETH/unit) · fires in 4m 12s`. The price
rules are a mirror of `src/price-protection.ts` and a test runs both side by side
over the same specs, because a window that quietly disagrees with the CLI about a
spend cap is worse than one that shows nothing. Where a number cannot be worked out
(unreadable spec, unknown wallet count) the cell is omitted rather than guessed at.

**The clock is visible.** A `--at` value turns into a countdown with a hairline
showing how much of the wait is spent; when it arrives it says `due` in stamp red,
and once the run it described is over it says `fired` instead of ticking on. "When
open" says so, and claims no clock.

**Refusal is a visible state, not a silence.** The action's ⚡/`can send` badge says
what the button will do before you press it; a run that warns about sending shows the
warning in the bar under the form *and* in a toast; a field that is wrong turns red with
the reason under it the moment you press **Run** — and if the bad field is inside the
folded **More options**, that section reopens so the reason is never hidden. **Run** is
never a dead grey button: pressing it is always how you find out what is missing.

### The report is the picker — there is no `--target` to type

The TUI prints the `--hot` table and then offers a numbered menu: *"Target which
contracts?"* answered with `1,3` / `1-3` / `all` / blank. In a pipe the child cannot
ask, so it prints the table and refuses with `❌ No TTY: pass --target <rank> … Nothing
was sent.` The window is not a pipe, so the report itself is the menu:

![Reported contracts, with ranks 1 and 3 armed](img/gui-report.png)

- The picker is the default path. It appears at the end of **Details** for any action
  whose `--target` takes ranks, in the order the run printed the rows, with the same
  short address, name, minters, cost and cap. Rows are read back out of the transcript;
  they are never re-derived from a second scan, so a price that moved between the report
  and the mint cannot silently change which contract you are aiming at.
- Ticking writes the flag for you: two ticks become `--target 1,3` in the command line
  under the form. **all** arms every row (`--target all`), **none** clears them. The raw
  rank field is still there for `1-3` and other things worth typing — it is an override,
  not the way in.
- The ranks are the run's, numbered across every chain, exactly as the TUI menu numbers
  them (`flat` in `src/hot-cli.ts`). `--chain xlayer --chains ethereum --top 2` prints
  two tables and offers four rows: `01 02` under **xlayer (196)**, `03 04` under
  **ethereum (1)**. Reading each table's own numbers instead would have targeted the
  wrong chain's contract — and before this, only the first table was read at all, so
  every chain after the first could not be targeted from the window.
- A run that ranks rows without being told which to target is **not a failure**. The
  child still exits 2 with its no-TTY line (that is what happened), but the window names
  the ending it reached: the console says *"ranked N contracts across … — tick the rows
  in the picker, then press again to target them"*, the strip under the press says the
  same, and the toast reads **awaiting a pick** instead of *refused*.
- For every other action with a contract target the same rows are single-pick: click
  one and the address goes in the field, ready to edit.
- Picking a rank is not a shortcut past the gates. The contract is still shown on the
  pre-send screen for every target, `--yes` is still required, and a locked wallet is
  still asked about after the run, never during it. **A hot contract is not a safety
  signal** — it is a contract other people minted recently, which is exactly the kind
  of thing that also gets drained.

### Every flag the CLI reads has a field

The form is generated from the registry, and the registry is held to the CLI by a
test: it parses each subcommand's own argument loop and fails if the module accepts a
flag the form cannot express. `--reveal-scan` was the first offender found this way —
it reads eighteen flags and the window offered four, so rarity scoring was
terminal-only. It and the rest are now fields:

| Action | Flags that were CLI-only, now in the form |
|---|---|
| `--reveal-scan` | `--rarity`, `--ids`, `--limit`, `--concurrency`, `--pick`, `--listings`, `--verify-ipfs`, `--opensea`, `--no-deep`, `--blocks`, `--slug`, `--gateway`, `--ipfs`, `--rpc` |
| `--snipe` | the same scan set, plus `--token-id`, `--count`, `--wallets`, `--rbf`, `--yes` |
| `--mints` | `--abi-contract`, `--abi-from-site`, `--site-auth`, `--site-browser`, `--at-grace`, `--open-timeout`, `--watch-timeout` |
| `--hot` | `--chains`, `--top`, `--wallets`, `--rbf`, `--rpc` |
| `--token-buy` | `--max-price`, `--max-price-impact`, `--min-profit-usd`, `--min-roi`, `--target-roi`, `--min-liquidity-usd`, `--min-volume-usd`, `--max-candle-drop`, `--require-verified`, `--allow-loss`, `--auto-sell`, `--wallets`, `--rbf`, `--rpc` |
| `--volume-sweep` | `--tokens`, `--chains`, `--window`, `--all-windows`, `--min-volume-usd`, `--native-usd`, `--min-volume-mcap-pct`, `--max-liquidity-mcap-pct`, `--source`, `--rpc` |
| `--lp-inspect` | `--position-usd`, `--price-move`, `--scan-blocks`, `--rpc` |
| `--lp-create` / `--lp-supply` | `--amount1`, `--pair-token`, `--price`, `--fee`, `--tick-spacing`, `--tick-lower`, `--tick-upper`, `--pool`, `--pool-id`, `--hooks`, `--allow-hooks`, `--slippage-bps`, `--deadline-sec`, `--dex`, `--npm`, `--router`, `--factory`, `--quote-from`, `--fund-from-gas`, `--fund-native`, `--gas-reserve`, `--scan-blocks`, `--allow-quote-disagreement`, `--allow-target-pool-buy`, `--wallets`, `--rbf`, `--rpc` |
| `--selectors`, `--site-plan`, `--scan`, `--auth-scan`, `--tokens-hot`, `--confirm` | `--abi-contract`, `--max-price`, `--dry-run`, `--wallets`, `--yes`, `--timeout`, `--no-bundles`, `--json`, `--chains`, `--max-price-impact`, `--no-enrich`, `--top`, `--rbf`, `--all`, `--log`, `--budget`, `--rpc` |

The knobs that only mean something inside a rarity run (`--limit`, `--concurrency`,
`--pick`, `--listings`, `--verify-ipfs`) appear once **Score rarity** is on, so an
off switch does not leave five dead rows behind.

![Reveal scan with rarity scoring](img/gui-reveal.png)

The exception list is short and every entry is a reason: `--help` (the CLI prints its
own usage), the alternate spellings that duplicate a field already there (`--amount`
for `--quantity`, `--targets` for `--target`, `--read-only` for `--no-buy`,
`--max-liq-mcap` for `--max-liquidity-mcap-pct`, `--file` for `--log`), and
`--etherscan-key`, which is a key: it belongs in the environment, not in argv, where
`ps` would show it.

Holding the form to the CLI also turned up a classification bug rather than a missing
field: **`--snipe` buys** — `executeBatchListingBuy` is reached from both its batch and
its `--token-id` form — but it was registered as a read-only action, so the window
never held the press, never passed the wallet passphrase, and never offered `--yes`.
It is now marked `canSend` and `needsWalletPass` like `--hot --target` before it.

### A chain is never assumed

The **Chain** field starts on `choose a chain…` and the form will not run until one
is picked. There is no default in the window and none in the CLI behind it: a
wallet file holds keys that work on every supported network, so nothing about a
key says which chain a mint belongs on. When the field is left blank the run
stops and lists the chains instead of choosing one.

Some actions can take the chain from the target itself — an OpenSea link, a
listing, `0xabc… on base` — and then the field may be left empty. Anything else
asks.

## The wallet passphrase

Click the **wallet** readout in the strip (the panel opens under it). The passphrase
is **checked against the wallet file before it is kept** — the file the CLI would actually read (`WALLETS_FILE` or `wallets.json`):

| What is on disk | What the readout says |
|---|---|
| encrypted, and the passphrase opens it | `2 unlocked` (seal green) |
| encrypted, wrong passphrase | refused, with the reason — nothing is stored |
| no wallet file | says so: keys would have to come from the environment |
| unencrypted | says no passphrase is needed |
| unreadable / unsupported version | says why |

![The passphrase panel, with the wallet file locked](img/gui-wallet.png)

A held passphrase lives **in the main process's memory** and is handed to the child as
`WALLETS_PASSPHRASE` for the length of a run — never argv (which `ps` shows), never a
log line, never a response. `Forget` drops it, and so does quitting.

### A locked wallet is asked about after the run, never during it

A child of the window has **no stdin**: the app has no terminal to give it, and a child
sharing the window's would swallow keystrokes meant for the page. So a child that stops
to ask a question cannot be answered — it would print the prompt, see the EOF, and die
mid-run. The rule that follows is simple: **the run reads first and reaches for the
wallet when it needs one**, and if the wallet is locked it says so and stops with exit
**3** rather than prompting.

What that looks like in the window:

1. the ranking / selector report / listing prices are printed in full — the run's work
   is not wasted;
2. the run ends with `wallet locked`, and a passphrase prompt opens **in the console
   pane**, directly under that output (the note under the press says so too);
3. type the passphrase there; it is checked against the wallet file before it is
   kept. A wrong passphrase is refused inline with no re-run; a verified one closes
   the prompt and **re-runs the same action** with `WALLETS_PASSPHRASE` passed to
   the child. Cancel or `Esc` leaves the output and the bar ready instead.
   The wallet readout's popover still works for volunteering the passphrase before
   a run.

Every refusal that happens **at the wallet** carries that code — not just the ones the
loaders report — because the window has no other way to know that this particular
failure is the one with a fix it can offer. A run that stops for an unrelated reason
(a target that is not a Scatter slug, no metadata to score, a flag it cannot pair) keeps
its own code and gets no passphrase panel, since unlocking would not have helped.

### Why the terminal asks first and the window asks after

The TUI can: it owns a terminal, so a hidden prompt can be read and the keys are in hand
before anything is planned. The window cannot — so it asks at the two moments where the
answer is actually needed: **when you volunteer it** (click the wallet readout, checked
against the file immediately) and **when a run stops for it** (exit 3, the console's
passphrase prompt opens itself with focus in the field). It deliberately does not ask
before the press: most runs never reach a transaction, and a passphrase demanded up front
for a report-only action is a question with no consequence.

The strip says it before you press, too: with no passphrase held, a spend-capable action
reads *"can spend, wallet locked — the run does its reading first, then asks for the key"*,
and the warnings under the form repeat it. The registry marks every action that can reach
a transaction (`--hot --target`, `--mints`, `--fcfs`, `--scatter`, `--token-buy`,
`--tokens-hot`) as both `canSend` and `needsWalletPass`; `--site-plan` needs the wallet
without sending, and says so.

## Why the window is shaped this way

- **No HTTP server, no port, no token.** The renderer is local files; the only way it
  can reach the CLI is the preload bridge (`src/gui/app/preload.js`), which exposes a
  handful of named calls and nothing else. There is no URL to leak and no origin check
  to get wrong.
- **contextIsolation on, nodeIntegration off, sandbox on**, window-open denied and
  navigation blocked. A strict CSP forbids inline script, so a string that reaches the
  page cannot become code.
- **The window cannot invent a flag.** It sends an action id and field values; the main
  process builds argv from the registry.
- **Colour works because it is asked for.** chalk turns colour off when stdout is a
  pipe, so children get `FORCE_COLOR=1` and the console pane parses ANSI onto classes.

## Looking at it without running it

```bash
npm run gui:preview     # writes gui-preview.html
```

That file inlines the same CSS and JS the window loads and stubs the bridge with fake
output, so the interface can be opened in any browser (or sent to someone) without
Electron. Only the bridge is fake; the layout is the real one.

The screenshots in this document are made the same way, because Electron cannot start on
a box without GTK:

```bash
npm run gui:shot:headless                      # -> shot-form.png
SHOT_SCENARIO=run SHOT_END=0 SHOT_OUT=docs/img/gui-run.png npm run gui:shot:headless
```

Every image in this document is one of those runs, and this is the list — a
screenshot is a claim about the build, so `docs/img` is regenerated from the
current one rather than kept from whenever it was drawn:

| Image | How it is made |
|---|---|
| `gui-window.png` | `SHOT_SCENARIO=window SHOT_HEIGHT=1000` — the window at rest |
| `gui-run.png` | `SHOT_SCENARIO=run SHOT_HEIGHT=1000 SHOT_END=0` — a finished Mints run |
| `gui-table.png` | `SHOT_SCENARIO=table SHOT_HEIGHT=1000 SHOT_END=0` — the same run, Table view |
| `gui-wallet.png` | `SHOT_SCENARIO=wallet-locked SHOT_HEIGHT=940` — the passphrase panel, wallet locked |
| `gui-report.png` | a report turned into a picker: `SHOT_SCENARIO=report-pick PICK_STOP=hot SHOT_HEIGHT=1000` — ranks 1 and 3 armed from a captured `--hot` run |
| `gui-reveal.png` | `--reveal-scan` with **Score rarity** ticked and **More options** open: `SHOT_SCENARIO=window SHOT_HEIGHT=980` plus `SHOT_EVAL` clicking that action, its rarity switch and the options toggle |

The after-run console passphrase prompt can be captured with
`SHOT_SCENARIO=wallet-ask SHOT_HEIGHT=1000 npm run gui:shot:headless`.

`npm run gui:shot` captures the window to `shot.png` — useful on a headless box
(`xvfb-run -a npm run gui:shot`) where "it compiles" is not the same as "it renders".

When even `xvfb-run` has no GTK to talk to, browser mode is the real window: `npm run
gui:web` serves the same renderer with the same driver and the same CLI child, and
`node scripts/shot-web.cjs <the url it printed>` photographs it after running a report
and arming two ranks. It stubs nothing, so it is the honest version of the picture
above. It is also how the browser-mode bug below was found: the driver used to spawn
`process.argv[1]` — `scripts/gui-web.cjs` — so every press re-ran the web server
instead of `minter`. A test now refuses that: `app:identity` has to report a path
ending in `index.js`.

`--gui` is the window from the CLI. It decides at run time whether this machine can
open one, and falls back to the shell menu (below) rather than dead-ending:

| What is missing | What `--gui` says | Fix |
|---|---|---|
| Electron | "Electron is not installed, so there is no window to open." | `npm run setup:window` |
| the compiled window | "The window has not been built yet." | `npm run build:app` |
| a display (Linux) | "No display in this session…" | `ssh -X`, or `xvfb-run -a npm start -- --gui` |

## When there is no window: `--menu`

Over SSH, in a container, or on a machine without a display, the same registry drives a
shell menu:

```bash
npm start -- --menu
```

```
  Mint
    1) Mints — inspect selectors, then fire ⚡
  …
  › pick a number, type to filter, or q to quit: auth
```

One question per field, the exact argv printed, then the child spawned with the
terminal attached — so its prompts (including the wallet passphrase) work natively.
It opens no port either. See the menu's own notes in the section above; the rules are
identical because both faces read `src/gui/actions.ts`.

## Repair: what `--update` fixes, and what only you can

`--update` pulls, rebuilds what moved, and then checks the machine underneath the
build — because "the code is current" and "my install works" are different claims,
and only the second one is what anyone wants.

The same checks run in `--doctor`, read-only, with the command beside each line. That
is the division: **`--doctor` says what is wrong, `--update` fixes it.**

| check | what it reads | the repair it runs |
|---|---|---|
| dependencies | `node_modules`, and `package-lock.json` against npm's own `.package-lock.json` | `npm install --include=dev` |
| the compiler | `node_modules/typescript` | `npm install --include=dev` |
| the CLI's build | `dist/index.js`, `dist/update-cli.js`, newest file under `src/` | `npm run build` |
| the window | `dist/gui/app/main.js` and its four copied page files | `npm run build:app` |
| the engine | Electron's package in `node_modules`, its program resolvable | `npm rebuild electron --foreground-scripts` |
| system libraries | `libgtk-3.so.0`, `libnss3.so`, `libX11.so.6` on Linux | prints the `apt-get` line — no repository command installs these |
| a display | `DISPLAY` / `WAYLAND_DISPLAY` | prints `xvfb-run` — nothing can invent a display |

Every command is printed before it runs, so any of them can be typed by hand, and no
fix is attempted twice in a pass: a command that fails twice needs a person, and
looping on it is how a self-healing tool becomes a hang. What survives the pass is
reported with its command and a non-zero exit code, so `--update` can gate a script.

`MINTER_GUI_NO_PROVISION=1` turns the pass read-only: it reports and runs nothing.

## When Electron will not run

The window is a renderer over a driver, and neither needs Electron: `dist/gui/app/web.js`
serves the same interface against the same driver over loopback HTTP. So every way the
engine can fail ends in a window anyway, and `--gui` says why before it switches:

```
  Electron's package is installed, but the program it downloads afterwards never ran
  → npm rebuild electron --foreground-scripts · npm approve-scripts electron · …

  the same window, served locally (no Electron):
  http://127.0.0.1:33023/?t=…
```

Two cases fall back, and they are the two that actually happen:

| what happened | what it looks like | what `--gui` does |
|---|---|---|
| the package is installed, its postinstall never ran (an npm holding install scripts, a proxy that ate the ~100 MB download) | `path.txt` absent, `dist/` empty | prints the repair, opens the browser window |
| the program is there but cannot execute — `libgtk-3.so.0` missing, the wrong architecture, a truncated download | the loader's own error, then a process that is gone | prints the loader error, opens the browser window |

It does **not** fall back when there is no display (a browser window needs one too) or
when the window was never built (the browser mode serves the same `dist/`, so it would
fail the same way). `MINTER_GUI_WEB_TAB=1` leaves it in a normal browser tab instead of
opening an app window.

The repair is still offered rather than hidden: an Electron window is the better
window, and the fallback is there so that not having it is not the same as not having
the tool.

## Design notes

The direction is **a corporate operations console**: the window is a tool on a
desk, not a document on a page. A light canvas, white panes with one border and one
shadow, a single accent for the active thing, and state colour reserved for state.
The full token list lives at the top of `src/gui/app/renderer/app.css`, which is the
only place the look is defined; what it is built on:

- **Four surfaces, one accent.** Canvas `#f4f6f9`, panels `#ffffff`, ink `#0f172a`,
  accent `#1d4ed8`. The accent means *active* and nothing else: the selected action,
  the focused field, the press. Everything else is structure.

- **Three panes, each a surface.** The action list, the work surface and the console
  are bordered cards on the canvas, separated by a resizable gutter rather than by a
  rule drawn through the page. Every pane remembers its width.

- **The readouts are the panel.** Seven cells across the top of the window — action,
  chain, wallet, mode, clock, run, build — each a label over a value, in the order a
  person checks them. Two are controls as well as readouts, because a gauge you can
  turn is a switch; the wallet popover opens under its own cell.

- **The form is a table of attributes.** Label left with the flag it becomes in mono,
  control right, one row each, grouped Details / Limits / Timing with the rare fields
  folded under More options. 26px controls on a 3px rhythm: dense enough that the
  whole docket and the press fit at 1440×1000 without scrolling, which is the size
  the images below are shot at.

- **The press is a hold.** Irreversible work takes continuous pressure — 400 ms, a
  fill from the left, `keep holding` while you keep it. Let go early and nothing
  leaves. Lookups keep the click, because ceremony on a read is friction; the label
  says which it is before you touch it.

- **Money gets a second colour, and a stripe.** Amber hazard tape sits on top of the
  commit panel only for actions that can send, and `mode` reads `▲ can spend` in the
  strip. Colour never travels alone: there is always a glyph or a word with it.

- **The console is a tool, not a transcript.** Tabs are a segmented control
  (Output / Table / Runs), the machine's own voice is set at 11.5px mono on white so
  a 74-column line lands without a horizontal scroll, and ANSI is re-mapped to inks
  that work on a light surface (red→`#b42318`, green→`#067647`, yellow→`#b54708`,
  blue→`#1d4ed8`, magenta→plum, cyan→teal). Lines are never wrapped.

- **State colour is three colours.** Red = this spends, refused or stopped. Green =
  finished cleanly. Amber = a caveat worth reading before the press. Nothing else in
  the window is coloured for emphasis.

- **Two typefaces, both shipped.** Archivo (400–700) for the interface, IBM Plex Mono
  (400–600) for anything a machine said or you could type. Vendored as woff2 in the
  renderer with their OFL licences: no network, and a font that fails to load is a
  design that silently disappears.

- **Every colour is checked, not chosen.** `test/gui-app-assets.test.ts` computes the
  contrast ratio of every ink against every surface and fails below 4.5:1, so the
  palette cannot drift into unreadable with a hand-picked hex.

- **Motion answers an action.** A sweep while a child runs, a 140 ms toast entrance, a
  120 ms control transition. Nothing animates on load, and all of it is off under
  `prefers-reduced-motion: reduce`.

## Type and colour without a network

The window loads **no remote fonts, no images, no CDN**: `default-src 'none'` with
`font-src 'self'`, so the typefaces are shipped as woff2 inside the renderer and
`build:app` copies them along with the markup (`scripts/copy-renderer.cjs`). Icons
are inline SVG in `currentColor`; ANSI colours are CSS classes. Offline and packaged,
the bytes are the same.

## What it does not do

- It does not decide anything for you: no default `--yes`, no auto-selected rows, no
  guessed price. Every run is confirmed by a button you pressed.
- It does not store history, sessions or passphrases across restarts.
- It does not handle third-party sign-in. If a site gates its mint behind X (Twitter)
  or a CAPTCHA, the auth-gate scan still refuses; completing that gate stays a manual
  browser step, exactly as with the CLI.

## Without Electron

The window's shell is Electron; its interface, its driver and every action are not.
`npm run gui:web` serves the same `renderer/` files to your browser and wires
`window.minter` over loopback HTTP instead of IPC, so a machine where Electron cannot
be installed (no display, a package manager that holds install scripts, a container,
an SSH session) still gets the full interface.

It is the same page and the same driver — the eleven bridge methods are pinned to the
preload's by a test — with the differences a browser implies: a tab rather than a
window, a loopback socket rather than an IPC channel, and a token in the URL because
the server has to be able to tell its own page from any other local caller.

When a Chromium-family browser is installed it opens as a **window** — `--app`, own
profile under `~/.minter-window`, no tabs, no address bar — and as a tab otherwise.

The full field, including every other package that creates a window from JavaScript or
TypeScript, is in [the audit](gui-without-electron.md#5-the-whole-field-and-the-filter-that-matters).

## Without Electron, as a real GTK window

`npm run gui:gtk` opens the same interface in a **GTK 4 window rendered by WebKit 2**,
with the driver running in the same process: no Chromium, no HTTP server, no token, no
port. `node-gtk` is the binding, and it is deliberately **not a dependency of this
package** — a native module that needs GTK headers must never be able to stop `npm ci`,
which is exactly what Electron's postinstall did here.

```bash
npm install node-gtk                 # prebuilt for Node 22/24/26
sudo apt install gtk4 gir1.2-webkit-6.0      # Debian/Ubuntu
sudo dnf install gtk4 webkitgtk6.0           # Fedora
sudo pacman -S gtk4 webkitgtk-6.0            # Arch
brew install gtk4 webkitgtk                  # macOS
npm run gui:gtk
```

The transport is WebKit's own: the page calls
`window.webkit.messageHandlers.minter.postMessage(JSON)`, the signal
`script-message-received::minter` answers, and the reply comes back as
`evaluateJavascript("__minterReply(…)")`. The channel table is shared with the Electron
window and the browser server (`src/gui/app/channels.ts`) so the three cannot drift.

Two things to know before choosing it:

- **The engine is WebKit, not Chromium.** The renderer stays as it is — no `:has`, no
  `backdrop-filter`, one `container-type` query, all supported — but it is a different
  renderer and its bugs are its own.
- **node-gtk has an open report of `GApplication` busy-spinning at 100% CPU on Node 26.**
  Check `top` on the first run; if it spins, Node 22/24 LTS is the safe pair.

If the window cannot open, the command says which stage stopped it (`install`, `load`,
`gtk4`, `webkit`, `webkit-version`, `application`, `loop`) and how to fix that stage —
the same discipline as the Electron path, applied before anyone has to guess.
