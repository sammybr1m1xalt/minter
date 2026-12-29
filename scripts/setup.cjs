#!/usr/bin/env node
// ── First-run setup ──────────────────────────────────────────────────────────
//
// "Clone, then what?" — this answers it in one command, and repairs what it can
// without asking. It is idempotent: on a ready machine it prints a short summary
// and does nothing, so `npm run app` can call it every time.
//
// What it checks, in order of who needs it:
//
//   everyone   Node >= 18, npm dependencies, a built dist/
//   the window also Electron (a devDependency), the GTK/NSS system libraries,
//              and a display
//   site probes a Chrome/Chromium binary — but only that path needs one
//
// Policy, deliberately: it may install npm packages by itself (`--auto`), but it
// never asks for a password. System packages are installed only when it already
// has the right to (root, or passwordless sudo); otherwise it prints the exact
// command for you to paste. `--system` opts into an interactive sudo prompt.
//
// No dependency of its own is used here — it has to run before `npm install`.

"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

// ── pure helpers (tested in test/setup-script.test.ts) ───────────────────────

/** Node major version from a `process.version`-style string. */
function nodeMajor(version) {
  return Number(String(version).replace(/^v/, "").split(".")[0]);
}

function nodeOk(version) {
  return nodeMajor(version) >= 18;
}

/**
 * Library sonames a loader reported as missing.
 * `ldd` prints lines like `\tlibgtk-3.so.0 => not found`.
 */
function missingLibs(lddOutput) {
  const out = new Set();
  for (const line of String(lddOutput).split("\n")) {
    const m = line.match(/^\s*(\S+)\s*=>\s*not found/);
    if (m) out.add(m[1]);
  }
  return [...out].sort();
}

// soname → package name, per package manager. Debian's t64 transition (Ubuntu
// 24.04) renamed a few; those are handled by the second name.
const LIB_PACKAGES = {
  "libgtk-3.so.0": { apt: "libgtk-3-0", dnf: "gtk3", pacman: "gtk3", zypper: "gtk3", apk: "gtk+3.0" },
  "libnss3.so": { apt: "libnss3", dnf: "nss", pacman: "nss", zypper: "mozilla-nss", apk: "nss" },
  "libnspr4.so": { apt: "libnspr4", dnf: "nspr", pacman: "nspr", zypper: "mozilla-nspr", apk: "nspr" },
  "libasound.so.2": { apt: "libasound2t64", aptAlt: "libasound2", dnf: "alsa-lib", pacman: "alsa-lib", zypper: "alsa-lib", apk: "alsa-lib" },
  "libgbm.so.1": { apt: "libgbm1", dnf: "mesa-libgbm", pacman: "mesa", zypper: "libgbm1", apk: "mesa-gbm" },
  "libdrm.so.2": { apt: "libdrm2", dnf: "libdrm", pacman: "libdrm", zypper: "libdrm2", apk: "libdrm" },
  "libxss.so.1": { apt: "libxss1", dnf: "libXScrnSaver", pacman: "libxss", zypper: "libXScrnSaver1", apk: "libxscrnsaver" },
  "libxtst.so.6": { apt: "libxtst6", dnf: "libXtst", pacman: "libxtst", zypper: "libXtst6", apk: "libxtst" },
  "libatspi.so.0": { apt: "libatspi2.0-0t64", aptAlt: "libatspi2.0-0", dnf: "at-spi2-core", pacman: "at-spi2-core", zypper: "at-spi2-core", apk: "at-spi2-core" },
  "libatk-bridge-2.0.so.0": { apt: "libatk-bridge2.0-0t64", aptAlt: "libatk-bridge2.0-0", dnf: "at-spi2-atk", pacman: "at-spi2-atk", zypper: "at-spi2-atk", apk: "at-spi2-atk" },
  "libatk-1.0.so.0": { apt: "libatk1.0-0t64", aptAlt: "libatk1.0-0", dnf: "atk", pacman: "atk", zypper: "atk", apk: "atk" },
  "libnotify.so.4": { apt: "libnotify4", dnf: "libnotify", pacman: "libnotify", zypper: "libnotify4", apk: "libnotify" },
  "libcups.so.2": { apt: "libcups2t64", aptAlt: "libcups2", dnf: "cups-libs", pacman: "libcups", zypper: "libcups2", apk: "cups-libs" },
  "libexpat.so.1": { apt: "libexpat1", dnf: "expat", pacman: "expat", zypper: "libexpat1", apk: "expat" },
  "libxkbcommon.so.0": { apt: "libxkbcommon0", dnf: "libxkbcommon", pacman: "libxkbcommon", zypper: "libxkbcommon0", apk: "libxkbcommon" },
  "libpango-1.0.so.0": { apt: "libpango-1.0-0", dnf: "pango", pacman: "pango", zypper: "pango", apk: "pango" },
  "libcairo.so.2": { apt: "libcairo2", dnf: "cairo", pacman: "cairo", zypper: "cairo", apk: "cairo" },
  "libX11-xcb.so.1": { apt: "libx11-xcb1", dnf: "libX11-xcb", pacman: "libx11", zypper: "libX11-xcb1", apk: "libx11" },
  "libxshmfence.so.1": { apt: "libxshmfence1", dnf: "libxshmfence", pacman: "libxshmfence", zypper: "libxshmfence1", apk: "libxshmfence" },
  "libsecret-1.so.0": { apt: "libsecret-1-0", dnf: "libsecret", pacman: "libsecret", zypper: "libsecret-1-0", apk: "libsecret" },
};

