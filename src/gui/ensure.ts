// ── Provisioning the window on first run ─────────────────────────────────────
//
// `minter --gui` used to be a set of instructions: install the devDependencies,
// build the app, then come back. That is a fine message and a poor first run — the
// operator asked for the window and got a to-do list. So `--gui` now provisions
// itself: it looks at what is on disk, and if the window cannot open it installs
// what is missing and compiles what is stale, once, saying what it is doing.
//
// What it will do by itself:
//   npm install --include=dev   when Electron or the dependencies are missing
//   npm run build               when dist/index.js is missing or older than src/
//   npm run build:app           when dist/gui/app/main.js is missing or stale
//
// What it will not do: invent permissions. Compiling writes inside the project, so
// a directory it cannot write to is named (with the exact command) rather than
// attempted — as is a machine with no npm at all. Nothing here runs when the app is
// packaged (it ships its own dist), when `--menu` was asked for, or when
// MINTER_GUI_NO_PROVISION=1 says someone else is managing the build.
//
// The decision is a pure function over a snapshot of the disk (planEnsure) and the
// side effect is one injected spawn (runEnsure), so the whole thing is tested
// without npm, without Electron and without a network.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { electronPackageWithoutBinary, findElectron, HELD_SCRIPTS_HINT } from "./launch";
import { approveArgs, electronHeldBy, type InstallPolicy } from "./install-policy";

/** Set to `1` to leave installation and building to whoever manages the machine. */
export const PROVISION_ENV = "MINTER_GUI_NO_PROVISION";

export interface WindowSnapshot {
  /** The project root: the directory with package.json in it. */
  root: string;
  /** dist/index.js — what every run in the window spawns. */
  cliPath: string;
  cliBuilt: boolean;
  cliMtime: number;
  /** dist/gui/app/main.js — the window itself. */
  mainPath: string;
  mainBuilt: boolean;
  mainMtime: number;
  /** Newest mtime across the sources a build reads (src/, tsconfig, renderer). */
  sourceMtime: number;
  /**
   * The renderer's files in dist/ are older than the copies in src/ (or absent).
   *
   * Its own fact, not a corollary of the window's: `build:app` copies the renderer
   * only after `preflight-electron` and the GUI compile both succeed, so a pull that
   * touched only HTML/CSS/JS could leave the window loading last week's page while
   * every timestamp the plan looked at said the build was current.
   */
  rendererStale: boolean;
  /** Does node_modules exist at all? */
  nodeModules: boolean;
  /** Is Electron resolvable (locally or globally)? See findElectron. */
  electronInstalled: boolean;
  /**
   * Is the electron *package* in node_modules, regardless of its program?
   *
   * Package present + program absent is its own state, and the one an npm that holds
   * install scripts leaves behind: `npm install` is satisfied, so it prints "up to
   * date", and the ~100 MB program the package downloads in its postinstall is
   * never fetched. Nothing to install — `npm rebuild electron` is the repair.
   */
  electronPackage: boolean;
  /** The version range package.json asks for, for a machine-wide install. */
  electronSpec: string;
  /** What this npm does with dependency install scripts, when it was probed. */
  installPolicy?: InstallPolicy;
  /** Are the TypeScript sources here at all? A packaged app ships without them. */
  hasSources: boolean;
  /** True when this process *is* Electron: the window is already running. */
  insideElectron: boolean;
  /** Can this process write inside `root`? A build needs to. */
  writable: boolean;
  /** npm on PATH, or null. */
  npm: string | null;
}

export interface EnsureStep {
  id: "install" | "electron-approve" | "electron-rebuild" | "build" | "build:app" | "renderer";
  /** One sentence for the terminal: why this is happening now. */
  why: string;
  command: string[];
  /** What the label says while it runs. */
  label: string;
  /**
   * The command that fixes the usual cause, printed if this step fails.
   *
   * `npm rebuild electron` cannot run an install script the npm is holding, so the
   * failure of that step is exactly where the approval belongs.
   */
  hint?: string;
}

export interface EnsurePlan {
  steps: EnsureStep[];
  /** Set when the plan cannot proceed; `hint` is the command to paste. */
  blocked: { why: string; hint: string } | null;
  /** Set when nothing was planned because provisioning is switched off. */
  skipped: string | null;
}

