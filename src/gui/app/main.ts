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

import { app, BrowserWindow, ipcMain, shell } from "electron";
import * as path from "node:path";
import { GuiDriver } from "./driver";
import { CLI_ENTRY, PRELOAD_PATH, RENDERER_DIR } from "./paths";

// Re-exported so the packaged app and its tests share one definition.
export { RENDERER_DIR, PRELOAD_PATH };

let driver: GuiDriver | null = null;
let mainWindow: BrowserWindow | null = null;

const DEBUG = process.env.MINTER_GUI_DEBUG === "1";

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
    backgroundColor: "#0b0f14",
    title: "minter",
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

function registerIpc(): void {
  const d = getDriver();

  ipcMain.handle("actions:list", () => d.listActions());
  ipcMain.handle("actions:preview", (_e, actionId: string, values: Record<string, unknown>) => {
    try {
      return { ok: true, ...d.preview(actionId, values) };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) };
    }
  });

  ipcMain.handle("wallet:unlock", (_e, passphrase: string) => d.unlock(passphrase));
  ipcMain.handle("wallet:forget", () => {
    d.forget();
    return { held: false };
  });
  ipcMain.handle("wallet:state", () => d.walletState());

  ipcMain.handle("run:start", (_e, actionId: string, values: Record<string, unknown>) => {
    try {
      const { job, warnings } = d.start(actionId, values);
      return { ok: true, jobId: job.id, argv: job.argv, warnings };
    } catch (e: any) {
      // A refused form is a normal outcome, not a crash: the window shows the
      // message the builder gave, which names the missing field.
      return { ok: false, error: e?.message ?? String(e) };
    }
  });
  ipcMain.handle("run:stop", (_e, jobId: string) => d.stop(jobId));
  ipcMain.handle("jobs:list", () => d.listJobs());
  ipcMain.handle("jobs:replay", (_e, jobId: string) => {
    const job = d.job(jobId);
    return job ? { lines: job.lines, exitCode: job.exitCode } : null;
  });

  d.onLine((_event, job, line) => {
    mainWindow?.webContents.send("job:line", { jobId: job.id, ...line });
  });
  d.onEnd((_event, job) => {
    mainWindow?.webContents.send("job:end", { jobId: job.id, exitCode: job.exitCode, endedAt: job.endedAt });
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
  try {
    registerIpc();
  } catch (e) {
    report("IPC registration failed — the window will open but cannot run anything", e);
  }
  const win = createWindow({ show: false });
  watchRenderer(win);
}

// Only boot the app when this file is the entry point: the screenshot harness
// requires createWindow() without dragging the whole lifecycle along.
if (require.main === module) {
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
    app.quit();
  } else {
    app.on("second-instance", () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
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
