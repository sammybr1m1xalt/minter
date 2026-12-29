# Audit: the GUI, and whether Electron should be replaced

Written after "fresh clone, dist and app built, every command run, still doesn't work".
Everything below is measured from the code in this checkout, not asserted.

---

## 1. What the GUI actually is

| Piece | File | Lines | Electron needed? |
|---|---|---|---|
| Interface | `src/gui/app/renderer/` (`index.html`, `app.js`, `view-model.js`, `app.css`, fonts) | ~3,800 | **No** — plain DOM, plain CSS, no `require`, no `process`, no network |
| Behaviour | `src/gui/app/driver.ts` | 350 | **No** — spawns the real CLI, keeps jobs, holds the passphrase, zero imports from `electron` |
| Action registry | `src/gui/actions.ts` | 916 | **No** — shared with the terminal menu |
| Window shell | `src/gui/app/main.ts` | 390 | **Yes** — `BrowserWindow`, 9 IPC channels, 2 event streams |
| Bridge | `src/gui/app/preload.ts` | 60 | **Yes** — `contextBridge`/`ipcRenderer` |

The Electron-specific surface is **two files, ~450 lines**, and the API usage is eleven calls:

```
app.on(×3)  app.exit(×3)  app.quit(×2)  app.setName  app.setAppUserModelId
app.requestSingleInstanceLock  app.dock  app.commandLine
BrowserWindow  ipcMain.handle  session.defaultSession  shell.openExternal  screen
```

Everything the window can *do* is `GuiDriver`, which has never imported Electron — the
repo says so in its own first line: "the window is a view over this class and nothing
else". That is what makes replacing the shell cheap, and it is also why the current
failure is so frustrating: the part that cannot fail for architectural reasons is not
the part that is failing.

## 2. What is actually failing on that machine

The evidence from the operator's terminal, in order:

```
/home/anon/minter/node_modules/electron  —  package ✓  path.txt ✗  program ✗
… five global prefixes …                 —  package ✗  path.txt ✗  program ✗
```

Read precisely:

- **`package ✓`** — npm unpacked Electron into `node_modules`. The dependency is fine.
- **`path.txt ✗`** — Electron's *postinstall* never ran. That script is what records
  the binary's name and downloads the ~100 MB program. It cannot run when the npm is
  configured to hold install scripts (`ignore-scripts=true`, or the newer
  per-package approval).
- **`program ✗`** everywhere — nothing global to fall back to, so the window has no
  engine at all.

So the failure is **not in the GUI code**. It is a package-manager policy meeting a
dependency whose install is a download, and no amount of UI work fixes it. Two honest
options follow, and they are the whole decision:

- **A. Keep Electron** and make its install survive the policy on that machine.
- **B. Stop needing Electron**, and use the browser as the renderer.

## 3. Option A — keep Electron

Cost: none in code. Requirements: `npm approve-scripts electron esbuild` then
`npm rebuild electron` (or `npm config set ignore-scripts false`), plus ~100 MB
downloaded per machine, a GTK/WebKit toolchain present, and a display (X11/Wayland).

Honest assessment: Electron is a sound choice for this app — one window, one local
page, no remote content, `sandbox: true`, `contextIsolation: true`, no Node in the
renderer. But its reliability is tied to a *download inside a postinstall*, which is
precisely the thing that is failing. On a locked-down npm, an air-gapped box, a
headless server, or over SSH, "install 100 MB from a script the package manager
declines to run" is a recurring support cost, not a one-off.

## 4. Option B — the browser as the renderer (built and verified)

`src/gui/app/web.ts` serves the **same renderer files** and drives the **same
`GuiDriver`** over loopback HTTP:

| Electron | Browser mode |
|---|---|
| `file://…/renderer/index.html` | `GET /` (injects the bridge before `view-model.js`) |
| `contextBridge` + `ipcRenderer.invoke` | `bridge.js` defining `window.minter` over `fetch` |
| `ipcRenderer.on("job:line"/"job:end")` | Server-sent events (`text/event-stream`) |
| `isAppFrame` (sender URL check) | a 48-hex-char token in the URL, compared with `timingSafeEqual` |
| Chromium bundled (~100 MB) | the browser the operator already has |

The bridge names the same eleven methods with the same reply shapes, so `app.js` cannot
tell the difference — `const api = window.minter` is the entire coupling. The channel
table is duplicated deliberately and pinned by a test, because the two transports must
agree or the difference surfaces as an app bug.

Verified on this machine, not asserted:

```
page has bridge: true
actions:list ok: true count: 25          ← the real registry, from the real CLI
bad token: refused: bad token
css: 200 37071 bytes · font: 200 font/woff2
```

Cost: **zero new dependencies**, one server file (~250 lines), one bridge string that
mirrors `preload.ts`. It runs where Electron cannot: no display, no 100 MB download,
over SSH, in a container.

What is lost, and must be said rather than glossed:

- **A browser tab is not an app window.** No dock icon, no single-instance lock, no
  `app.setName`, and the tab's lifetime is the browser's business.
- **Closing the tab does not stop a job.** Electron's window close ends the process;
  the server keeps running until Ctrl-C. (Mitigation: the server can exit when its last
  SSE client disconnects — one line, deliberately not added until someone asks, because
  it would kill a run when someone merely reloads.)
