// Boot the real app and report whether its window renders.
//
//   npm run window:selftest
//
// Exit 0 means: dist/gui/app/main.js loaded, the window was created, index.html
// came up, the preload did not throw, and ready-to-show fired. Anything else
// prints which link in that chain broke.

const { spawnSync } = require("node:child_process");
const path = require("node:path");

let electron;
try {
  electron = require("electron"); // a path string when run under plain node
} catch (e) {
  console.error("  Electron is not installed: npm run setup:window");
  process.exit(1);
}

const main = path.join(__dirname, "..", "dist", "gui", "app", "main.js");
const r = spawnSync(electron, [main], {
  stdio: "inherit",
  env: { ...process.env, MINTER_GUI_ENTRY: "1", MINTER_GUI_SELFTEST: "1", MINTER_GUI_DEBUG: "1" },
});
process.exit(r.status ?? 1);