/** `apt-get` installs Debian packages; the table column is called `apt`. */
function familyOf(pm) {
  return pm === "apt-get" ? "apt" : pm;
}

/** Package name for a missing soname, or null when it is not in the table. */
function packageFor(lib, pm) {
  const entry = LIB_PACKAGES[lib];
  if (!entry) return null;
  return entry[familyOf(pm)] || null;
}

/** The packages to install for a set of missing sonames, deduped and sorted. */
function packagesForLibs(libs, pm) {
  const set = new Set();
  const unknown = [];
  for (const lib of libs) {
    const pkg = packageFor(lib, pm);
    if (pkg) set.add(pkg);
    else unknown.push(lib);
  }
  return { packages: [...set].sort(), unknown };
}

/** The command that installs `pkgs` with `pm`, with or without sudo. */
function installCommand(pm, pkgs, { sudo = true } = {}) {
  const prefix = sudo ? ["sudo"] : [];
  switch (pm) {
    case "apt-get":
      return [...prefix, "apt-get", "install", "-y", ...pkgs];
    case "dnf":
      return [...prefix, "dnf", "install", "-y", ...pkgs];
    case "zypper":
      return [...prefix, "zypper", "install", "-y", ...pkgs];
    case "pacman":
      return [...prefix, "pacman", "-S", "--noconfirm", ...pkgs];
    case "apk":
      return [...prefix, "apk", "add", ...pkgs];
    default:
      return [...prefix, "sh", "-c", `# no package manager detected; install: ${pkgs.join(" ")}`];
  }
}

// ── environment probes ───────────────────────────────────────────────────────

function has(bin) {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [bin], { stdio: "ignore" });
  return r.status === 0;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return null;
  }
}

const c = {
  dim: (s) => s,
  bold: (s) => s,
  green: (s) => s,
  red: (s) => s,
  yellow: (s) => s,
  cyan: (s) => s,
};
if (process.stdout.isTTY && !process.env.NO_COLOR) {
  c.dim = (s) => `\x1b[2m${s}\x1b[0m`;
  c.bold = (s) => `\x1b[1m${s}\x1b[0m`;
  c.green = (s) => `\x1b[32m${s}\x1b[0m`;
  c.red = (s) => `\x1b[31m${s}\x1b[0m`;
  c.yellow = (s) => `\x1b[33m${s}\x1b[0m`;
  c.cyan = (s) => `\x1b[36m${s}\x1b[0m`;
}

const log = (...a) => console.log(...a);
const ok = (what) => log(`  ${c.green("✓")} ${what}`);
const warn = (what) => log(`  ${c.yellow("!")} ${what}`);
const bad = (what) => log(`  ${c.red("✗")} ${what}`);
const hint = (what) => log(`      ${c.dim(what)}`);

// ── steps ────────────────────────────────────────────────────────────────────

const pkg = readJson(path.join(ROOT, "package.json")) || {};
const { DIST_ARTIFACTS, distBuilt } = require("./lib/dist-artifacts.cjs");
/**
 * One wording for the held-install-script state, shared with the CLI: three causes,
 * three commands.
 *
 * Read from dist/ rather than duplicated, because a second copy of advice drifts. When
 * dist/ has not been built yet the fallback is deliberately the *narrower* sentence — a
 * true instruction and nothing more — rather than a stale paraphrase of the full one.
 */