/**
 * Read the disk once, so `planEnsure` can stay pure.
 *
 * `distRoot` is where the compiled output lives: `dist` beside the project root for
 * a checkout, and the same shape inside a packaged app — which is why a packaged
 * app needs no steps at all (both files are there and nothing is newer).
 */
export function windowSnapshot(opts: {
  root?: string;
  distRoot?: string;
  electronInstalled?: boolean;
  /** Is the electron package in node_modules, whatever state its program is in? */
  electronPackage?: boolean;
  /**
   * Probe of what this npm does with dependency install scripts. Only asked for when the
   * package is present and its program is missing — that is the only state where the
   * answer changes what to do, and probing costs three npm invocations.
   */
  installPolicy?: () => InstallPolicy;
  npm?: string | null;
  insideElectron?: boolean;
  exists?: (p: string) => boolean;
  mtime?: (p: string) => number;
  writable?: (p: string) => boolean;
} = {}): WindowSnapshot {
  const exists = opts.exists ?? fs.existsSync;
  const mtime = opts.mtime ?? safeMtime;
  const root = opts.root ?? path.join(__dirname, "..", "..");
  const distRoot = opts.distRoot ?? path.join(root, "dist");
  const cliPath = path.join(distRoot, "index.js");
  const electronInstalled = opts.electronInstalled ?? Boolean(findElectron());
  const electronPackage =
    opts.electronPackage ??
    (Boolean(electronPackageWithoutBinary()) || exists(path.join(root, "node_modules", "electron", "package.json")));
  const mainPath = path.join(distRoot, "gui", "app", "main.js");

  return {
    root,
    cliPath,
    cliBuilt: exists(cliPath),
    cliMtime: mtime(cliPath),
    mainPath,
    mainBuilt: exists(mainPath),
    mainMtime: mtime(mainPath),
    sourceMtime: newestSourceMtime(root, mtime),
    rendererStale: rendererIsStale(root, mtime),
    nodeModules: exists(path.join(root, "node_modules")),
    electronInstalled,
    electronPackage,
    electronSpec: readElectronSpec(root),
    // Asked only in the one state where the answer changes the plan — package present,
    // program missing — because the probe is three npm invocations and every other state
    // has nothing to ask about.
    installPolicy: !electronInstalled && electronPackage && opts.installPolicy ? opts.installPolicy() : undefined,
    hasSources: exists(path.join(root, "src")),
    insideElectron: opts.insideElectron ?? Boolean((process.versions as Record<string, string | undefined>).electron),
    writable: opts.writable ? opts.writable(root) : canWrite(root),
    npm: opts.npm === undefined ? whichNpm() : opts.npm,
  };
}

/** The Electron range package.json asks for — pinned into a machine-wide install. */
function readElectronSpec(root: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const spec = pkg?.devDependencies?.electron ?? pkg?.dependencies?.electron;
    return typeof spec === "string" && spec.trim() ? spec.trim() : "latest";
  } catch (e) {
    return "latest";
  }
}

function safeMtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (e) {
    return 0;
  }
}

/** Best-effort write test: an unwritable root cannot be built into. */
function canWrite(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch (e) {
    return false;
  }
}

function whichNpm(): string | null {
  const names = process.platform === "win32" ? ["npm.cmd", "npm.exe"] : ["npm"];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch (e) {
        /* keep looking */
      }
    }
  }
  return null;
}

/**
 * Newest mtime of anything a build reads.
 *
 * Deliberately broad — `src/`, the tsconfigs and package.json — because a stale
 * build is the failure this exists to prevent, and rebuilding when nothing changed
 * costs a few seconds while a stale window costs an afternoon.
 */
/** Files under a directory, with their mtimes — injectable so tests need no disk. */
export type RendererLister = (dir: string) => { name: string; mtime: number }[];

/** Every file under `dir`, two levels deep (the renderer keeps its fonts in `fonts/`). */
function listRendererFiles(dir: string): { name: string; mtime: number }[] {
  const out: { name: string; mtime: number }[] = [];
  const walk = (base: string, prefix: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(base, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth > 0) walk(full, rel, depth - 1);
        continue;
      }
      try {
        out.push({ name: rel, mtime: fs.statSync(full).mtimeMs });
      } catch (e) {
        /* vanished between readdir and stat */
      }
    }
  };
  walk(dir, "", 1);
  return out;
}

