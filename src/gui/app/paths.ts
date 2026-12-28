// Where the window's files live.
//
// Split out from main.ts so tests (and anything else) can resolve these without
// importing electron — the CLI must stay buildable and testable on a machine that
// has never installed the window's devDependency.

import * as path from "node:path";

/**
 * The renderer sources, resolved from the compiled location
 * (dist/gui/app/*.js → three levels up → the repo → src/gui/app/renderer).
 */
export const RENDERER_DIR = path.join(__dirname, "..", "..", "..", "src", "gui", "app", "renderer");

/** The compiled preload script, which sits next to this file in dist/. */
export const PRELOAD_PATH = path.join(__dirname, "preload.js");

/** The CLI entry point a run spawns. */
export const CLI_ENTRY = path.join(__dirname, "..", "..", "index.js");
