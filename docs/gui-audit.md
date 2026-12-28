# The window: an audit

A read-through of every file that makes the desktop window work, what was wrong,
what changed, and what is still a deliberate trade-off. Version 1.2.3.

Files in scope — 3,095 lines:

| File | Lines | Job |
|---|---|---|
| `src/gui/launch.ts` | 122 | decides *how* to start the window, without importing electron |
| `src/gui/app/main.ts` | 298 | the Electron main process: window, IPC, boot, diagnostics |
| `src/gui/app/driver.ts` | 293 | one instance of the app's state; spawns CLI jobs |
| `src/gui/app/preload.ts` | 58 | the whole surface the renderer is allowed to see |
| `src/gui/app/paths.ts` | 37 | where renderer / preload / CLI live |
| `renderer/index.html` | 200 | markup + CSP |
| `renderer/app.js` | 857 | state, painting, keyboard |
| `renderer/view-model.js` | 424 | what to send; pure, tested in Node |
| `renderer/app.css` | 806 | the look; no network, no webfonts |

---

## 1. Why the window never appeared

Three faults, all in the boot path, all silent. Any one of them is enough to give
you `npm run app` → "opening the minter window…" → nothing.

**a. The entry guard could skip the entire boot.** `main.ts` began with

```ts
if (require.main === module) { /* …create the window… */ }
```

so that the screenshot harness could `require()` `createWindow()` without dragging
the app lifecycle in. `require.main === module` is true *only* if the runtime
chose to mark this module as the main one — and on Electron 45 it is false even
when Electron was handed that exact file to run. The block was then skipped: no
window, no error, a process that stayed alive because Electron's event loop was
still running. From the outside that is indistinguishable from a hang.

The first fix added an escape hatch (`MINTER_GUI_ENTRY=1`, set by `--gui` and the
self-test). That was half a fix, and it hid the cause: `npm run app` starts
Electron directly and never set the variable, so the self-test went green while
`npm run app` stayed black. Both are now the same path:

```ts
// The file is the app: it boots. Only an explicit opt-out stops it.
const isEntryPoint = process.env.MINTER_GUI_NO_BOOT !== "1";
```

No inference, so there is nothing left to get wrong — `MINTER_GUI_NO_BOOT=1` is
used only by `scripts/screenshot.cjs`, which wants `createWindow()` without the
lifecycle around it, and it prints a line when it honours it. A test asserts the
source contains no `require.main`/`module.parent` at all.

**b. Renderer path assumed a git checkout.** `RENDERER_DIR` walked
`__dirname/../../../src/gui/app/renderer`, which is right in a checkout and wrong
in anything packaged. It is now `pickRenderer([...])`: the copy next to `main.js`
first (`build:app` puts it there via `scripts/copy-renderer.cjs`), the sources as
a fallback for a checkout that has not built the window yet. A missing
`index.html` in both is reported with the path, not as a blank window.

**c. A stale single-instance lock looked like "nothing happens".** That is now a
printed line naming the fix, and under `MINTER_GUI_SELFTEST=1` it exits 1 instead
of 0.

## 2. Every run spawned a second Electron

Inside the window, `process.execPath` **is** Electron — not `node`. So
`GuiDriver` launching `[execPath, dist/index.js, "mint", …]` did not start a CLI
process: it started a whole second Electron application whose "app" was the CLI,
which then had to initialise Chromium it would never draw, and which does not
exit the way a node process exits. That is the "slow, feels stuck" complaint in
miniapp form, once per run.

Fixed in `driver.ts` with `ELECTRON_RUN_AS_NODE=1` on the child (and removed when
the driver is not inside Electron, so tests see the environment they expect). A
run is now a plain node process — same code path as the terminal, ~1 s of Electron
startup saved per run.

## 3. The console could only get slower

