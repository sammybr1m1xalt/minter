// `npm run gui:gtk` — the window without Electron: GTK 4 + WebKit 2, driving the same
// renderer through WebKit's script-message channel, with the driver in this process.
//
// Nothing here is a dependency of the package: `node-gtk` is a native module and needs
// GTK/WebKit on the machine, so its absence has to be a sentence, not an install that
// can block `npm ci`.
const path = require("node:path");
const { runGtkWindow } = require(path.join(__dirname, "..", "dist", "gui", "app", "gtk.js"));

const result = runGtkWindow({});
if (!result.ok) {
  console.error("");
  console.error(`  ❌ no window: ${result.why}`);
  if (result.hint) console.error(`     ${result.hint}`);
  console.error(`     (stopped at: ${result.step})`);
  console.error("");
  console.error("  the window is optional — `npm start -- --gui` and `npm run gui:web` still work.");
  console.error("");
  process.exit(2);
}
