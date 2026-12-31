// Renderer wiring audit: every DOM id the scripts look up must exist in the
// markup, and every control that writes a value must write one the CLI reads.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(REPO, "src/gui/app/renderer");
const html = fs.readFileSync(`${DIR}/index.html`, "utf8");
const app = fs.readFileSync(`${DIR}/app.js`, "utf8");
const vm = fs.readFileSync(`${DIR}/view-model.js`, "utf8");

const htmlIds = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const wanted = new Map();
for (const [file, text] of [["app.js", app], ["view-model.js", vm]]) {
  for (const m of text.matchAll(/\$\("([^"]+)"\)/g)) wanted.set(m[1], file);
  for (const m of text.matchAll(/getElementById\("([^"]+)"\)/g)) wanted.set(m[1], file);
}
const dynamic = (id) => id.includes("${") || id.startsWith("f-") || id.startsWith("tab-");
const missing = [...wanted].filter(([id]) => !htmlIds.has(id) && !dynamic(id));
console.log(`ids in markup: ${htmlIds.size}, looked up by script: ${wanted.size}`);
console.log(missing.length ? "MISSING IN MARKUP:" : "no dangling ids");
for (const [id, file] of missing) console.log(`  ${id}  (from ${file})`);

// Controls that exist in markup but nothing ever reads them.
const read = new Set([...wanted.keys()]);
const orphans = [...htmlIds].filter(
  (id) => !read.has(id) && /^(f-|btn-|tab-|in-|sel-)/.test(id) && !dynamic(id)
);
console.log(orphans.length ? "\nmarkup ids nothing looks up:" : "\nevery control id is read somewhere");
for (const id of orphans) console.log("  " + id);

// Field ids the renderer builds: `#f-<key>` for every field key in actions.
const { ACTIONS } = await import(`${REPO}/dist/gui/actions.js`);
const keys = new Set(ACTIONS.flatMap((a) => a.fields.map((f) => f.key)));
const referenced = [...htmlIds, ...read].filter((i) => i.startsWith("f-"));
const stale = referenced.filter((i) => !keys.has(i.slice(2)));
console.log(stale.length ? "\nfield ids with no field behind them:" : "\nevery #f- id has a field");
for (const id of [...new Set(stale)]) console.log("  " + id);
