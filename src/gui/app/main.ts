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

/**
 * The window's files, resolved from the compiled location: dist/gui/app → repo.
 * Exported so a test can assert they are where this says they are.
 */
export const RENDERER_DIR = path.join(__dirname, "..", "..", "..", "src", "gui", "app", "renderer");

/** Where the compiled preload script lives, next to this file. */
export const PRELOAD_PATH = path.join(__dirname, "preload.js");

let driver: GuiDriver | null = null;
let mainWindow: BrowserWindow | null = null;

function getDriver(): GuiDriver {
  if (!driver) driver = new GuiDriver({ scriptPath: path.join(__dirname, "..", "..", "index.js") });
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

// Only boot the app when this file is the entry point: the screenshot harness
// requires createWindow() without dragging the whole lifecycle along.
if (require.main === module) {
  const single = app.requestSingleInstanceLock();
  if (!single) {
    app.quit();
  } else {
    app.on("second-instance", () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
    app.whenReady().then(() => {
      registerIpc();
      createWindow();
      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
      });
    });
    app.on("window-all-closed", () => {
      if (process.platform !== "darwin") app.quit();
    });
  }
}
