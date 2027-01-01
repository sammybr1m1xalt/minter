#!/usr/bin/env node
// The one way in.
//
//   npm start -- --help            the CLI
//   npm start -- --gui             the window
//   npm run app                    the same thing, without typing the flag
//
// A fresh clone has no dist/, so `node dist/index.js` would fail before it could
// explain itself. This shim looks at what exists, builds only what is missing
// (once), and then hands off to the real CLI with the user's arguments untouched.
// It never installs anything the CLI needs that the window does not: the window's
// pieces are only touched when --gui is on the command line.
//
// Escape hatch: MINTER_SKIP_AUTOBUILD=1 runs the CLI as-is. Nothing here changes
// how `minter` behaves with dist/ already present — it checks a few paths and
// spawns, which is a few milliseconds.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "index.js");
// index.js lazily requires this for --gui; a dist/ with one but not the other is a
// partial build, and running it fails at the worst moment (after the "opening the
// window" line). Treated as "not built yet" so it gets rebuilt instead.
const CLI_LAUNCH = path.join(ROOT, "dist", "gui", "launch.js");
const ARTIFACTS = [CLI, CLI_LAUNCH];
const GUI_MAIN = path.join(ROOT, "dist", "gui", "app", "main.js");
const GUI_HTML = path.join(ROOT, "dist", "gui", "app", "renderer", "index.html");
const SETUP = path.join(ROOT, "scripts", "setup.cjs");

const exists = (p) => {
  try {
    return fs.existsSync(p);
  } catch (e) {
    return false;
  }
};

/** npm/npx are .cmd shims on Windows; spawnSync needs the extension there. */
const tool = (name) => (process.platform === "win32" ? `${name}.cmd` : name);

/**
 * What has to happen before the CLI can run.
 *
 * Pure on purpose: every branch below is a case a person actually hits (fresh
 * clone, built CLI with no window, half-built window), and a wrong answer here is
 * the "nothing happens" failure this project keeps having to unlearn.
 */
function plan({ wantsGui, distExists, guiExists, depsReady, electronReady, skip }) {
  if (skip) return [];
  const steps = [];
  // setup.cjs installs missing npm packages and builds dist/index.js; --window
  // adds the Electron check and the system-library/display report.
  const setupNeeded = !depsReady || !distExists || (wantsGui && !electronReady);
  if (setupNeeded) steps.push("setup");
  // dist/gui/app is compiled by build:app, which setup does not do (the CLI must
  // be buildable with no Electron installed).
  if (wantsGui && !guiExists) steps.push("build:app");
  return steps;
}

/** The user's arguments, minus the `--` npm leaves behind. */
function userArgs(argv) {
  const rest = argv.slice(2);
  return rest[0] === "--" ? rest.slice(1) : rest;
}

function note(text) {
  process.stderr.write(`  ${text}\n`);
}

function run(command, args, why) {
  note(why);
  const r = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });
  return r.status === 0;
}

function main() {
  const args = userArgs(process.argv);
  const wantsGui = args.includes("--gui") || args.includes("--app");
  const skip = process.env.MINTER_SKIP_AUTOBUILD === "1";

  const steps = plan({
    wantsGui,
    distExists: ARTIFACTS.every(exists),
    guiExists: exists(GUI_MAIN) && exists(GUI_HTML),
    depsReady: exists(path.join(ROOT, "node_modules", "typescript")),
    electronReady: exists(path.join(ROOT, "node_modules", "electron")),
    skip,
  });

  if (steps.length) {
    const what = steps.includes("setup") && wantsGui ? "and the window" : "";
    note(`first run — building what minter needs${what ? ` ${what}` : ""} (one time, ~15s)…`);
  }

  if (steps.includes("setup")) {
    const setupArgs = [SETUP, "--auto", "--quiet", ...(wantsGui ? ["--window"] : [])];
    // A non-zero setup still leaves a usable CLI in the common case (a display that
    // cannot be found, a system library it can only print a command for), so the
    // exit code is deliberately not fatal: the missing dist/ check below is.
    run(process.execPath, setupArgs, "checking the machine…");
  }

  if (steps.includes("build:app")) {
    if (!exists(path.join(ROOT, "node_modules", "typescript"))) {
      note("cannot build the window: TypeScript is missing. Run: npm install");
    } else if (!run(tool("npm"), ["run", "build:app"], "compiling the window…")) {
      note("the window did not compile — the CLI still works without it");
    }
  }

  if (!exists(CLI)) {
    note("dist/index.js is still missing, so there is nothing to run.");
    note("try: npm install && npm run build   (or: npm run setup)");
    process.exit(1);
  }

  // `minter` on PATH. The build's postbuild step does this too; doing it here as
  // well covers the checkout that was already built (a fresh pull with a dist/
  // from an earlier session) and the one built by an older version of this
  // script. It is a few stat() calls once the shim is current — it writes a stamp
  // and skips — and it never fails the run.
  try {
    const res = require("./lib/install-bin.cjs").install({ quiet: true });
    if (res.action === "installed" && !process.env.MINTER_QUIET_PATH) {
      note(`minter is on PATH → ${res.shimPath ?? res.dir}`);
      if (res.pathNote) note(res.pathNote);
    }
  } catch (e) {
    // A convenience that throws is a bug in the convenience, not in the CLI run.
  }

  // Hand off: same arguments, same stdio, same exit code. The child replaces this
  // process in everything but pid, so nothing about Ctrl-C or piping changes.
  const child = spawnSync(process.execPath, [CLI, ...args], { cwd: process.cwd(), stdio: "inherit" });
  process.exit(child.status === null ? 1 : child.status);
}

if (require.main === module) main();

module.exports = { plan, userArgs, ARTIFACTS };