function heldScriptsHint() {
  try {
    return require(path.join(__dirname, "..", "dist", "gui", "launch.js")).HELD_SCRIPTS_HINT;
  } catch (e) {
    return "npm rebuild electron --foreground-scripts   (shows why the download did not happen)";
  }
}

const FLAGS = new Set(process.argv.slice(2).filter((a) => a.startsWith("--")));
const WANT_WINDOW = FLAGS.has("--window") || FLAGS.has("--app");
const AUTO = FLAGS.has("--auto");
const ALLOW_SUDO = FLAGS.has("--system");
const QUIET = FLAGS.has("--quiet");

const problems = []; // things the user must do
const todo = []; // commands to print at the end
let didWork = false; // did this run install or build anything?

function npmTool() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function runNpm(args, why) {
  didWork = true;
  log(`\n${c.cyan("→")} ${why}`);
  log(c.dim(`  ${["npm", ...args].join(" ")}`));
  const r = spawnSync(npmTool(), args, { cwd: ROOT, stdio: "inherit" });
  return r.status === 0;
}

function missingModules(names) {
  return names.filter((n) => !fs.existsSync(path.join(ROOT, "node_modules", n, "package.json")));
}

function stepNode() {
  if (nodeOk(process.version)) {
    ok(`Node ${process.versions.node}`);
    return true;
  }
  bad(`Node ${process.versions.node} is too old — this needs Node 18 or newer`);
  hint("https://nodejs.org  (or `nvm install 20`)");
  problems.push("install Node 18+");
  return false;
}

function stepDeps() {
  const deps = Object.keys(pkg.dependencies || {});
  const devNeeded = ["typescript"]; // dist/ is built with tsc
  const missing = missingModules([...deps, ...devNeeded]);
  if (!missing.length) {
    ok(`${deps.length} runtime dependencies present`);
    return true;
  }
  warn(`missing npm packages: ${missing.join(", ")}`);
  if (AUTO && runNpm(["install"], "installing dependencies")) {
    if (!missingModules([...deps, ...devNeeded]).length) {
      ok("dependencies installed");
      return true;
    }
  }
  if (!AUTO) todo.push("npm install");
  problems.push("npm dependencies");
  return false;
}

function stepBuild() {
  if (distBuilt()) {
    ok("CLI built (dist/index.js)");
    return true;
  }
  const absent = DIST_ARTIFACTS.filter((f) => !fs.existsSync(f)).map((f) => path.relative(ROOT, f));
  warn(absent.length === DIST_ARTIFACTS.length ? "the CLI has not been built yet" : `the build is incomplete (missing ${absent.join(", ")})`);
  if (AUTO && runNpm(["run", "build"], "building the CLI")) {
    if (distBuilt()) {
      ok("CLI built");
      return true;
    }
  }
  if (!AUTO) todo.push("npm run build");
  problems.push("built CLI");
  return false;
}

/**
 * An Electron that is not this project's devDependency still runs the window: a
 * global npm install or a distro package is fine. Only when there is none anywhere
 * is installing one the answer.
 */
function systemElectron() {
  const names = process.platform === "win32" ? ["electron.exe", "electron.cmd"] : ["electron"];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch (e) {
        /* ignore an unreadable PATH entry */
      }
    }
  }
  const prefixes = [process.env.npm_config_prefix, path.dirname(path.dirname(process.execPath)), "/usr/local", "/usr"]
    .filter(Boolean);
  for (const prefix of prefixes) {
    const dir =
      process.platform === "win32"
        ? path.join(prefix, "node_modules", "electron")
        : path.join(prefix, "lib", "node_modules", "electron");
    try {
      if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    } catch (e) {
      /* keep looking */
    }
  }
  return null;
}

/**
 * The Electron version this checkout pins in package-lock.json.
 *
 * Why this exists: `npm install electron` (and `npm install --save-dev electron`)
 * resolves the `>=41.0.0` range in package.json to the newest published major and
 * **writes that resolved spec back into package.json**, plus a new
 * package-lock.json. The lockfile pins 41.7.1, so "newest" is never the same
 * version — which means every run of this step left package.json modified in the
 * working tree, and the next `git pull` had a tracked file to reconcile: git either
 * refuses ("local changes would be overwritten") or folds it into a merge commit.
 *
 * Installing the *locked* version with --no-save leaves both manifests exactly as
 * the repository declares them. Verified: with --no-save, npm touches neither
 * package.json nor package-lock.json.
 */
