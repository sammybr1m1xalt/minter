// ── what is wrong with this machine, and what would fix it ───────────────────
//
// `--update` was a builder: it pulled, then rebuilt whatever its plan said was
// stale. That answers "the code moved"; it does not answer "my install is broken".
// The two failures people actually report are the second kind — a `node_modules`
// that no longer matches the lockfile, an Electron whose postinstall never ran, a
// window whose page was never copied — and each of those has one command that
// repairs it. So the repair pass is its own thing: a list of facts about the
// machine, each with the command that fixes it, run by `--update` and printed
// (never run) by `--doctor`.
//
// Rules:
//   - a check never guesses. It reads files, and it says what it read.
//   - a fix is a command, not an action buried in code: whatever the pass runs, it
//     prints first, so the same repair can be typed by hand.
//   - diagnosis is read-only and safe to run anywhere. `--doctor` calls it and must
//     stay safe on a machine with no network, no wallet and no build.

import * as fs from "node:fs";
import * as path from "node:path";
import { HELD_SCRIPTS_HINT } from "./gui/launch";
import type { InstallPolicy } from "./gui/install-policy";

export type Level = "ok" | "warn" | "fail";

export interface Fix {
  /** One clause: why this command is the answer. */
  why: string;
  command: string[];
}

export interface Finding {
  /** Stable id: used to de-duplicate fixes across repair rounds. */
  id: string;
  level: Level;
  /** What is being looked at: "dependencies", "the CLI's build", "the window". */
  area: string;
  /** What is true, in one line, with the evidence in it. */
  detail: string;
  fix?: Fix;
}

export interface DiagnoseOptions {
  root: string;
  npm?: string | null;
  exists?: (p: string) => boolean;
  mtime?: (p: string) => number;
  /** Is Electron's package in node_modules? */
  electronPackage?: boolean;
  /** Can Electron's program actually be resolved? */
  electronProgram?: boolean;
  installPolicy?: InstallPolicy | null;
  /** Linux only: does the dynamic loader have a library this needs? */
  sharedLibrary?: (soname: string) => boolean;
  platform?: NodeJS.Platform;
  /** DISPLAY or WAYLAND_DISPLAY. */
  display?: string | undefined;
}

const fail = (id: string, area: string, detail: string, fix?: Fix): Finding => ({ id, level: "fail", area, detail, fix });
const warn = (id: string, area: string, detail: string, fix?: Fix): Finding => ({ id, level: "warn", area, detail, fix });

/** The renderer files a window build must have copied. Kept next to the check. */
export const RENDERER_FILES = ["index.html", "app.js", "view-model.js", "app.css"];

/**
 * The shared libraries Electron's process needs on Linux, by soname.
 *
 * Only the ones whose absence is a hard stop and whose presence is cheap to test:
 * the GUI toolkit, the NSS stack (crypto for the renderer), and the X libraries.
 * A false negative here costs a line of advice; a false positive would be a wrong
 * claim about someone's machine, so anything uncertain is not checked.
 */
export const LINUX_SONAMES = ["libgtk-3.so.0", "libnss3.so", "libX11.so.6"];

/** The usual package name for those libraries, per family. */
const LIB_PACKAGES: Record<string, string> = {
  "libgtk-3.so.0": "libgtk-3-0",
  "libnss3.so": "libnss3",
  "libX11.so.6": "libx11-6",
};

/** Every directory a loader would look in, for the cheap library probe. */
function systemLibDirs(platform: NodeJS.Platform): string[] {
  if (platform === "darwin") return ["/usr/lib", "/usr/local/lib", "/opt/homebrew/lib"];
  return [
    "/usr/lib/x86_64-linux-gnu",
    "/usr/lib/aarch64-linux-gnu",
    "/usr/lib64",
    "/usr/lib",
    "/lib/x86_64-linux-gnu",
    "/lib/aarch64-linux-gnu",
    "/lib64",
    "/lib",
    "/usr/local/lib",
  ];
}

function defaultSharedLibrary(platform: NodeJS.Platform) {
  return (soname: string): boolean => {
    for (const dir of systemLibDirs(platform)) {
      try {
        if (fs.existsSync(path.join(dir, soname))) return true;
      } catch (e) {
        /* unreadable directory is not a missing library */
      }
    }
    return false;
  };
}

/**
 * Read the machine. Returns one finding per thing that is wrong — or a single "ok"
 * finding when nothing is, so a caller never has to distinguish "clean" from
 * "did not run".
 */
