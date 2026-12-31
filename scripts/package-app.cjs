#!/usr/bin/env node
// Build/package: turn the --gui app into a self-contained folder with a single
// `minter` executable. Run `npm run package:linux` (or package:current).
//
// What you get: release/minter-<platform>-<arch>/minter — an Electron bundle that
// already contains node, Chromium and every runtime dependency, so starting it
// needs no `node dist/index.js`, no npx, no network. Starting the window is then
// one process, not "CLI spawns Electron".
//
// What it does not do: beat physics. Electron still initialises Chromium (~0.5–1 s
// of cold start). Packaging removes the extra hop, not the engine.

const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

function main() {
  let packager;
  try {
    packager = require("@electron/packager");
  } catch {
    console.error("  @electron/packager is missing. Run: npm install");
    process.exit(1);
  }

  const mainEntry = path.join(root, "dist", "gui", "app", "main.js");
  if (!fs.existsSync(mainEntry)) {
    console.error("  dist/gui/app/main.js is missing. Run: npm run build:app");
    process.exit(1);
  }

  const platform = process.env.MINTER_PACKAGE_PLATFORM || process.platform;
  const arch = process.env.MINTER_PACKAGE_ARCH || process.arch;

  console.log(`  packaging minter ${pkg.version} for ${platform}-${arch}…`);

  // The icon the packaged binary carries. Packager wants the container each
  // desktop knows: .ico for the Windows exe and taskbar, .icns for the macOS
  // bundle and dock, PNG for Linux. All three come from `npm run icons`.
  const iconBase = path.join(root, "assets", "minter-icon");
  const icon =
    platform === "win32" ? `${iconBase}.ico` : platform === "darwin" ? `${iconBase}.icns` : `${iconBase}.png`;
  if (!fs.existsSync(icon)) {
    console.error(`  missing ${path.relative(root, icon)} — run: npm run icons`);
    process.exit(1);
  }

  return packager({
    dir: root,
    name: "minter",
    platform,
    arch,
    icon,
    out: path.join(root, "release"),
    overwrite: true,
    prune: true, // drop electron, typescript, vitest — devDependencies stay out
    asar: false, // the app spawns its own CLI from disk; asar would block that
    // Everything the app does not need at runtime — and, more importantly,
    // everything that is the *operator's* and not the product's. The env file,
    // the wallet file, the session cookies, the key pool and the run logs are
    // all local state; a bundle that carries them hands someone else's keys to
    // whoever downloads it. The list and its reasons live in
    // scripts/lib/package-ignore.cjs so test/package-ignore.test.ts can hold it.
    ignore: [
      ...require("./lib/package-ignore.cjs").IGNORE,
    ],
  }).then((paths) => {
    const dir = paths[0];
    const win = path.basename(dir).includes("win32");
    const exe = path.join(dir, win ? "minter.exe" : "minter");

    // Two entry points in the folder:
    //   minter      → the app (window; needs a display)
    //   minter-cli  → the same binary in node mode (needs no Node install)
    writeCliWrappers(dir, win);

    console.log(`\n  done: ${dir} (${folderSize(dir)})`);
    console.log(`  window:      ${exe} --gui`);
    console.log(`  command line: ${path.join(dir, win ? "minter-cli.cmd" : "minter-cli")} --help\n`);
  });
}

function writeCliWrappers(dir, win) {
  if (win) {
    fs.writeFileSync(
      path.join(dir, "minter-cli.cmd"),
      "@echo off\r\nrem minter command line, using the node runtime bundled in this folder.\r\n" +
        'set ELECTRON_RUN_AS_NODE=1\r\n"%~dp0minter.exe" "%~dp0resources\\app\\dist\\index.js" %*\r\n'
    );
    return;
  }
  const sh = path.join(dir, "minter-cli");
  fs.writeFileSync(
    sh,
    '#!/bin/sh\n' +
      "# minter command line, using the node runtime bundled in this folder.\n" +
      'here=$(cd "$(dirname "$0")" && pwd)\n' +
      'ELECTRON_RUN_AS_NODE=1 "$here/minter" "$here/resources/app/dist/index.js" "$@"\n'
  );
  fs.chmodSync(sh, 0o755);
}

function folderSize(dir) {
  let total = 0;
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else {
        try {
          total += fs.statSync(full).size;
        } catch {}
      }
    }
  };
  walk(dir);
  return `${Math.round(total / 1024 / 1024)} MB`;
}

main().catch((err) => {
  console.error("  packaging failed:", err && err.message ? err.message : err);
  console.error("  (the first run downloads the Electron runtime for the target platform)");
  process.exit(1);
});
