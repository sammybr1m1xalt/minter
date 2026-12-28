# The window (`npm run app`)

`npm run app` opens **minter** as a desktop application: its own window, action list
on the left, the form in the middle, a live console on the right.

![The minter window](img/gui-window.png)

```bash
npm install          # one extra devDependency: electron
npm run app
```

It is a **driver over the CLI**, not a second implementation. Pressing *Run* builds
argv with the same `buildArgv` the tests already pin and spawns the same
`dist/index.js` a terminal would. So every refusal the CLI makes is still made here:

- `--max-price` is still the ceiling, and a missing ceiling still refuses.
- The contract screen still runs before anything is signed.
- `unknown ≠ zero`: an unreadable price, balance or gas estimate is still a refusal.
- The third-party auth-gate scan still runs first on `--mints`.
- A blank required field is refused before a child process exists.

## What is on screen

| Region | What it does |
|---|---|
| **Left** | Every action, grouped with a count per group. `⌘K` / `Ctrl K` opens a command palette over the same list. A ⚡ marks the actions that can send. |
| **Middle** | The form for the selected action — labels, help text, required markers, conditional fields, select options and validation, all generated from the action registry. Fields are grouped into **Details / Limits / Timing**, with the rare ones folded under **More options**. Under it: the exact command line, and **Run**. Nothing runs on its own. |
| **Right** | The run, live: the child's real output with its colours, a `filter` box, `follow`, `copy`, and a **Table** view that turns `--selectors` / `--lp-inspect` output into columns (and widens itself to make room). **Runs** lists past jobs; click one to replay it. |

![A run in progress](img/gui-run.png)

Keyboard: `⌘K` search, `⌘↵` run, `↑↓↵` inside the palette, `Esc` closes the palette
and the wallet popover.

**Refusal is a visible state, not a silence.** The action's ⚡/`can send` badge says
what the button will do before you press it; a run that warns about sending shows the
warning in the bar under the form *and* in a toast; a field that is wrong turns red with
the reason under it the moment you press **Run** — and if the bad field is inside the
folded **More options**, that section reopens so the reason is never hidden. **Run** is
never a dead grey button: pressing it is always how you find out what is missing.

## The wallet passphrase

Click the wallet chip. The passphrase is **checked against the wallet file before it
is kept** — the file the CLI would actually read (`WALLETS_FILE` or `wallets.json`):

| What is on disk | What the chip says |
|---|---|
| encrypted, and the passphrase opens it | `wallet: unlocked · 2` |
| encrypted, wrong passphrase | refused, with the reason — nothing is stored |
| no wallet file | says so: keys would have to come from the environment |
| unencrypted | says no passphrase is needed |
| unreadable / unsupported version | says why |

A held passphrase lives **in the main process's memory** and is handed to the child as
`WALLETS_PASSPHRASE` for the length of a run — never argv (which `ps` shows), never a
log line, never a response. `Forget` drops it, and so does quitting.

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
SHOT_SCENARIO=run SHOT_OUT=docs/img/gui-run.png npm run gui:shot:headless
```

`npm run gui:shot` captures the window to `shot.png` — useful on a headless box
(`xvfb-run -a npm run gui:shot`) where "it compiles" is not the same as "it renders".

## When there is no window: `--gui`

Over SSH, in a container, or on a machine without a display, the same registry drives a
shell menu:

```bash
npm start -- --gui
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

## Typography and colour without a network

The window loads **no fonts, no images, no CDN**: the in-window look is a system font
stack, inline SVG for every icon and gradient, and CSS classes for ANSI colour, so the
same bytes work offline and under the strict CSP. Cyan is "you can act here", amber is
reserved for "this can send", green/red only ever mean finished/refused.

## What it does not do

- It does not decide anything for you: no default `--yes`, no auto-selected rows, no
  guessed price. Every run is confirmed by a button you pressed.
- It does not store history, sessions or passphrases across restarts.
- It does not handle third-party sign-in. If a site gates its mint behind X (Twitter)
  or a CAPTCHA, the auth-gate scan still refuses; completing that gate stays a manual
  browser step, exactly as with the CLI.
