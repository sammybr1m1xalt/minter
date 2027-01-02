// Where the window's files live.
//
// Split out from main.ts so tests (and anything else) can resolve these without
// importing electron — the CLI must stay buildable and testable on a machine that
// has never installed the window's devDependency.

import * as path from "node:path";

/**
 * Where the interface lives.
 *
 * `build:app` copies the renderer next to the compiled main process, so a
 * packaged app carries its own copy. During development the copy may not exist
 * yet, so fall back to the sources — resolved from the compiled location
 * (dist/gui/app/*.js → three levels up → the repo → src/gui/app/renderer).
 */
export const RENDERER_DIR = pickRenderer([
  path.join(__dirname, "renderer"),
  path.join(__dirname, "..", "..", "..", "src", "gui", "app", "renderer"),
]);

function pickRenderer(candidates: string[]): string {
  for (const dir of candidates) {
    try {
      if (require("node:fs").existsSync(path.join(dir, "index.html"))) return dir;
    } catch (e) {
      /* try the next one */
    }
  }
  return candidates[candidates.length - 1];
}

/**
 * Where the window keeps its own memory: the run ledger, and anything added later.
 *
 * `MINTER_STATE_DIR` wins, then Electron's per-app folder (passed in, so this stays
 * importable without Electron), then `~/.minter` — which is what a headless or
 * test host gets. One function, so a ledger written by one launch is found by the
 * next regardless of how the window was started.
 */
export function stateHome(electronUserData?: string): string {
  const override = process.env.MINTER_STATE_DIR;
  if (override) return override;
  if (electronUserData) return electronUserData;
  return path.join(require("node:os").homedir(), ".minter");
}

/**
 * Where the brand files live — `assets/` next to the compiled app.
 *
 * Same resolution as the renderer: `build:app` and the packager both keep
 * `dist/` beside `assets/`, so one relative path covers a checkout, a build and a
 * packaged folder. Nothing here is loaded over the network; these are files.
 */
export const ASSETS_DIR = pickDir(
  [path.join(__dirname, "..", "..", "..", "assets"), path.join(__dirname, "..", "assets")],
  "minter-icon.svg"
);

/**
 * The window icon for this platform.
 *
 * A window icon has to be a raster image — Electron cannot use the SVG the brand
 * is drawn in — so `npm run icons` renders the three containers the desktops ask
 * for and they are committed. Windows prefers `.ico` (it also sizes the taskbar),
 * macOS wants `.icns` (it also fills the dock), everything else takes the PNG.
 * The PNG is the fallback on every platform: an icon of the wrong flavour is a
 * smaller problem than an icon of the wrong *company*, which is what Chromium's
 * default is.
 */
export const ICON_PATH = pickIcon(process.platform);

function pickIcon(platform: string): string {
  const ext = platform === "win32" ? ".ico" : platform === "darwin" ? ".icns" : ".png";
  const preferred = path.join(ASSETS_DIR, `minter-icon${ext}`);
  const png = path.join(ASSETS_DIR, "minter-icon.png");
  return require("node:fs").existsSync(preferred) ? preferred : png;
}

/** The first candidate that actually contains `probe`, else the last one. */
function pickDir(candidates: string[], probe: string): string {
  for (const dir of candidates) {
    try {
      if (require("node:fs").existsSync(path.join(dir, probe))) return dir;
    } catch (e) {
      /* try the next one */
    }
  }
  return candidates[candidates.length - 1];
}

/** The compiled preload script, which sits next to this file in dist/. */
export const PRELOAD_PATH = path.join(__dirname, "preload.js");

/** The CLI entry point a run spawns. */
export const CLI_ENTRY = path.join(__dirname, "..", "..", "index.js");