export function diagnose(opts: DiagnoseOptions): Finding[] {
  const root = opts.root;
  const exists = opts.exists ?? ((p: string) => fs.existsSync(p));
  const mtime = opts.mtime ?? ((p: string) => {
    try {
      return fs.statSync(p).mtimeMs;
    } catch (e) {
      return 0;
    }
  });
  const npm = opts.npm ?? null;
  const platform = opts.platform ?? process.platform;
  const sharedLibrary = opts.sharedLibrary ?? defaultSharedLibrary(platform);
  const display = opts.display === undefined ? process.env.DISPLAY || process.env.WAYLAND_DISPLAY : opts.display;
  const at = (p: string) => path.join(root, p);
  const findings: Finding[] = [];
  const install: Fix | undefined = npm ? { why: "the packages on disk do not match package.json", command: [npm, "install", "--include=dev", "--no-audit", "--no-fund", "--no-save"] } : undefined;

  // 1. dependencies
  const nodeModules = at("node_modules");
  const lockfile = at("package-lock.json");
  const stamp = path.join(nodeModules, ".package-lock.json");
  if (!exists(nodeModules)) {
    if (install) findings.push(fail("deps-missing", "dependencies", "node_modules is not there — nothing is installed", install));
  } else if (exists(lockfile) && exists(stamp) && mtime(lockfile) > mtime(stamp) + 1000) {
    // The lockfile is the record of what *should* be installed; npm writes its copy
    // into .package-lock.json when it finishes. Lockfile newer = the tree is behind.
    if (install) findings.push(warn("deps-drift", "dependencies", "package-lock.json is newer than the installed tree", install));
  }
  // The compiler is the one binary every build needs and the one whose absence is a
  // confusing failure ("tsc: not found" from inside npm's script).
  if (exists(nodeModules) && !exists(path.join(nodeModules, "typescript", "package.json"))) {
    if (install) findings.push(fail("tsc-missing", "dependencies", "typescript is not installed, so nothing can be compiled", install));
  }

  // 2. the CLI's build
  const cli = at("dist/index.js");
  const sources = newestSource(root, mtime);
  const cliWall = path.join(root, "dist", "update-cli.js");
  if (!exists(cli) || !exists(cliWall)) {
    findings.push(fail("cli-missing", "the CLI's build", exists(cli) ? "dist/ is a partial build — the updater is there and the CLI is not" : "dist/index.js is not there", npm ? { why: "the CLI has not been compiled", command: [npm, "run", "build"] } : undefined));
  } else if (sources > mtime(cli) + 2000) {
    findings.push(warn("cli-stale", "the CLI's build", "src/ is newer than dist/", npm ? { why: "the sources changed after the last build", command: [npm, "run", "build"] } : undefined));
  }

  // 3. the window
  const main = at("dist/gui/app/main.js");
  const page = at("dist/gui/app/renderer");
  const missingPages = RENDERER_FILES.filter((f) => !exists(path.join(page, f)));
  const windowFix = npm ? { why: "the window is compiled and its page copied by one command", command: [npm, "run", "build:app"] } : undefined;
  if (!exists(main)) {
    findings.push(fail("window-missing", "the window", "dist/gui/app/main.js is not there — `--gui` has nothing to launch", windowFix));
  } else if (missingPages.length > 0) {
    findings.push(fail("window-page-missing", "the window", `the page in dist/ is incomplete: ${missingPages.join(", ")}`, windowFix));
  } else if (sources > Math.min(...RENDERER_FILES.map((f) => mtime(path.join(page, f))), mtime(main)) + 2000) {
    findings.push(warn("window-stale", "the window", "src/ is newer than the compiled window", windowFix));
  }

  // 4. Electron's program
  if (opts.electronPackage && !opts.electronProgram) {
    const policy = opts.installPolicy ?? null;
    const held = Boolean(policy && (policy.ignoreScripts || policy.pending.length > 0));
    findings.push(
      fail(
        "electron-program",
        "the window's engine",
        held
          ? `Electron's package is installed and its program is not: ${policy!.ignoreScripts ? "ignore-scripts is set" : "this npm holds install scripts"} (npm ${policy!.npmVersion ?? "unknown"})`
          : "Electron's package is installed and its program is not — its download never ran",
        npm ? { why: held ? "the held script is Electron's own download" : "the download is a rebuild, not an install", command: [npm, "rebuild", "electron", "--foreground-scripts"] } : undefined
      )
    );
  }

  // 5. what a desktop window needs that no command in this repository provides
  if (platform === "linux" && opts.electronProgram) {
    const missing = LINUX_SONAMES.filter((name) => !sharedLibrary(name));
    if (missing.length > 0) {
      const packages = missing.map((so) => LIB_PACKAGES[so] ?? so).join(" ");
      findings.push(
        warn(
          "system-libs",
          "the window's engine",
          `the loader cannot find ${missing.join(", ")} — Electron will fail to start`,
          { why: "install the system libraries (Debian/Ubuntu names)", command: ["sudo", "apt-get", "install", "-y", packages] }
        )
      );
    }
    if (!display) {
      findings.push(warn("no-display", "the window's engine", "no DISPLAY or WAYLAND_DISPLAY in this session, so a window has nowhere to open", { why: "run inside a session, or under a virtual display", command: ["xvfb-run", "-a", "npm", "start", "--", "--gui"] }));
    }
  }

  return findings.length ? findings : [{ id: "clean", level: "ok", area: "everything checked", detail: "dependencies, the CLI's build, the window and its engine are all current" }];
}

