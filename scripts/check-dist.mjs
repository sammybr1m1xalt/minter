// ── Stale-build guard ───────────────────────────────────────────────────────
//
// `npm start` runs `node dist/index.js`, and dist/ is gitignored: a `git pull`
// updates src/ but never the compiled output, so the CLI keeps running the old
// build while `git log` shows the fix as applied. That silently wastes a whole
// debugging session, so refuse to start on a stale tree and say what to run.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const srcDir = join(root, "src");
const entry = join(root, "dist", "index.js");

/** Newest mtime under src/, walking subdirectories. */
function newestSourceTime(dir) {
  let newest = 0;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, name.name);
    if (name.isDirectory()) newest = Math.max(newest, newestSourceTime(path));
    else if (/\.(ts|json)$/.test(name.name)) newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}

if (!existsSync(entry)) {
  console.error(
    "\n❌ dist/ is missing — this runs the compiled build.\n" +
    "   Run: npm install && npm run build\n"
  );
  process.exit(1);
}

const built = statSync(entry).mtimeMs;
const newest = newestSourceTime(srcDir);
if (newest > built + 1000) {
  const staleFor = Math.round((newest - built) / 1000);
  console.error(
    `\n❌ dist/ is stale by ${staleFor}s — src/ is newer than the build that would run.\n` +
    "   A `git pull` does not rebuild (dist/ is gitignored).\n" +
    "   Run: npm run build\n" +
    "   (or `npm run dev` to execute src/ directly through ts-node)\n"
  );
  process.exit(1);
}
