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
  /** Version of that Electron, when it could be read without spawning it. */
  electronVersion?: string | null;
  /** Where it was found: "this project", "global npm", "PATH"… */
  electronSource?: string;
  /** Does the compiled window exist? */
  mainBuilt: boolean;
  platform: NodeJS.Platform;
  /** DISPLAY or WAYLAND_DISPLAY, whichever is set. */
  display: string | undefined;
  /**
   * The electron *package* is in node_modules but its binary is not.
   *
   * That is not "not installed" and it is not fixable by installing it again: the
   * binary is downloaded by electron's own postinstall, and an npm that holds
   * install scripts (allow-scripts, `ignore-scripts=true`) never runs it. Without
   * this distinction the advice was "npm run setup:window", which reinstalls the
   * same package, runs no script, and leaves the operator exactly where they were.
   */
  electronPackageWithoutBinary?: boolean;
  /** Where the compiled main process lives. */
  mainPath: string;
}

export type LaunchPlan =
  | {
      kind: "window";
      binary: string;
      args: string[];
      version?: string | null;
      source?: string;
      warn?: string;
      /** Which Electron is standing in, when it is not this project's own. */
      note?: string;
    }
  | {
      kind: "menu";
      reason: string;
      hint: string;
      /**
       * The engine is what is missing, so the same window can still be opened
       * without it: the browser mode (`dist/gui/app/web.js`) is the same renderer,
       * the same driver, over HTTP instead of IPC.
       *
       * This is the difference between "the window will not open" and "the window
       * opens in a browser". A person who cannot install Electron — a held script
       * policy, a proxy that eats the release download, a container without libgtk —
       * is not a person who should be told to go and fix their machine before they
       * can look at their own tool.
       */
      browserFallback?: boolean;
      /**
       * Print the Electron search, path by path, when falling back.
       *
       * "Electron is not installed" is an assertion; on a machine where the setup
       * script says it *is* installed, the assertion is the thing under suspicion.
       * The evidence — every directory tried, what was in it, what path.txt said —
       * is what makes the next message answerable.
       */
      electronProbe?: boolean;
    };

/**
 * The oldest Electron the window's code is written for.
 *
 * Not a gate. Anything older is still launched — with a warning — because refusing
 * to open a window that would have worked is worse than opening one that might
 * not. What needs this floor: `senderFrame` on IPC events, `preload-error`,
 * `render-process-gone` and `setPermissionCheckHandler`.
 */
export const MIN_ELECTRON_MAJOR = 22;

/**
 * What to print when Electron's package is present and its program is not.
 *
 * The state has three causes and they look identical from here — `path.txt` absent,
 * `dist/` empty — so the line names the command that separates them:
 *
 *   npm rebuild electron --foreground-scripts   runs it with output, so a download
 *                                               failure is shown instead of swallowed
 *   approve-scripts                             npm >= 11.16 blocks dependency install
 *                                               scripts until they are listed in
 *                                               package.json allowScripts; `--no-allow-scripts-pin`
 *                                               matters because a pinned approval
 *                                               (electron@41.7.1) re-blocks on every bump
 *   ignore-scripts                              the classic: one setting, no scripts, ever
 */
export const HELD_SCRIPTS_HINT =
  "npm rebuild electron --foreground-scripts   (shows why)   ·   held by the allowScripts policy: npm approve-scripts --no-allow-scripts-pin electron esbuild   ·   held by ignore-scripts: npm config set ignore-scripts false --location=user";

/**
 * When the install script is NOT held but the binary is still absent, the script
 * ran and silently failed to extract. Verified 2026-12-30 on Node 26.4.0:
 * electron@41.7.1's postinstall (`extract-zip@2.0.1` → `yauzl@2.10.0`) stalls
 * mid-stream on the first zip entry and exits 0, leaving only `dist/locales/`
 * and no `path.txt`. npm therefore reports "rebuilt dependencies successfully"
 * while the window's engine never appears. `overrides.yauzl = 3.4.0` fixes it.
 */
export const POSTINSTALL_SILENT_HINT =
  "npm rebuild electron --foreground-scripts   (check whether install.js actually extracts)   ·   " +
  "silent postinstall failure on Node >= 24 (yauzl 2.10.0 stalls inside extract-zip): npm install, then npm rebuild electron   ·   " +
  "check ELECTRON_SKIP_BINARY_DOWNLOAD is unset";

