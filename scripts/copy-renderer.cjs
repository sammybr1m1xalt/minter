// Copy the interface next to the compiled main process.
//
// The window loads index.html from disk. In development that can be the sources,
// but a packaged app has no src/ — so the build puts a copy in
// dist/gui/app/renderer/ and paths.ts prefers it there.
//
// Run by `npm run build:app`; safe to run twice.

const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const from = path.join(root, "src", "gui", "app", "renderer");
const to = path.join(root, "dist", "gui", "app", "renderer");

// Everything the window loads: markup, styles, scripts, and the vendored fonts
// (with their licences). A packaged app has no src/ to fall back to, so a missing
// font here is a window in the system font.
const files = fs.readdirSync(from).filter((f) => /\.(html|css|js)$/.test(f));
fs.mkdirSync(to, { recursive: true });
for (const file of files) fs.copyFileSync(path.join(from, file), path.join(to, file));

let copied = files.length;
const fontsFrom = path.join(from, "fonts");
if (fs.existsSync(fontsFrom)) {
  const fontsTo = path.join(to, "fonts");
  fs.mkdirSync(fontsTo, { recursive: true });
  for (const file of fs.readdirSync(fontsFrom)) {
    fs.copyFileSync(path.join(fontsFrom, file), path.join(fontsTo, file));
    copied++;
  }
}

console.log(`  renderer → ${path.relative(root, to)} (${copied} files)`);
