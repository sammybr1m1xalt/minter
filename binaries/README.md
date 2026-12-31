# binaries/

Where cross-platform builds of minter are meant to land — one binary per platform,
plus the CLI sidecar they drive.

**Committed here:** this README and [`PLAN.md`](PLAN.md) (the Tauri v2 plan).

**Not committed here:** anything built. `binaries/*` is gitignored except `*.md`, so a
release artifact can sit in this folder without a 300 MB object, a `target/` tree or a
stray `.env` ending up in the repository.

Today the packaged app is produced by `npm run package:*`, which writes an Electron
folder to `release/` (`minter` + `minter-cli`). That is the shipping path until the
plan in this folder is implemented; when `binaries/` becomes primary, `release/` is
retired in the same change rather than left to drift.

- Current packaging: [`docs/gui.md`](../docs/gui.md#building-a-single-binary) and
  `scripts/package-app.cjs`.
- The port: [`PLAN.md`](PLAN.md) — including which half of `dist/` a Tauri webview can
  run as-is (the renderer) and which half needs a Node-shaped runtime (the CLI), and the
  workspace panel that locates, views and edits `.env`, `wallets.json`,
  `.minter-session/`, `.minter-cache/` and `.minter-logs/` from the app.

The engine's file names are Tauri's `externalBin` convention, not taste — and the
engine is an internal part of the app, not a shipped command. What leaves this folder
is a GUI installer per platform; `minter-engine-*` only ever travels inside one:

```
binaries/minter-engine-x86_64-unknown-linux-gnu
binaries/minter-engine-aarch64-apple-darwin
binaries/minter-engine-x86_64-pc-windows-msvc.exe
```