/** The newest mtime under src/, plus the files a build depends on beside it. */
function newestSource(root: string, mtime: (p: string) => number): number {
  let newest = 0;
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) walk(full, depth - 1);
        continue;
      }
      if (/\.(ts|js|json|css|html)$/.test(entry.name)) newest = Math.max(newest, mtime(full));
    }
  };
  walk(path.join(root, "src"), 6);
  for (const file of ["package.json", "tsconfig.json"]) newest = Math.max(newest, mtime(path.join(root, file)));
  return newest;
}

export interface RepairRun {
  /** The fixes actually attempted, in order, with what the command returned. */
  ran: { finding: Finding; ok: boolean; error?: string }[];
  /** What is still wrong afterwards. */
  remaining: Finding[];
}

export interface RepairOptions extends DiagnoseOptions {
  /** Run one command. Injected: a unit test must not install anything. */
  run: (command: string[], cwd: string) => { status: number | null; stdout?: string; error?: Error };
  log?: (line: string) => void;
  /** Re-read the machine after each round; the default re-runs `diagnose`. */
  diagnose?: (opts: DiagnoseOptions) => Finding[];
  /** Rounds. One is usually enough; a repair can reveal a second problem. */
  rounds?: number;
}

/**
 * Diagnose, fix what has a command, and check again.
 *
 * Every command is printed before it runs, so the same repair can be done by hand,
 * and a fix is never attempted twice — a command that fails twice is a command that
 * needs a person, and looping on it is how a self-healing tool becomes a hang.
 */
export function repair(opts: RepairOptions): RepairRun {
  const read = opts.diagnose ?? diagnose;
  const attempted = new Set<string>();
  const ran: RepairRun["ran"] = [];
  const rounds = opts.rounds ?? 3;
  for (let round = 0; round < rounds; round++) {
    const findings = read(opts).filter((f) => f.level !== "ok");
    const todo = findings.filter((f) => f.fix && !attempted.has(`${f.id}:${f.fix.command.join(" ")}`));
    if (todo.length === 0) break;
    for (const finding of todo) {
      const fix = finding.fix!;
      attempted.add(`${finding.id}:${fix.command.join(" ")}`);
      opts.log?.(`  ${finding.area}: ${fix.why} → ${fix.command.join(" ")}`);
      const result = opts.run(fix.command, opts.root);
      const ok = result.status === 0;
      ran.push({ finding, ok, error: ok ? undefined : result.error?.message ?? `exited ${result.status ?? "unknown"}` });
      if (!ok) opts.log?.(`    ✗ ${ran[ran.length - 1].error}`);
    }
  }
  const remaining = read(opts).filter((f) => f.level !== "ok");
  return { ran, remaining };
}

/** The line `--update` prints for a fix it declined to run: the command, for a person. */
export function unrepairable(finding: Finding): string | null {
  if (finding.fix) return `${finding.fix.command.join(" ")}   (${finding.fix.why})`;
  return null;
}

/** The one-line repair advice for a state no command here can fix. */
export function adviceFor(finding: Finding): string | null {
  if (finding.id === "electron-program") return HELD_SCRIPTS_HINT;
  return unrepairable(finding);
}