/** Major version of a semver-ish string, or null. */
export function majorOf(version: string | null | undefined): number | null {
  const m = /^(\d+)/.exec((version ?? "").trim());
  return m ? Number(m[1]) : null;
}

/**
 * Decide between opening the window and falling back to the shell menu.
 * The menu is always the fallback, never a silent no-op: an operator on a box
 * that cannot draw a window should still get the actions.
 */
export function planWindowLaunch(input: LaunchInputs): LaunchPlan {
  if (!input.binary) {
    if (input.electronPackageWithoutBinary) {
      return {
        kind: "menu",
        reason:
          "Electron's package is installed, but the program it downloads afterwards never ran — this npm holds install scripts until they are approved, or its postinstall exited without extracting the binary.",
        hint: HELD_SCRIPTS_HINT,
        electronProbe: true,
        browserFallback: true,
      };
    }
    return {
      kind: "menu",
      reason: "Electron is not installed, so there is no desktop window to open.",
      hint: "npm run setup:window",
      electronProbe: true,
      browserFallback: true,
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
  const major = majorOf(input.electronVersion);
  const warn =
    major !== null && major < MIN_ELECTRON_MAJOR
      ? `Electron ${input.electronVersion} is older than the ${MIN_ELECTRON_MAJOR} this window's code expects — trying anyway.`
      : undefined;
  // Fields are only set when they are known: a plan for a plain local install
  // should compare equal to what it always was.
  const plan: Extract<LaunchPlan, { kind: "window" }> = {
    kind: "window",
    binary: input.binary,
    args: [...flags, input.mainPath],
  };
  if (input.electronVersion) plan.version = input.electronVersion;
  if (input.electronSource) plan.source = input.electronSource;
  // A window opened by someone else's Electron is a real fallback and worth doing —
  // but the project's copy is the one the app is built and tested against, so when it
  // is present-but-empty and a global copy is standing in, say which is which. A
  // version mismatch here is the same class of failure as no window at all.
  if (
    input.electronSource &&
    input.electronSource !== "this project" &&
    input.electronPackageWithoutBinary
  ) {
    const v = input.electronVersion ? ` v${input.electronVersion}` : "";
    plan.note =
      `this project's own Electron has no program (npm rebuild electron) — ` +
      `running the ${input.electronSource} copy${v}, which may differ from the one the window is built against`;
  }
  if (warn) plan.warn = warn;
  return plan;
}

/** `MINTER_ELECTRON_ARGS="--disable-gpu --ozone-platform=x11"` passthrough. */
export function extraElectronArgs(raw = process.env.MINTER_ELECTRON_ARGS): string[] {
  return (raw ?? "").split(/\s+/).filter(Boolean);
}

export interface ElectronInstall {
  /** Absolute path to the executable. */
  binary: string;
  /** Version read from the package next to it, when there is one. */
  version: string | null;
  /** Human description of where it came from, for the debug line. */
  source: string;
}

export interface FindElectronOptions {
  env?: NodeJS.ProcessEnv;
  /** Electron package directories to try, in order (overrides the defaults). */
  packageDirs?: string[];
  /** Directories to scan for a bare `electron` executable (overrides PATH). */
  pathDirs?: string[];
  platform?: NodeJS.Platform;
  exists?: (file: string) => boolean;
}

/** The `electron` package directory as it would sit in a global npm prefix. */
function globalPackageDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, execPath: string): string[] {
  const dirs: string[] = [];
  const prefixLib = (prefix: string) =>
    platform === "win32" ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules");

  if (env.npm_config_prefix) dirs.push(path.join(prefixLib(env.npm_config_prefix), "electron"));
  if (env.NPM_CONFIG_PREFIX) dirs.push(path.join(prefixLib(env.NPM_CONFIG_PREFIX), "electron"));
  // Where the running node lives is the best guess for the prefix it came with
  // (/usr/bin/node → /usr/lib/node_modules, /opt/node/bin/node → /opt/node/lib/…).
  dirs.push(path.join(prefixLib(path.dirname(execPath)), "electron"));
  // The prefixes a distro or a plain `make install` leaves behind.
  dirs.push(
    path.join(prefixLib("/usr/local"), "electron"),
    path.join(prefixLib("/usr"), "electron"),
    ...(env.HOME ? [path.join(env.HOME, ".npm-global", "lib", "node_modules", "electron")] : [])
  );
  return dirs;
}

/**
 * Find an Electron to run the window with, wherever it is on this machine.
 *
 * The order is "most specific first": this project's devDependency, then a global
 * install, then a bare `electron` on PATH (a distro package or a system-wide
 * install). Any version is accepted; see MIN_ELECTRON_MAJOR for what is warned
 * about rather than refused.
 *
 * Nothing here imports electron: on a checkout that only wants the CLI, importing
 * a devDependency would break `tsc`.
 */
export function findElectron(opts: FindElectronOptions = {}): ElectronInstall | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? fs.existsSync;

  const packageDirs = opts.packageDirs ?? defaultPackageDirs(env, platform);
  for (let i = 0; i < packageDirs.length; i++) {
    const dir = packageDirs[i];
    const found = binaryInPackage(dir, platform, exists);
    if (!found) continue;
    const version = readPackageVersion(dir);
    const source = opts.packageDirs ? "given" : i === 0 ? "this project" : "global npm";
    return { binary: found, version, source };
  }

  // A bare executable: a distro package, or `electron` put on PATH by hand. There
  // is no package.json beside it to read a version from, so the boot line reports
  // whatever the binary says.
  const pathDirs = opts.pathDirs ?? (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const names = platform === "win32" ? ["electron.exe", "electron.cmd", "electron"] : ["electron"];
  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (exists(candidate)) return { binary: candidate, version: null, source: "PATH" };
    }
  }
  return null;
}

