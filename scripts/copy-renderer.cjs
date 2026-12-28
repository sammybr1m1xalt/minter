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

const files = fs.readdirSync(from).filter((f) => /\.(html|css|js)$/.test(f));
fs.mkdirSync(to, { recursive: true });
for (const file of files) fs.copyFileSync(path.join(from, file), path.join(to, file));

console.log(`  renderer → ${path.relative(root, to)} (${files.length} files)`);
