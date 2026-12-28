# GUI (`--gui`)

`--gui` starts a local web console that drives this CLI. It is **optional**: without
the flag nothing changes, no port is opened, and every existing command, flag and
default behaves exactly as before.

```bash
npm start -- --gui                       # ephemeral port, opens a browser
npm start -- --gui --port 7788 --no-open # fixed port, print the URL only
MINTER_GUI_HOST=0.0.0.0 npm start -- --gui   # container preview (see the warning)
```

On start it prints a URL with a random token:

```
GUI listening on 127.0.0.1:7788
Open: http://127.0.0.1:7788/?token=6f2a…c1
```

Every request — including `/` and `/app.css` — needs that token. Lose the URL, restart
the process; the token is regenerated each time and never written to disk.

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

`src/gui/actions.ts` is data plus one argv builder (`buildArgv`) and
`src/gui/server.ts` is transport; both are covered by tests that assert the
refusals rather than the happy path.

## Output

Runs stream over Server-Sent Events into the console pane; *table view* re-renders
the pipe-separated output of commands like `--selectors` or `--lp-inspect` as a
table. Each job keeps a 4,000-line buffer — when lines are dropped the count is
reported, never silently swallowed. *Runs* lists recent jobs; clicking one replays
its buffered output. *Stop* sends `SIGTERM`, then `SIGKILL` after 3 s.

## The wallet passphrase

This is the one place a passphrase is typed outside the terminal's masked prompt.
**Unlocking is verified, not assumed.** The passphrase is checked against the wallet
file this CLI would actually read (`WALLETS_FILE` or `wallets.json`) before it is
held at all, and the badge says which of these happened:

| What the file is | What happens |
|---|---|
| encrypted, passphrase opens it | held; the badge reads `unlocked wallets.json (2 wallets)` |
| encrypted, passphrase does not open it | **not** held; `wrong passphrase, or the encrypted wallet file is damaged` |
| no file at that path | **not** held; says so — keys must come from the environment, so there is nothing to unlock |
| unencrypted | **not** held; says no passphrase is needed |
| unreadable / unsupported version | **not** held; reports the reason |

A held passphrase is kept **in memory for the life of the server process only**:

- it goes to the child as the environment variable `WALLETS_PASSPHRASE`, the same
  channel `getpass` feeds in a terminal;
- it is **never** put in argv (which `ps` shows to every user on the machine), never
  written to a log, never returned by any API response — `/api/jobs` reports only
  `walletUnlocked: true|false`;
- *Forget* drops it immediately; Ctrl+C and process exit do too.

If you do not enter one, signing commands will try to prompt on stdin. A child of
the GUI has no stdin, so such a run aborts ("Input closed") instead of minting. The
registry warns about this rather than guessing `--yes` for you.

Once held, the passphrase is never a prompt in the child either: the loader prefers
`WALLETS_PASSPHRASE` and `promptWalletPassphrase` no longer asks when that variable is
set, so a GUI-spawned run prints no "Passphrase for …:" line at all.

## What protects the port

| Control | Why |
|---|---|
| Loopback bind by default (`127.0.0.1`) | Not reachable from the network. |
| 24-byte random token, `timingSafeEqual` compare | Nothing answers without it, including static assets. |
| Host-header loopback check | DNS rebinding: `evil.example` resolving to `127.0.0.1` is still a foreign Host. |
| `Origin` must equal `Host` on any non-GET | Blocks a page in another tab from POSTing to `localhost`. |
| No CORS headers, no cookies, `no-store` everywhere | Nothing to replay, nothing ambient to steal. |
| `CSP: default-src 'self'; script-src 'self'; style-src 'self'` | No inline script, so an injected string cannot execute. `frame-ancestors *` is deliberate — it only allows the local preview frame; the token is the actual gate. |
| 256 KB request body cap | A run request is a few hundred bytes. |

Binding off loopback (`MINTER_GUI_HOST=0.0.0.0`, or `--host`) prints a loud warning.
It exists for container previews, where the port is proxied to a browser; anyone who
can reach that port and has the token can drive the CLI. Do not do this on a shared
network.

## What it does not do

- It does not decide anything for you: no auto-selection of rows, no default `--yes`,
  no "smart" price.
- It does not store history, sessions or passphrases across restarts.
- It does not handle third-party sign-in. If a site gates its mint behind X (Twitter)
  or a CAPTCHA, the auth-gate scan still refuses, and completing that gate stays a
  manual browser step — the same rule the CLI follows.