function pinnedElectron() {
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
    const v = lock && lock.packages && lock.packages["node_modules/electron"] && lock.packages["node_modules/electron"].version;
    if (typeof v === "string" && /^\d+\.\d+\.\d+/.test(v)) return v;
  } catch (e) {
    /* no lockfile, or unreadable: fall through to the plain name */
  }
  return null;
}

/** Is the electron *program* there, not just its package? Its postinstall fetches it. */
function electronBinaryPresent() {
  return electronProgram().bin !== null;
}

function stepElectron() {
  if (missingModules(["electron"]).length === 0) {
    if (!electronBinaryPresent()) {
      // The package is installed, the ~100 MB program it downloads afterwards is
      // not, and no amount of installing again will change that: npm runs no
      // install script here. Say which switch is responsible, because "npm run
      // setup:window" would land the operator in exactly this message again.
      bad("Electron's package is installed, but its program never downloaded");
      hint("this npm holds install scripts until approved:");
      hint("  " + heldScriptsHint());
      hint("  npm rebuild electron                   # runs node install.js, ~100 MB");
      problems.push("Electron binary (install scripts held by npm)");
      return false;
    }
    ok("Electron present (the window)");
    return true;
  }
  const elsewhere = systemElectron();
  if (elsewhere) {
    ok(`Electron present (the window): ${elsewhere}`);
    return true;
  }
  warn("Electron is not installed — only the window needs it");
  if (AUTO) {
    log(c.dim("  ~100 MB download; the CLI does not need it"));
    // --no-save, pinned to the lockfile: this step must not edit a tracked file.
    const pinned = pinnedElectron();
    const args = ["install", "--no-save", pinned ? `electron@${pinned}` : "electron"];
    const why = pinned ? `installing Electron ${pinned} (the version the lockfile pins)` : "installing Electron";
    if (runNpm(args, why)) {
      if (missingModules(["electron"]).length === 0) {
        ok("Electron installed");
        return true;
      }
    }
  }
  // Not `npm install -D electron`: that rewrites package.json and the next pull
  // has a conflict to resolve. --no-save keeps the checkout clean.
  hint(`npm install --no-save electron${pinnedElectron() ? `@${pinnedElectron()}` : ""}   # the window needs it; the CLI does not`);
  problems.push("Electron");
  return false;
}

/**
 * Where Electron's *program* is, asked the way Electron itself asks.
 *
 * `path.txt` (written by electron's `install.js`) names the executable inside
 * `dist/`; guessing `dist/electron` is only right on some platforms. Reporting
 * "cannot inspect Electron's libraries" while the step above has just said
 * "Electron present" is the worst of both: the reader cannot tell whether the
 * window will open. So both questions are answered by this one function.
 */
function electronProgram(root = ROOT) {
  const dir = path.join(root, "node_modules", "electron");
  const dist = path.join(dir, "dist");
  let rel = null;
  try {
    rel = fs.readFileSync(path.join(dir, "path.txt"), "utf8").trim() || null;
  } catch (e) {
    /* no path.txt: fall back to the platform's conventional name */
  }
  const conventional =
    process.platform === "win32"
      ? ["electron.exe"]
      : process.platform === "darwin"
        ? ["Electron.app/Contents/MacOS/Electron", "electron"]
        : ["electron"];
  const tried = [];
  for (const name of [rel, ...conventional].filter(Boolean)) {
    const candidate = path.join(dist, name);
    tried.push(candidate);
    if (fs.existsSync(candidate)) return { bin: candidate, tried };
  }
  return { bin: null, tried };
}

function detectPm() {
  for (const pm of ["apt-get", "dnf", "zypper", "pacman", "apk"]) if (has(pm)) return pm;
  return null;
}