The main process already bounded job output (`maxLines`, 6000). The renderer did
not: `state.lines` grew forever and so did the DOM, one element per line, plus a
`textContent` write per line. A chatty mint made the window progressively
unresponsive. Now the renderer keeps the same 6000 and evicts leading DOM nodes
with the buffer.

## 4. A broken bridge looked like an empty app

`boot()` was `boot();`. If `listActions()` rejected — a preload that did not
load, an IPC handler that threw — the promise vanished, the window painted its
empty state, and the only symptom was buttons that did nothing. It is now
`boot().catch(...)`, which puts the reason in the window and points at
`npm run window:selftest`.

## 5. Hardening (was: mostly correct, now: explicit)

What was already right, and stays: `contextIsolation: true`, `nodeIntegration:
false`, `sandbox: true`, `webSecurity: true`, `setWindowOpenHandler` denying every
window, `will-navigate` prevented, a CSP of `default-src 'none'` with no
`unsafe-inline`, no remote resources at all (fonts and icons are inline SVG and
system stacks), and every line the CLI prints enters the DOM through
`textContent`, never HTML — there is exactly one `innerHTML` in the renderer and
it is a fixed string.

What was missing, and is added:

- **IPC had no caller check.** Eight channels that run CLI commands were
  reachable from any frame in the window. `will-navigate` already kept the view
  on `index.html`, but that is one lock; `ipcHandle()` now also requires the
  sender frame to be `file://…/renderer/index.html`. One wrapper, so it cannot be
  forgotten on handler number seven.
- **Permission requests were allowed by Chromium's default.** The app needs no
  camera, microphone, location, clipboard or notifications:
  `setPermissionRequestHandler` and `setPermissionCheckHandler` now refuse
  everything.
- **The self-test could report success on a locked instance.** Now exits 1.

## 6. Deliberate trade-offs, not bugs

- **The passphrase reaches the child process through its environment**
  (`WALLETS_PASSPHRASE`). It is never in argv and never in a log line, but an
  environment variable is readable by the same user in `/proc/<pid>/environ` for
  the life of the run. It is the least-bad of the three options that exist
  without changing the CLI's contract. The clean fix is a passphrase piped on
  stdin, which is a CLI change and deserves its own pass.
- **`shell.openExternal` opens `https:` URLs** requested by the window. Nothing in
  the app generates such a link today; the handler stays because a clicked link
  should not be mined into the app's own origin.
- **No asar, no code signing** in `npm run package:*`. asar would break the app's
  own `spawn(dist/index.js)`; signing is per-platform and needs credentials.
  The output folder is ~333 MB, mostly Chromium.
- **`listJobs()` returns `lineCount` through an `as any`**, and the job line
  buffer uses `shift()` (O(n) on 6000 elements) — fine at these sizes, both worth
  a tidier type when the file is next touched.
- **Launch is two processes** (`npm run app` → npm → node → Electron). Packaging
  removes the hop; see [building a single
  binary](gui.md#building-a-single-binary). It does not remove Electron's ~1 s.

## 7. What a test can and cannot see

The renderer is exercised headlessly (real Chromium, stubbed `window.minter`) and
the pure parts — argument building, validation, table parsing, ANSI segments —
are unit-tested in Node. The IPC contract is tested by scraping both sides so a
typo on either is a failing test rather than a dead button.

What no test in this repo can see is *the window on your screen*: that needs a
display, which CI does not have. `npm run window:selftest` is the substitute — it
boots the real app, waits eight seconds, and answers with an exit code.

## 8. The commands this audit is asking you to run

```bash
npm run window:selftest    # boots the real app; ✓ or the exact broken link; exit 0/1
pkill -f "electron .*gui/app/main.js"   # if a stale copy holds the lock
MINTER_GUI_DEBUG=1 npm run app          # paths, renderer console, devtools
```

If `window:selftest` prints `✓ window is up` and no window is visible, the
remaining suspect is the compositor (Wayland/X11 scaling, a second virtual
desktop) — `npm run window:doctor` separates those two cases.
