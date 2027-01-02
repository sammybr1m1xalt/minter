// ── Electron main process ────────────────────────────────────────────────────
//
// The window is a view over GuiDriver. There is no HTTP server, no port, no token
// and no remote content anywhere in this process: the renderer is local files on
// disk, and the only way it can reach the CLI is the handful of channels below.
//
// Hardening (each line is a decision, not a default):
//   contextIsolation: true   the renderer never sees Node
//   nodeIntegration: false   …and cannot require() its way there
//   sandbox: true            …the renderer runs in Chromium's sandbox
//   webSecurity: true        no cross-origin relaxing
//   setWindowOpenHandler     nothing can open a second window
//   will-navigate            the window cannot be steered to another page
//
// The wallet passphrase arrives over IPC, is verified against the wallet file,
// and is kept in this process's memory. It is never written to disk, never put in
// argv, and never sent back to the renderer.

import { app, BrowserWindow, ipcMain, session, shell } from "electron";
import * as path from "node:path";
import { GuiDriver } from "./driver";
import { actionById } from "../actions";
import { CLI_ENTRY, ICON_PATH, PRELOAD_PATH, RENDERER_DIR, stateHome } from "./paths";
import { appendRun, readRuns, recordFromJob } from "../runs-log";
import { parseRunEvent } from "../../run-events";

// Re-exported so the packaged app and its tests share one definition.
export { ICON_PATH, RENDERER_DIR, PRELOAD_PATH };

let driver: GuiDriver | null = null;
let mainWindow: BrowserWindow | null = null;

/** What each live run said about itself, keyed by job id, until it ends. */
const outcomes = new Map<string, { minted?: number; sends?: number; refused?: number; stopped?: string; wallets?: number }>();

/** Electron's per-app folder, or nothing before the app exists (see paths.stateHome). */
function userDataDir(): string | undefined {
  try {
    return app.getPath("userData");
  } catch (e) {
    return undefined;
  }
}

const DEBUG = process.env.MINTER_GUI_DEBUG === "1";
/** `MINTER_GUI_SELFTEST=1`: boot for real, say whether the window rendered, exit. */
const SELFTEST = process.env.MINTER_GUI_SELFTEST === "1";

/** The three paths a failure is usually about, in one line for the terminal. */
function whereToLook(): string {
  return `renderer ${RENDERER_DIR}\n   preload  ${PRELOAD_PATH}\n   cli      ${CLI_ENTRY}`;
}

/**
 * Say what broke, in the terminal, with the paths.
 *
 * The first version of this file let a rejected promise in the boot path vanish:
 * the process stayed alive with no window and no message, which is the worst
 * possible failure for something a person is waiting on.
 */
function report(what: string, detail?: unknown): void {
  console.error(`\n  ❌ minter window: ${what}`);
  if (detail !== undefined) {
    const text = detail instanceof Error ? detail.stack ?? detail.message : String(detail);
    console.error(`     ${text.split("\n").join("\n     ")}`);
  }
  console.error(`     ${whereToLook()}\n`);
}

function getDriver(): GuiDriver {
  if (!driver) driver = new GuiDriver({ scriptPath: CLI_ENTRY });
  return driver;
}

export function createWindow(opts: { show?: boolean } = {}): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1040,
    minHeight: 640,
    show: opts.show ?? true,
    // The sheet, so the first frame is paper rather than a black flash.
    backgroundColor: "#e8e9e2",
    title: "minter",
    // The window icon. Without it the window wears Chromium's own — the app showed
    // Electron's logo in every taskbar, dock and window list, because the brand is
    // drawn as an SVG and a window icon has to be a raster image. `npm run icons`
    // renders the PNG/ICO/ICNS from assets/minter-icon.svg; see paths.ts.
    icon: ICON_PATH,
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  // Nothing in this app needs another window, a popup or a navigation.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());

  void win.loadFile(path.join(RENDERER_DIR, "index.html"));
  mainWindow = win;
  return win;
}

/**
 * Only the window's own page may call IPC.
 *
 * `will-navigate` already stops the view from leaving index.html, so this is the
 * second lock on the same door: a channel that runs a CLI command should not be
 * reachable from a frame that is not ours.
 */
function isAppFrame(event: Electron.IpcMainInvokeEvent): boolean {
  const url = event.senderFrame?.url ?? "";
  return url.startsWith("file://") && url.includes("/renderer/index.html");
}