/**
 * The `electron` package directory that has no binary inside it, if any.
 *
 * Present package plus absent binary is a specific, common state: `npm install`
 * puts the package in `node_modules`, then electron's postinstall (`node install.js`)
 * fetches the ~100 MB program into `dist/`. An npm configured not to run install
 * scripts — `ignore-scripts=true`, or one that asks per package (`allow-scripts`,
 * `npm approve-scripts`) — leaves the package present and the binary missing. Every
 * later `npm install` then prints "up to date" and changes nothing, because npm's
 * view of the tree is already complete. Naming that state is the difference between
 * a dead end and a fix.
 */
export function electronPackageWithoutBinary(
  opts: FindElectronOptions = {}
): { dir: string; version: string | null } | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? fs.existsSync;

  for (const dir of opts.packageDirs ?? defaultPackageDirs(env, platform)) {
    try {
      if (!fs.existsSync(path.join(dir, "package.json"))) continue;
    } catch (e) {
      continue;
    }
    if (binaryInPackage(dir, platform, exists)) continue;
    return { dir, version: readPackageVersion(dir) };
  }
  return null;
}

export interface ElectronCandidate {
  dir: string;
  /** Is there a package.json there at all? */
  packageJson: boolean;
  /** Its version, when there is a package. A global copy may not be the one we build for. */
  version: string | null;
  /** What `path.txt` says, if it exists — Electron's own answer to "where is the program". */
  pathTxt: string | null;
  /** The program, if one was found in that directory. */
  binary: string | null;
}

export interface ElectronDiagnosis {
  /** What `findElectron` concluded, using the same inputs. */
  found: ElectronInstall | null;
  /** Every package directory that was tried, in order, with what was in it. */
  candidates: ElectronCandidate[];
  /** An `electron` executable found on PATH instead, if any. */
  onPath: string | null;
}

/**
 * The Electron search, with its working shown.
 *
 * The window's failure mode that costs the most time is disagreement: `npm run setup`
 * says "Electron present", `--gui` says "Electron is not installed", and both are
 * reading the same disk under different roots. This returns the evidence — every
 * directory, whether it has a package, what `path.txt` names, whether the program is
 * actually there — so the two claims can be reconciled by looking rather than by
 * guessing which command lied.
 */