/**
 * Is dist/gui/app/renderer behind src/gui/app/renderer?
 *
 * Compared file by file, because the page and its stylesheet are different files: the
 * window loads `index.html`, which was current, while `app.css` was a week old — and a
 * check that only looked at the page said everything was fine. A file in src/ with no
 * copy in dist/ counts as stale too; that is what adding a renderer file looks like.
 *
 * A copy with no sources beside it (a packaged build) is not stale for being alone.
 */
export function rendererIsStale(
  root: string,
  mtime: (p: string) => number,
  list: RendererLister = listRendererFiles
): boolean {
  return staleRendererFiles(root, mtime, list).length > 0;
}

/** Which files in dist/gui/app/renderer are behind src/ (or missing there). */
export function staleRendererFiles(
  root: string,
  mtime: (p: string) => number,
  list: RendererLister = listRendererFiles
): string[] {
  const srcDir = path.join(root, "src", "gui", "app", "renderer");
  const distDir = path.join(root, "dist", "gui", "app", "renderer");
  const src = list(srcDir).map((f) => ({ name: f.name, mtime: mtime(path.join(srcDir, f.name)) }));
  if (src.length === 0) return [];
  const dist = new Map(list(distDir).map((f) => [f.name, f.mtime]));
  const behind: string[] = [];
  for (const file of src) {
    const copied = dist.get(file.name);
    if (copied === undefined || file.mtime > copied + 1000) behind.push(file.name);
  }
  return behind;
}

function newestSourceMtime(root: string, mtime: (p: string) => number): number {
  let newest = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
        walk(full, depth + 1);
      } else if (/\.(ts|js|json|css|html)$/.test(entry.name)) {
        newest = Math.max(newest, mtime(full));
      }
    }
  };
  walk(path.join(root, "src"), 0);
  for (const file of ["package.json", "tsconfig.json", "tsconfig.gui.json"]) {
    newest = Math.max(newest, mtime(path.join(root, file)));
  }
  return newest;
}

/**
 * What (if anything) has to happen before the window can open.
 *
 * Order matters: dependencies first (the build needs `tsc`), then the CLI, then the
 * window — and each step is only planned when the thing it produces is missing or
 * older than a source it is built from.
 */
