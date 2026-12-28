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

/** The compiled preload script, which sits next to this file in dist/. */
export const PRELOAD_PATH = path.join(__dirname, "preload.js");

/** The CLI entry point a run spawns. */
export const CLI_ENTRY = path.join(__dirname, "..", "..", "index.js");