export function diagnoseElectron(opts: FindElectronOptions = {}): ElectronDiagnosis {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? fs.existsSync;

  const candidates: ElectronCandidate[] = [];
  for (const dir of opts.packageDirs ?? defaultPackageDirs(env, platform)) {
    let packageJson = false;
    try {
      packageJson = fs.existsSync(path.join(dir, "package.json"));
    } catch (e) {
      packageJson = false;
    }
    let pathTxt: string | null = null;
    try {
      pathTxt = fs.readFileSync(path.join(dir, "path.txt"), "utf8").trim() || null;
    } catch (e) {
      pathTxt = null;
    }
    candidates.push({
      dir,
      packageJson,
      version: packageJson ? readPackageVersion(dir) : null,
      pathTxt,
      binary: binaryInPackage(dir, platform, exists),
    });
  }

  const found = findElectron({ ...opts, packageDirs: candidates.map((c) => c.dir) });
  const onPath = found ? null : findElectron({ ...opts, packageDirs: [] })?.binary ?? null;
  return { found, candidates, onPath };
}

/** The diagnosis as lines a person can read, aligned and complete. */
export function electronProbeLines(diagnosis: ElectronDiagnosis): string[] {
  if (diagnosis.found) {
    return [`Electron: ${diagnosis.found.binary} (${diagnosis.found.source})`];
  }
  const lines = ["Electron was not found. Every place it was looked for:"];
  for (const c of diagnosis.candidates) {
    const marks = [
      c.packageJson ? `package ✓${c.version ? ` ${c.version}` : ""}` : "package ✗",
      c.pathTxt ? `path.txt "${c.pathTxt}"` : "path.txt ✗",
      c.binary ? "program ✓" : "program ✗",
    ].join("  ");
    lines.push(`  ${c.dir}  —  ${marks}`);
  }
  if (diagnosis.onPath) lines.push(`  on PATH: ${diagnosis.onPath}`);
  return lines;
}

/** This project's copy first, then the global ones. */
function defaultPackageDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const dirs: string[] = [];
  try {
    dirs.push(path.dirname(require.resolve("electron/package.json", { paths: [process.cwd(), __dirname] })));
  } catch (e) {
    /* not resolvable from here; fall through to the filesystem guesses */
  }
  dirs.push(path.join(__dirname, "..", "..", "node_modules", "electron"));
  dirs.push(path.join(process.cwd(), "node_modules", "electron"));
  dirs.push(...globalPackageDirs(platform, env, process.execPath));
  // The three project candidates above collapse to one directory whenever
  // `__dirname/../..` and the cwd are the same checkout, which is the normal case.
  // Repeats are not wrong, but they are not information either: they made a five-place
  // search read as a nine-place one, and a report that repeats itself reads as a bug.
  return [...new Set(dirs.map((d) => path.resolve(d)))];
}

/** `<pkg>/path.txt` names the executable inside `<pkg>/dist`. */
function binaryInPackage(dir: string, platform: NodeJS.Platform, exists: (f: string) => boolean): string | null {
  const guesses = () => [
    path.join(dir, "dist", platform === "win32" ? "electron.exe" : "electron"),
    path.join(dir, "dist", platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron"),
  ];
  try {
    const rel = fs.readFileSync(path.join(dir, "path.txt"), "utf8").trim();
    if (rel) {
      const binary = path.join(dir, "dist", rel);
      if (exists(binary)) return binary;
    }
  } catch (e) {
    /* no path.txt: fall back to the conventional names below */
  }
  return guesses().find(exists) ?? null;
}

function readPackageVersion(dir: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch (e) {
    return null;
  }
}

/**
 * Locate the Electron binary without importing electron.
 * Kept for callers that only want the path; `findElectron` carries the version too.
 */
export function findElectronBinary(): string | null {
  return findElectron()?.binary ?? null;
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
  const electron = findElectron();
  return {
    binary: electron?.binary ?? null,
    electronVersion: electron?.version ?? null,
    electronSource: electron?.source,
    mainBuilt: entry.mainBuilt,
    mainPath: entry.mainPath,
    platform: process.platform,
    display: process.env.DISPLAY || process.env.WAYLAND_DISPLAY || undefined,
    electronPackageWithoutBinary: electron ? false : Boolean(electronPackageWithoutBinary()),
  };
}