export function planEnsure(
  snap: WindowSnapshot,
  opts: { disabled?: boolean } = {}
): EnsurePlan {
  const disabled = opts.disabled ?? process.env[PROVISION_ENV] === "1";
  if (disabled) {
    return {
      steps: [],
      blocked: null,
      skipped: `${PROVISION_ENV}=1 — leaving the install and the build to you.`,
    };
  }
  // Already inside Electron: this *is* the window, and the CLI it spawns is the
  // one next to it. Nothing to install, nothing to compile.
  if (snap.insideElectron) return { steps: [], blocked: null, skipped: null };
  // A packaged build ships its own dist/ and no sources. Nothing can be rebuilt
  // here; either it is complete (no steps) or it is broken (named below).
  if (!snap.hasSources) {
    if (snap.mainBuilt) return { steps: [], blocked: null, skipped: null };
    return {
      steps: [],
      blocked: {
        why: "This copy has no sources and no compiled window — it is an incomplete package, not a stale checkout.",
        hint: "reinstall minter, or run it from a checkout and let --gui build: npm run build:app",
      },
      skipped: null,
    };
  }
  if (!snap.npm) {
    return {
      steps: [],
      blocked: {
        why: "npm is not on PATH, so the window's dependencies cannot be installed.",
        hint: "install Node.js (it brings npm), then: npm run setup:window",
      },
      skipped: null,
    };
  }

  const steps: EnsureStep[] = [];
  // 2 s of slack: a build that finished a moment ago must not look stale because
  // of timestamp granularity, or every launch would rebuild.
  const SLACK = 2000;
  const cliStale = !snap.cliBuilt || snap.sourceMtime > snap.cliMtime + SLACK;
  const appStale = !snap.mainBuilt || snap.sourceMtime > snap.mainMtime + SLACK;

  if (!snap.writable) {
    // A read-only copy (a system-wide `npm i -g minter`, a Nix store, a root-owned
    // checkout) cannot be compiled into, whatever we do. What it *can* still need
    // is the engine — and that is installable machine-wide without touching the
    // package, so `--gui` does that instead of asking.
    if (cliStale || appStale) {
      return {
        steps: [],
        blocked: {
          why: `${snap.root} is not writable by this user, so a stale build cannot be compiled there.`,
          hint: `npm run build && npm run build:app   (as a user who can write to ${snap.root})`,
        },
        skipped: null,
      };
    }
    if (!snap.electronInstalled) {
      return {
        steps: [
          {
            id: "install",
            why: "Electron is not installed, and this copy is read-only — installing it machine-wide",
            command: [snap.npm, "install", "-g", `electron@${snap.electronSpec}`],
            label: `installing Electron globally (electron@${snap.electronSpec})`,
          },
        ],
        blocked: null,
        skipped: null,
      };
    }
    return { steps: [], blocked: null, skipped: null };
  }

  // A missing *program* is not a missing package: when the package is there, an
  // install is a no-op ("up to date") and the repair is the rebuild planned below.
  if (!snap.nodeModules || (!snap.electronInstalled && !snap.electronPackage)) {
    steps.push({
      id: "install",
      why: !snap.nodeModules
        ? "the dependencies are not installed"
        : "Electron (the window's engine) is not installed",
      command: [snap.npm, "install", "--include=dev", "--no-audit", "--no-fund"],
      label: "installing dependencies",
    });
  }
  if (!snap.electronInstalled && snap.electronPackage) {
    // Ask npm whether the installer is being *held* rather than merely not run. When it
    // is, `npm approve-scripts` is the step that makes the next one possible — a rebuild
    // cannot run a script the policy is holding, so ordering matters: approve, then
    // rebuild.
    if (electronHeldBy(snap.installPolicy)) {
      steps.push({
        id: "electron-approve",
        why: `this npm holds dependency install scripts until they are approved, and Electron's is waiting (npm ${snap.installPolicy?.npmVersion})`,
        command: approveArgs(["electron"], snap.npm ?? "npm"),
        label: "approving Electron's install script (npm approve-scripts)",
      });
    }
    // The package is there and its program is not: installing again changes nothing
    // (`npm install` already believes the tree is complete), so the repair is to
    // re-run the package's own installer.
    steps.push({
      id: "electron-rebuild",
      why: "Electron's program is missing — the package is installed but the download its installer does never ran",
      command: [snap.npm, "rebuild", "electron"],
      label: "downloading Electron's program (npm rebuild electron)",
      hint: HELD_SCRIPTS_HINT,
    });
  }
  if (cliStale) {
    steps.push({
      id: "build",
      why: snap.cliBuilt ? "the CLI in dist/ is older than the sources" : "the CLI has not been compiled",
      command: [snap.npm, "run", "build"],
      label: "compiling the CLI",
    });
  }
  if (appStale) {
    steps.push({
      id: "build:app",
      why: snap.mainBuilt ? "the window in dist/ is older than the sources" : "the window has not been compiled",
      command: [snap.npm, "run", "build:app"],
      label: "compiling the window",
    });
  }
  // The page the window renders is copied, not compiled, and the copy is the only
  // thing this step does: no compiler, no Electron, nothing that can refuse. Planned
  // whenever the copies are behind the sources, including after a `build:app` that
  // stopped at its preflight.
  if (snap.rendererStale && snap.hasSources) {
    steps.push({
      id: "renderer",
      why: "the window's page in dist/ is older than the page in src/",
      command: [snap.npm, "run", "copy:renderer"],
      label: "copying the window's page (html, css, js, fonts)",
    });
  }
  return { steps, blocked: null, skipped: null };
}

/** Did this plan set out to make the engine work (rather than only to compile)? */
export function plannedEngineWork(plan: EnsurePlan): boolean {
  return plan.steps.some((s) => s.id === "install" || s.id === "electron-rebuild");
}

export type Runner = (command: string[], cwd: string) => { status: number | null; error?: Error };

