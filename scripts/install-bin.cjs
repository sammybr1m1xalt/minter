#!/usr/bin/env node
// Put `minter` on PATH after a build. See scripts/lib/install-bin.cjs for the
// reasoning; this file is only the command line around it.
//
//   node scripts/install-bin.cjs                 install (or refresh) quietly
//   node scripts/install-bin.cjs --verbose       say what it decided and why
//   node scripts/install-bin.cjs --dry-run       print the plan, touch nothing
//   node scripts/install-bin.cjs --no-path       write the shim, leave PATH alone
//
// Exit code is 0 even when the shim could not be installed: `npm run build` must
// not fail over a convenience. --strict turns that into a failure for callers
// that want it (nothing in this repo does).

const { install } = require("./lib/install-bin.cjs");

function main(argv) {
  const args = argv.slice(2);
  const strict = args.includes("--strict");
  const res = install({
    quiet: !args.includes("--verbose"),
    dryRun: args.includes("--dry-run"),
    noPath: args.includes("--no-path"),
  });

  if (res.action === "failed") {
    process.stderr.write(`  minter on PATH: ${res.error}\n`);
    if (strict) process.exit(1);
    return;
  }
  if (args.includes("--verbose")) {
    if (res.action === "skipped") process.stderr.write(`  minter on PATH: skipped (${res.why})\n`);
    process.stderr.write(`  result: ${JSON.stringify(res)}\n`);
  }
}

module.exports = { main };

if (require.main === module) main(process.argv);