function stepSystemLibs() {
  if (process.platform !== "linux") {
    ok(`system libraries (${process.platform}: none needed)`);
    return true;
  }
  const { bin, tried } = electronProgram();
  if (!bin) {
    // Name what was looked for: "cannot inspect" with no paths leaves the reader
    // with nothing to check and no way to tell this from a broken install.
    warn("no Electron program to inspect");
    hint(`looked for: ${tried.join(", ") || path.join(ROOT, "node_modules", "electron", "dist")}`);
    hint("npm rebuild electron   # its postinstall is what downloads it");
    return true;
  }
  const ldd = spawnSync("ldd", [bin], { encoding: "utf8" });
  const missing = missingLibs(ldd.stdout || "");
  if (!missing.length) {
    ok("Electron's shared libraries are all resolvable");
    return true;
  }

  const pm = detectPm();
  const { packages, unknown } = packagesForLibs(missing, pm || "apt-get");
  bad(`${missing.length} system librar${missing.length === 1 ? "y is" : "ies are"} missing for the window: ${missing.join(", ")}`);
  if (unknown.length) hint(`not in my table, install their provider manually: ${unknown.join(", ")}`);

  if (!pm) {
    hint("no package manager detected — install the libraries listed above");
    problems.push("system libraries");
    return false;
  }

  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const canSudo = !isRoot && spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0;
  const cmd = installCommand(pm, packages, { sudo: !isRoot });

  // Root or a passwordless sudo is "already allowed". Anything else needs a
  // human, and a setup script must never sit waiting on a password prompt.
  if ((isRoot || canSudo) && AUTO) {
    didWork = true;
    log(`\n${c.cyan("→")} installing system libraries (${pm})`);
    log(c.dim(`  ${cmd.join(" ")}`));
    const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" });
    if (r.status === 0) {
      ok("system libraries installed");
      return true;
    }
    warn("that install did not finish — try it yourself:");
  } else if (ALLOW_SUDO && !isRoot) {
    didWork = true;
    log(`\n${c.cyan("→")} installing system libraries (${pm}) — sudo may ask for your password`);
    log(c.dim(`  ${cmd.join(" ")}`));
    const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" });
    if (r.status === 0) {
      ok("system libraries installed");
      return true;
    }
  }

  log("");
  hint(`paste this to install them:  ${cmd.join(" ")}`);
  hint("or run:  npm run setup:window -- --system     # lets sudo prompt");
  problems.push("system libraries");
  return false;
}

function stepDisplay() {
  if (process.platform !== "linux") return true;
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    ok("a display is available");
    return true;
  }
  warn("no DISPLAY — the window cannot open in this session (headless box, SSH, container)");
  hint("over SSH: ssh -X, or `xvfb-run -a npm run app`");
  hint("no display? `npm start -- --menu` gives the same actions as a shell menu");
  return true; // a warning, not a blocker: the CLI still works
}

function stepBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  ].filter(Boolean);
  const found = candidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch (e) {
      return false;
    }
  });
  if (found) {
    ok(`Chrome/Chromium for site probes (${found})`);
    return true;
  }
  warn("no Chrome/Chromium — only the browser site probe needs one (--site-plan --browser)");
  hint("install Chrome, or: npx playwright install chromium  then set CHROME_PATH");
  return true; // optional
}

// ── main ─────────────────────────────────────────────────────────────────────

function main() {
  const t0 = Date.now();
  if (!QUIET) {
    log(c.bold(`\nminter setup${WANT_WINDOW ? " (with the window)" : ""}`));
    log(c.dim(`  ${ROOT}`));
    log("");
  } else {
    log("");
  }

  const nodeFine = stepNode();
  if (!nodeFine) return finish();
  const depsFine = stepDeps();
  if (depsFine) stepBuild();
  else problems.push("built CLI");
  stepBrowser();

  if (WANT_WINDOW) {
    log("");
    if (stepElectron()) {
      const libsFine = stepSystemLibs();
      if (!libsFine) problems.push("system libraries");
      stepDisplay();
    }
  }

  if (!QUIET && !problems.length) log(c.dim(`\n  ready in ${Date.now() - t0}ms`));
  finish();
}

function finish() {
  const unique = [...new Set(problems)];
  log("");
  if (!unique.length) {
    log(`  ${c.green("ready.")} ${WANT_WINDOW ? "`npm run app` opens the window." : "`npm start -- --help` lists the CLI."}`);
    if (!QUIET) {
      log(
        c.dim(
          didWork
            ? "\n  installed and built what was missing; re-run any time, it is idempotent.\n"
            : "\n  nothing was installed; everything above was already present.\n"
        )
      );
    }
    process.exit(0);
  }
  log(`  ${c.yellow("not ready:")} ${unique.join(", ")}`);
  if (todo.length) hint(`run: ${todo.join(" && ")}`);
  if (!todo.length && unique.includes("system libraries")) {
    hint("system packages are the only thing left — see the command above");
  }
  log("");
  process.exit(1);
}

if (require.main === module) main();

module.exports = {
  nodeMajor,
  nodeOk,
  pinnedElectron,
  electronProgram,
  missingLibs,
  packageFor,
  packagesForLibs,
  installCommand,
  familyOf,
  LIB_PACKAGES,
};
