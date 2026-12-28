// ── `--gui`: open the window ─────────────────────────────────────────────────
//
// The window is the good interface, so `--gui` should mean it. Three things can
// be missing on a given machine, and each has a different remedy:
//
//   Electron        a devDependency          → npm run setup:window
//   the built app   dist/gui/app/main.js     → npm run build:app
//   a display       DISPLAY / WAYLAND_DISPLAY→ ssh -X, xvfb-run, or --menu
//
// The decision is a pure function so it can be tested without any of the three
// existing; the spawn lives in index.ts and is the only side effect.

import * as fs from "node:fs";
import * as path from "node:path";

export interface LaunchInputs {
  /** Absolute path to the Electron binary, or null when it is not installed. */
  binary: string | null;
  /** Does the compiled window exist? */
  mainBuilt: boolean;
  platform: NodeJS.Platform;
  /** DISPLAY or WAYLAND_DISPLAY, whichever is set. */
  display: string | undefined;
  /** Where the compiled main process lives. */
  mainPath: string;
}

export type LaunchPlan =
  | { kind: "window"; binary: string; args: string[] }
  | { kind: "menu"; reason: string; hint: string };

/**
 * Decide between opening the window and falling back to the shell menu.
 * The menu is always the fallback, never a silent no-op: an operator on a box
 * that cannot draw a window should still get the actions.
 */
export function planWindowLaunch(input: LaunchInputs): LaunchPlan {
  if (!input.binary) {
    return {
      kind: "menu",
      reason: "Electron is not installed, so there is no window to open.",
      hint: "npm run setup:window",
    };
  }
  if (!input.mainBuilt) {
    return {
      kind: "menu",
      reason: "The window has not been built yet.",
      hint: "npm run build:app",
    };
  }
  if (input.platform === "linux" && !input.display) {
    return {
      kind: "menu",
      reason: "No display in this session, so a window would have nowhere to open.",
      hint: "ssh -X, or: xvfb-run -a npm start -- --gui",
    };
  }
  // Flags are opt-in, never guessed: a window that needs `--no-sandbox` (root, or
  // a container without a setuid helper) or an Ozone backend (a Wayland session
  // that will not take X11 clients) has to be asked for, not silently switched.
  const flags: string[] = [];
  if (process.env.MINTER_NO_SANDBOX === "1") flags.push("--no-sandbox");
  flags.push(...extraElectronArgs());
  return { kind: "window", binary: input.binary, args: [...flags, input.mainPath] };
}

/** `MINTER_ELECTRON_ARGS="--disable-gpu --ozone-platform=x11"` passthrough. */
export function extraElectronArgs(raw = process.env.MINTER_ELECTRON_ARGS): string[] {
  return (raw ?? "").split(/\s+/).filter(Boolean);
}

/**
 * Locate the Electron binary without importing electron (importing it from the
 * CLI would pull a devDependency into the default program and break `tsc` on a
 * checkout that only wants the CLI).
 */
export function findElectronBinary(): string | null {
  const candidates: string[] = [];
  try {
    const pkg = require.resolve("electron/package.json", { paths: [process.cwd(), __dirname] });
    candidates.push(path.dirname(pkg));
  } catch (e) {
    /* not resolvable from here; fall through to the filesystem guesses */
  }
  candidates.push(
    path.join(__dirname, "..", "..", "node_modules", "electron"),
    path.join(process.cwd(), "node_modules", "electron")
  );

  for (const dir of candidates) {
    try {
      const rel = fs.readFileSync(path.join(dir, "path.txt"), "utf8").trim();
      const binary = path.join(dir, "dist", rel);
      if (fs.existsSync(binary)) return binary;
    } catch (e) {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * Where the compiled main process should be, and whether it exists.
 * This file compiles to `dist/gui/launch.js`, so the build root is one level up.
 */
export function windowEntry(distRoot = path.join(__dirname, "..")): { mainPath: string; mainBuilt: boolean } {
  const mainPath = path.join(distRoot, "gui", "app", "main.js");
  return { mainPath, mainBuilt: fs.existsSync(mainPath) };
}

/** Everything planWindowLaunch needs, gathered from the machine. */
export function launchInputs(): LaunchInputs {
  const entry = windowEntry();
  return {
    binary: findElectronBinary(),
    mainBuilt: entry.mainBuilt,
    mainPath: entry.mainPath,
    platform: process.platform,
    display: process.env.DISPLAY || process.env.WAYLAND_DISPLAY || undefined,
  };
}