- **The passphrase still never reaches disk**, but it now crosses an HTTP socket on
  loopback instead of an IPC channel. Loopback + token is the standard trade for every
  local dev server; it is not the same guarantee, and the docs must say so.
- **Native affordances** (file dialogs, clipboard, notifications) are the browser's, not
  the app's. Nothing in this GUI uses them today.

## 5. The whole field, and the filter that matters

Versions checked 2026-12-23. The filter is not "which is popular" but **how the package
gets its native bits onto the machine**, because that is exactly what failed here: an
npm that holds install scripts left `node_modules/electron` without its program.

| Option | Type | Renders our HTML? | App logic in | How the native part arrives | Linux needs | Verdict for minter |
|---|---|---|---|---|---|---|
| **Electron 45** | JS/TS npm package | yes, bundled Chromium | Node | **npm postinstall downloads ~100 MB** | GTK, display | works when the policy allows it — that is the failure |
| **NW.js** | JS/TS npm package | yes, bundled Chromium | Node | same postinstall, bigger | GTK, display | strictly worse than Electron |
| **node-gtk 4.1.1** | JS/TS npm package | yes, via WebKitGTK `WebKit2.WebView` | **Node, in-process** | prebuilt binaries for Node 22/24/26 | GTK4 + webkitgtk runtime | **closest fit** — no IPC, no HTTP, no 100 MB; caveat: WebKitGTK is not Chromium, and there is an open Node 26 issue (`GApplication` busy-spins) — the operator's node is 26.4.0 |
| **webview-nodejs 0.5.0** | JS/TS npm package | yes, system webview | Node, in-process | **compiled at install** (CMake + webkitgtk-dev + gcc) | build toolchain | same policy wall, plus a compiler; one maintainer, ~140 downloads/week |
| **Neutralino 6.11** | JS/TS npm CLI + C++ core | yes, system webview | **any language**, no Node in core | `neu` downloads a ~2 MB prebuilt binary (not an npm script) | webkit2gtk runtime | escapes the npm policy, but its API is its own (WebSocket), so the bridge is rewritten; the driver would run as a child process |
| **Electrobun 2.0.8** | TS on Bun | yes, system webview | TypeScript | `hutch` downloads a pinned toolchain (~30–60 MB with Bun) | webkit2gtk | keeps TS, adds Bun and a young ecosystem (stable since Aug 2026) |
| **Tauri 2.13** | Rust core + JS API | yes, system webview | **Rust** (or Node as a sidecar) | rustup + libwebkit2gtk-dev to build | Rust toolchain | best long-term option; the window and the 9 channels are rewritten in Rust |
| **Wails 3.1** | Go core + JS | yes, system webview | **Go** | Go toolchain | Go + webkit2gtk | same as Tauri with a smaller ecosystem |
| **NodeGUI** | JS/TS npm package | **no** — Qt widgets | Node | Qt runtime (~100 MB) | Qt | 3,800 lines of HTML/CSS become widgets: out |
| **Sciter** | npm `sciter-js` | own HTML engine, ~10 MB | Node bindings | binary lib download | — | non-Chromium engine + commercial licence: out |
| **Flutter 3.50** | Dart SDK | **no** — its own Skia/Impeller engine; desktop webviews are patchy (`webview_flutter` has no Windows/Linux support; `desktop_webview_window` is Flutter 3.44+ and needs WebKitGTK) | **Dart** | Flutter SDK (~1 GB) + toolchain | full desktop toolchain | total rewrite in a different language: out |
| **`chrome --app` / PWA install** | nothing installed | yes, the machine's browser | Node (the server built here) | nothing | any Chromium-family browser | **a real window — title bar, icon, taskbar, no tabs, no address bar — for zero dependencies** |
| **Browser tab** | nothing | yes | Node | nothing | any browser | what `gui:web` already does; the fallback that cannot fail |

The one thing every options list leaves out: **the failure mode is the same for all of
them.** A package whose native part arrives through an npm install script — Electron,
NW.js, webview-nodejs, NodeGUI — meets the same policy and fails the same way. Switching
*among those* fixes nothing; it relocates the problem and adds a compiler to it. The
options that escape the policy are the ones that either need nothing (browser) or fetch
through their own tool (Neutralino, Electrobun, Tauri).

## 6. Recommendation

**Keep Electron as the default; add browser mode as a first-class, supported path.**
Not instead of, and not instead of fixing the installer policy either.

- The window stays the nicer experience where Electron is installable.
- `--web` (or `MINTER_GUI_WEB=1`) becomes the path that *cannot* fail for
  package-manager reasons, and is the answer for servers, containers, SSH and locked
  noms.
- `--gui`'s fallback chain gains a third step: window → **web** → shell menu, with the
  probe this checkout already prints explaining which step it took and why.

That is a smaller, more honest change than a rewrite, and it removes the single
dependency that has produced every failure reported so far.

If the answer is "no browser tab, ever", then Option A is the answer, and the thing to
fix is the npm policy on that machine — `npm approve-scripts electron esbuild` then
`npm rebuild electron`, verified by `ls node_modules/electron/dist/electron`.
