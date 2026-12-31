# binaries/

Where the shipped artifacts land. **Only `*.md` and `SHA256SUMS.txt` are committed**
(`binaries/*` is gitignored, `!binaries/*.md` brings the plan back) — a 113 MB AppImage
in git would break the 100 MB file limit and bloat every clone. The folder is a drop
point and a download table, not a library.

The port itself: [`PLAN.md`](PLAN.md).

---

## What is in here

| file | size | what it is |
|---|---|---|
| `minter-1.11.0-linux-x64.AppImage` | 113 MB | the GUI app, one file, no install |
| `minter-1.11.0-linux-x64.tar.gz` | 122 MB | the same app as a plain folder, for anyone who would rather not use AppImage |
| `SHA256SUMS.txt` | — | checksums for both |

Built from commit `040ae89` plus the packager fix that follows it, 2026-12-31, on
linux-x64.

### Running it

```bash
chmod +x minter-1.11.0-linux-x64.AppImage
./minter-1.11.0-linux-x64.AppImage
```

- The AppImage's `AppRun` passes `--no-sandbox`: the setuid `chrome-sandbox` cannot
  keep its root bit inside a squashfs mount. This build loads only local files, so the
  trade is reasoned rather than default — but it *is* a trade, and it is stated here
  instead of buried in a flag.
- No FUSE on your machine? `./minter-1.11.0-linux-x64.AppImage --appimage-extract-and-run`
  works, and so does the tarball:
  `tar xzf minter-1.11.0-linux-x64.tar.gz && ./minter-linux-x64/minter --gui`

### Verifying

```bash
sha256sum -c SHA256SUMS.txt
```

---

## The fix this build required

The first bundle built on 2026-12-31 shipped the developer's own state inside the app:

```
resources/app/.env                     ← live OPENSEA_API_KEY
resources/app/.minter-cache/            ← the OpenSea key pool, in plaintext
resources/app/.minter-session/          ← session cookies
resources/app/.minter-logs/             ← 35 KB of run history
```

`scripts/package-app.cjs` ignored `wallets.json`, `test/`, `docs/` — and stopped there.
Nothing above is code; all of it is the operator's. Any bundle built before this fix
should be treated as carrying keys: **rebuild, and rotate anything that was in the
`.env` of a machine that packaged one.**

The list now lives in [`scripts/lib/package-ignore.cjs`](../scripts/lib/package-ignore.cjs)
with the reasons beside it, and `test/package-ignore.test.ts` holds it: eighteen paths
that must be dropped, ten that must be kept, and a check that `.env` goes while
`.env.example` stays. Both artifacts above were built after that test passed.

Consequence worth naming: with the bundled `.env` gone, a binary has no config until
the Phase 0 resolver in the plan lands (`MINTER_HOME`, `$XDG_CONFIG_HOME/minter`, …).
That is the correct behaviour for a distributable — a shipped app must never inherit
its packager's keys — and it is why "one data dir" is step one of the plan rather than
a nicety.

---

## Android

Not buildable here, and not buildable anywhere without a decision first: the engine
needs a Node-shaped runtime, and neither `bun --compile` nor Node SEA targets Android
(bionic, not glibc), the exec-from-data-dir path is W^X-blocked on modern Android, and
`playwright-core` has no mobile story. A Tauri APK is a Rust/Kotlin host plus a WASM or
native engine — a second product, not a port. Details and the three honest options are
in [`PLAN.md`](PLAN.md) §0 and §2.

## How these were built

```bash
npm run build && npm run build:app          # tsc + renderer → dist/
MINTER_PACKAGE_PLATFORM=linux npm run package:current   # → release/minter-linux-x64
# AppDir + appimagetool (userland, no root):
ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 ./appimagetool minter.AppDir minter-1.11.0-linux-x64.AppImage
```

Windows and macOS are not in this folder: packaging for win32 OOM-killed this sandbox
(1.9 GB RAM), and the goal here is Linux plus the Android question. Both belong to the
CI matrix described in `PLAN.md` §9.
