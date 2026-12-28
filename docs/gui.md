# GUI (`--gui`)

`--gui` opens an action menu in your terminal that drives this CLI. It is **optional**:
without the flag nothing changes, and every existing command, flag and default behaves
exactly as before.

```bash
npm start -- --gui
```

```
  minter gui — every action below is the CLI you already have
  Mint
    1) Mints — inspect selectors, then fire ⚡
    …
  Health
    6) Doctor — keys, wallets, RPC and history health
    7) Auth gate scan — can a headless run even finish?

  › pick a number, type to filter, or q to quit: auth
```

It is a terminal UI on purpose: numbered menus, one question per field, no raw-mode
key handling — the same voice as the wizard, and it works identically over SSH and in
any shell. **Nothing listens on a port and nothing is served over the network**, so
there is no token to leak, no origin check to get wrong, and no cross-site request
surface to defend.

## The wallet passphrase

You type it **into the run itself**. Because the child process is spawned with the
terminal attached, the CLI's own masked prompt (`getpass`) handles it — the passphrase
never passes through the menu, is never held by it, and cannot be forgotten or
half-stored. If you would rather not be prompted, export `WALLETS_PASSPHRASE`
(`promptWalletPassphrase` now stays silent when that variable is set) or use a
`wallets.json` that is not encrypted.

If the passphrase is wrong, the run says so and exits; if the wallet file is missing,
the run says that too. Either way the message comes from the code that actually reads
the file, not from a badge in a menu.

## It is a driver, not a second implementation

The GUI contains **no mint logic**. Each screen is a form; pressing *Run* builds argv
and spawns the same entrypoint a terminal would:

```
form { actionId: "mints", values: { target, chain, maxPrice, yes } }
  → argv  --mints 0xabc… --chain base --max-price 0.01 --yes
  → child `node dist/index.js --mints …`
```

Because of that, every safety property of the CLI applies unchanged:

- `--max-price` is still the ceiling, and a missing ceiling still refuses.
- The contract screen still runs before anything is signed.
- `unknown ≠ zero`: an unreadable gas estimate, balance or price is still a refusal
  and never a silent 0.
- The third-party auth-gate scan still runs first on `--mints`, so a site that
  requires an X account is still refused (and now also available on its own as
  `--auth-scan <url>`).
- A blank *required* field throws before anything spawns; empty optional fields are
  omitted entirely, so the CLI sees the invocation a human would have typed.

`src/gui/actions.ts` is data plus one argv builder (`buildArgv`);
`src/gui/tui.ts` is menus and prompts. Both are covered by tests that assert the
refusals rather than the happy path — including a scripted walk through the whole
menu with the I/O injected, so no terminal is needed.

## Output

The run itself writes to your terminal: colours, progress lines, prompts, tables —
all of it, unmodified, because it is the real process on the real stdout. Scrollback,
search and copy are your terminal's. When it exits, the menu tells you the exit code
and how to get back:

```
  command
    minter --mints 0xabc… --chain base --max-price 0.01

  run it? (y/N): y
  …

  ✓ finished cleanly (exit 0).

  press enter to return to the menu
```

Anything that was refused was refused by the CLI, with the CLI's own wording — the
menu only ever passes argv through.

## Limits worth knowing

- **It needs a real terminal.** With a piped stdin `--gui` refuses to start rather
  than asking questions nobody can answer; scripting should use the flags directly.
- **No mouse, no live two-pane view.** Long tables scroll in your terminal instead.
- **It does not decide anything for you**: no default `--yes`, no auto-selected rows,
  no guessed price. Every confirmation defaults to *no*.

## What it does not do

- It does not store history, sessions or passphrases across restarts.
- It does not handle third-party sign-in. If a site gates its mint behind X (Twitter)
  or a CAPTCHA, the auth-gate scan still refuses, and completing that gate stays a
  manual browser step — the same rule the CLI follows.