function registerIpc(): void {
  const d = getDriver();

  // Every channel goes through this one wrapper, so "is the caller our page?"
  // cannot be forgotten on one handler out of eight.
  const ipcHandle = (channel: string, fn: (...args: any[]) => any): void => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isAppFrame(event)) return { ok: false, error: "refused: not the minter window" };
      return fn(...args);
    });
  };

  ipcHandle("app:identity", () => d.identity());
  ipcHandle("actions:list", () => d.listActions());
  ipcHandle("actions:preview", (actionId: string, values: Record<string, unknown>) => {
    try {
      return { ok: true, ...d.preview(actionId, values) };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) };
    }
  });

  ipcHandle("wallet:unlock", (passphrase: string) => d.unlock(passphrase));
  ipcHandle("wallet:forget", () => {
    d.forget();
    return { held: false };
  });
  ipcHandle("wallet:state", () => d.walletState());

  /**
   * Price a run before it starts.
   *
   * Addresses only, from the driver: keys stay in this process, as they do for a
   * child. The card is advisory — it never blocks a run, it tells the operator
   * which wallets cannot pay for themselves before they lose the drop.
   */
  ipcHandle("preflight", async (actionId: string, values: Record<string, unknown>) => {
    try {
      const { gatherPreflight, toWire } = await import("../preflight");
      const action = actionById(actionId);
      if (!action) return { ok: false, error: `unknown action: ${actionId}` };
      const { addresses, status, detail } = d.walletAddresses();
      const chainKey = String((values as any)?.chain ?? "") || null;
      const report = await gatherPreflight({
        chainKey: chainKey ?? "",
        contract: (values as any)?.mints ? String((values as any).mints) : null,
        wallets: addresses,
        mintsPerWallet: Number((values as any)?.count ?? 1) || 1,
      });
      return { ok: true, report: toWire(report), wallets: { count: addresses.length, status, detail } };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) };
    }
  });

  ipcHandle("run:probe", (actionId: string, values: Record<string, unknown>, addresses: string[]) => {
    try {
      const { job, warnings } = d.probe(actionId, values, addresses);
      return { ok: true, jobId: job.id, argv: job.argv, command: job.command, warnings };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) };
    }
  });
  ipcHandle("run:start", (actionId: string, values: Record<string, unknown>) => {
    try {
      const { job, warnings } = d.start(actionId, values);
      return { ok: true, jobId: job.id, argv: job.argv, warnings };
    } catch (e: any) {
      // A refused form is a normal outcome, not a crash: the window shows the
      // message the builder gave, which names the missing field.
      return { ok: false, error: e?.message ?? String(e) };
    }
  });
  ipcHandle("run:stop", (jobId: string) => d.stop(jobId));
  ipcHandle("jobs:list", () => d.listJobs());
  ipcHandle("runs:history", (limit?: number) => readRuns(stateHome(userDataDir()), limit));
  ipcHandle("jobs:replay", (jobId: string) => {
    const job = d.job(jobId);
    return job ? { lines: job.lines, exitCode: job.exitCode } : null;
  });

  d.onLine((_event, job, line) => {
    // A run that describes itself is remembered as it described itself: the ledger
    // stores the run's own final numbers rather than a guess parsed out of prose.
    const event = parseRunEvent(line.line);
    if (event && event.t === "run-end") {
      outcomes.set(job.id, {
        minted: event.minted,
        sends: event.sends,
        refused: event.refused,
        stopped: event.stopped,
        wallets: event.wallets,
      });
    }
    mainWindow?.webContents.send("job:line", { jobId: job.id, ...line });
  });
  d.onEnd((_event, job) => {
    // Every finished run is appended to the local ledger, whether or not this window
    // stays open to show it. A ledger that failed to be written is said out loud in
    // the terminal and nothing else: the run already happened.
    const outcome = outcomes.get(job.id);
    outcomes.delete(job.id);
    const written = appendRun(stateHome(userDataDir()), recordFromJob(job, outcome));
    if (!written && DEBUG) console.error("  · the run ledger could not be written");

    mainWindow?.webContents.send("job:end", {
      jobId: job.id,
      exitCode: job.exitCode,
      endedAt: job.endedAt,
      // Forwarded so the window can ask for the passphrase *after* the run: the
      // child has no stdin, so a wallet prompt there can only ever be a dead end.
      walletLocked: job.walletLocked,
      // So a Stop reads as "stopped", not "exit 143" (src/gui/app/driver.ts).
      stopRequested: job.stopRequested,
    });
  });
}

/**
 * Everything after the window object exists: load failures, a dead renderer, a
 * preload that throws, and the case where nothing ever signals `ready-to-show`
 * (which would otherwise leave an invisible window and a live process — exactly
 * the "nothing happens" symptom).
 */
