#!/usr/bin/env node
// What happens after `tsc` finishes.
//
// It used to be `chmod +x dist/index.js` in package.json, which is a shell
// command that does not exist on Windows: the build *succeeded* and then the
// script failed, so `npm run build` reported failure on every Windows machine and
// nothing that came after it could be trusted. Both steps are node now, so one
// code path serves every platform.
//
//   1. make dist/index.js executable (POSIX only — Windows has no such bit, the
//      .cmd shim installed below is what makes it runnable there);
//   2. put `minter` on PATH (scripts/lib/install-bin.cjs explains where and why).
//
// `npm start` calls step 2 as well, for the checkout that already had a dist/.
//
// Neither step may fail the build: a checkout that compiles but cannot install a
// convenience is still a working checkout, and `--help` is the thing a stuck user
// needs to reach.

const fs = require("node:fs");
const path = require("node:path");
const { install } = require("./lib/install-bin.cjs");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "index.js");

if (process.platform !== "win32" && fs.existsSync(CLI)) {
  try {
    fs.chmodSync(CLI, 0o755);
  } catch (e) {
    process.stderr.write(`  could not chmod dist/index.js: ${e?.message ?? e}\n`);
  }
}

const res = install({ quiet: true });
if (res.action === "installed" && res.pathNote) {
  process.stderr.write(`  ${res.pathNote}\n`);
}