/** Run the planned steps in order; stop at the first one that fails. */
export function runEnsure(
  plan: EnsurePlan,
  opts: { cwd: string; run?: Runner; log?: (line: string) => void }
): { ok: boolean; failed: EnsureStep | null; error: string | null } {
  const run = opts.run ?? defaultRunner;
  const log = opts.log ?? (() => {});
  for (const step of plan.steps) {
    log(step.label);
    const result = run(step.command, opts.cwd);
    if (result.error) return { ok: false, failed: step, error: result.error.message };
    if (result.status !== 0) {
      return { ok: false, failed: step, error: `${step.command.join(" ")} exited ${result.status ?? "unknown"}` };
    }
  }
  return { ok: true, failed: null, error: null };
}

/**
 * `npm install electron` on a cold cache is minutes of honest work; past this it is
 * a registry that stopped answering, and the run should say so instead of holding
 * the terminal open with npm's last line still on screen.
 */
export const INSTALL_TIMEOUT_MS = 15 * 60_000;

/** Inherit stdio: npm's own progress is the honest report of what it is doing. */
function defaultRunner(command: string[], cwd: string) {
  const [file, ...args] = command;
  const res = spawnSync(file, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
    timeout: INSTALL_TIMEOUT_MS,
    killSignal: "SIGTERM",
  });
  const err = res.error as NodeJS.ErrnoException | undefined;
  if (err?.code === "ETIMEDOUT") {
    return {
      status: null,
      error: new Error(`did not finish within ${Math.round(INSTALL_TIMEOUT_MS / 60_000)} minutes (a stalled download, or a registry that stopped answering)`),
    };
  }
  return { status: res.status, error: res.error };
}

/**
 * The `--gui` entry point's one call: provision if needed, and report what happened.
 *
 * Returns whether the window should be re-checked afterwards (true when steps ran).
 * Never throws: a failed install is a message and a fallback to the shell menu, not
 * a stack trace in front of someone who just asked for a window.
 */
export function ensureWindow(opts: {
  root?: string;
  distRoot?: string;
  electronInstalled?: boolean;
  electronPackage?: boolean;
  /** Probe the engine again after the steps ran. Injectable so tests need no Electron. */
  electronInstalledAfter?: () => boolean;
  /** Ask npm what it holds back. Live here; a stub in tests. */
  installPolicy?: () => InstallPolicy;
  log?: (line: string) => void;
  warn?: (line: string) => void;
  run?: Runner;
} = {}): { ok: boolean; plan: EnsurePlan; error: string | null } {
  const log = opts.log ?? ((line: string) => console.log(line));
  const warn = opts.warn ?? ((line: string) => console.error(line));
  const snap = windowSnapshot(opts);
  const plan = planEnsure(snap);
  if (plan.skipped) {
    log(`  ${plan.skipped}`);
    return { ok: true, plan, error: null };
  }
  if (plan.blocked) {
    warn(`\n  ${plan.blocked.why}`);
    warn(`  → ${plan.blocked.hint}\n`);
    return { ok: false, plan, error: plan.blocked.why };
  }
  if (!plan.steps.length) return { ok: true, plan, error: null };

  log(`  preparing the window: ${plan.steps.map((s) => s.why).join("; ")}`);
  const result = runEnsure(plan, { cwd: snap.root, run: opts.run, log: (label) => log(`  ${label}…`) });
  // An exit code is not an outcome. `npm rebuild electron` returns 0 when the npm is
  // holding install scripts: it runs, does nothing, and reports success. Trusting
  // that is how a run says "window ready" and then "Electron is not installed" two
  // lines later. So the thing we asked for is checked, and the failure is reported
  // where it happened.
  if (result.ok && plannedEngineWork(plan) && !(opts.electronInstalledAfter ?? (() => Boolean(findElectron()))())) {
    warn(`\n  ❌ the window's engine is still missing after ${plan.steps.map((s) => s.id).join(", ")}`);
    warn(`  → ${HELD_SCRIPTS_HINT}`);
    warn("  → npm rebuild electron                    (downloads the ~100 MB program)");
    warn("  the window will fall back to the shell menu until that succeeds\n");
    return { ok: false, plan, error: "Electron is still not installed after the repair step" };
  }
  if (!result.ok) {
    warn(`\n  ❌ ${result.error}`);
    if (result.failed?.hint) warn(`  → ${result.failed.hint}`);
    warn(`  → ${result.failed?.command.join(" ")}`);
    warn(`  the window will fall back to the shell menu until that succeeds\n`);
    return { ok: false, plan, error: result.error };
  }
  log("  window ready");
  return { ok: true, plan, error: null };
}