function watchRenderer(win: BrowserWindow): void {
  const wc = win.webContents;

  wc.on("did-fail-load", (_e, code, desc, url) => {
    report(`the interface failed to load (${code} ${desc})`, url);
  });
  wc.on("preload-error", (_e, preloadPath, error) => {
    report(`the preload script failed — the window will open but stay inert`, `${preloadPath}\n${error?.stack ?? error}`);
  });
  wc.on("render-process-gone", (_e, details) => {
    report("the renderer process died", JSON.stringify(details));
  });
  // Renderer errors are otherwise invisible from the terminal; a console error is
  // usually the reason a half-drawn window is half-drawn.
  wc.on("console-message", (...args: any[]) => {
    const first = args[1];
    if (first && typeof first === "object") {
      if (first.level === "error" || first.level === "warning") console.error(`  [renderer] ${first.message}`);
      return;
    }
    if (typeof first === "number" && first >= 2) console.error(`  [renderer] ${args[2]}`);
  });

  win.once("ready-to-show", () => {
    win.show();
    if (DEBUG) wc.openDevTools({ mode: "detach" });
  });

  const fallback = setTimeout(() => {
    if (!win.isVisible()) {
      console.error("  minter window: nothing signalled ready-to-show — showing it anyway (the page may be blank)");
      win.show();
    }
  }, 2500);
  win.on("closed", () => clearTimeout(fallback));
}

function start(): void {
  if (DEBUG || SELFTEST) console.error(`  minter window: booting (electron ${process.versions.electron ?? "?"})`);
  try {
    registerIpc();
  } catch (e) {
    report("IPC registration failed — the window will open but cannot run anything", e);
  }
  // The app needs no camera, microphone, location, clipboard or notifications.
  // Denying by default means a renderer bug cannot start asking.
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);

  const win = createWindow({ show: false });
  watchRenderer(win);
  if (SELFTEST) runSelfTest(win);
}

/**
 * `MINTER_GUI_SELFTEST=1` — the question "does *this* app open a window, on this
 * machine, right now?" answered with an exit code instead of a shrug.
 */
function runSelfTest(win: BrowserWindow): void {
  let finished = false;
  const done = (ok: boolean, why: string) => {
    if (finished) return;
    finished = true;
    console.error(ok ? `  ✓ window self-test: ${why}` : `  ❌ window self-test: ${why}`);
    setTimeout(() => app.exit(ok ? 0 : 1), 300);
  };
  win.once("ready-to-show", () => done(true, "index.html loaded and the window signalled ready-to-show"));
  win.webContents.on("did-fail-load", (_e, code, desc, url) => done(false, `did-fail-load ${code} ${desc} ${url}`));
  win.webContents.on("preload-error", (_e, p, err) => done(false, `preload-error ${p}: ${err?.message ?? err}`));
  setTimeout(() => done(win.isVisible(), win.isVisible() ? "shown, but ready-to-show never fired" : "never became visible"), 8000);
}

// ── Boot decision ───────────────────────────────────────────────────────────
//
// This used to read `require.main === module`. On Electron 45 that is false even
// when Electron was handed this exact file to run, so the whole boot block was
// skipped: no window, no error, a process that stays alive — the "nothing
// happens" symptom, and it survived one round of guessing because two different
// ways of starting the app (with and without an env var) disagreed.
//
// Inferring it is the bug. The file is the app: it boots. The only way it does
// not is an explicit MINTER_GUI_NO_BOOT=1, which is what the screenshot harness
// sets so it can call createWindow() without the app lifecycle around it.
const isEntryPoint = process.env.MINTER_GUI_NO_BOOT !== "1";

if (!isEntryPoint) {
  // Never silent: if something asks for no boot, it says so.
  console.error("  minter window: MINTER_GUI_NO_BOOT=1 is set, so this process will not open a window");
}

if (isEntryPoint) {
  process.on("uncaughtException", (e) => report("uncaught exception", e));
  process.on("unhandledRejection", (e) => report("unhandled rejection", e));

  if (DEBUG) {
    app.commandLine.appendSwitch("enable-logging");
    console.error(`  minter window [debug]\n     ${whereToLook()}\n`);
  }

  const single = app.requestSingleInstanceLock();
  if (!single) {
    // A previous run is still holding the lock: say so, or this looks like
    // "the window never opens" when in fact it is already open somewhere.
    console.error(
      "  minter window: another copy is already running (single-instance lock).\n" +
        "     close it, or: pkill -f 'electron .*gui/app/main.js'"
    );
    if (SELFTEST) app.exit(1);
    else app.quit();
  } else {
    app.on("second-instance", () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
    // Identity before anything is on screen: the desktop's name for this app is
    // what a window list, a dock and a taskbar group by. `setName` also settles
    // the config directory Electron derives from it.
    app.setName("minter");
    // Windows decides a window's grouping and its notification identity from this
    // id; without it the taskbar shows a second, ungrouped entry.
    if (process.platform === "win32") app.setAppUserModelId("com.minter.app");
    // macOS takes the dock icon from the bundle when packaged and from the running
    // process when not — `npm run app` is the unpackaged case.
    if (process.platform === "darwin") app.dock?.setIcon(ICON_PATH);

    app
      .whenReady()
      .then(() => {
        start();
        app.on("activate", () => {
          if (BrowserWindow.getAllWindows().length === 0) createWindow();
        });
      })
      .catch((e) => {
        report("the window could not start", e);
        app.exit(1);
      });
    app.on("window-all-closed", () => {
      if (process.platform !== "darwin") app.quit();
    });
  }
}
