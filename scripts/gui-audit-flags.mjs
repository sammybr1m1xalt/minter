// Static audit: every GUI field's flag, checked against the CLI module that
// actually parses it. A control whose flag no module reads is a dead knob; a
// control whose module is guessed wrong is reported as "unmatched" rather than
// guessed at.
import fs from "node:fs";
import path from "node:path";

import { fileURLToPath } from "node:url";
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.join(REPO, "src");
const { ACTIONS } = await import(`${REPO}/dist/gui/actions.js`);

const files = fs.readdirSync(ROOT).filter((f) => f.endsWith(".ts"));
const sources = new Map(files.map((f) => [f, fs.readFileSync(path.join(ROOT, f), "utf8")]));

const COMMON = new Set(["--debug", "--yes", "--rpc", "--wallets", "--chain", "--target"]);

function flagsIn(text) {
  const out = new Set();
  for (const m of text.matchAll(/"(--[a-z0-9-]+)"/g)) out.add(m[1]);
  return out;
}

const perFile = new Map([...sources].map(([f, t]) => [f, flagsIn(t)]));

const report = [];
for (const a of ACTIONS) {
  const mine = a.fields.map((f) => f.flag).filter((f) => f && !COMMON.has(f));
  // The module is the file that parses most of this action's own flags.
  let best = null;
  for (const [f, flags] of perFile) {
    const hits = mine.filter((x) => flags.has(x)).length;
    if (!best || hits > best.hits) best = { file: f, hits };
  }
  const unknown = a.fields
    .map((f) => f.flag)
    .filter((f) => f && !perFile.get(best.file)?.has(f));
  report.push({
    id: a.id,
    module: best.file,
    matched: `${best.hits}/${mine.length}`,
    flagsNotInModule: unknown.filter((f) => !COMMON.has(f)),
    commonFlagsMissing: unknown.filter((f) => COMMON.has(f)),
  });
}

console.log("action".padEnd(12) + "module".padEnd(22) + "own-flags matched".padEnd(20) + "flags that module never reads");
for (const r of report) {
  console.log(
    r.id.padEnd(12) +
      r.module.padEnd(22) +
      r.matched.padEnd(20) +
      (r.flagsNotInModule.length ? r.flagsNotInModule.join(" ") : "-") +
      (r.commonFlagsMissing.length ? "   [shared: " + r.commonFlagsMissing.join(" ") + "]" : "")
  );
}

// Reverse direction: flags each CLI module parses that no GUI field offers.
console.log("\nCLI flags with no GUI control (per module, excluding shared):");
const guiFlags = new Set(ACTIONS.flatMap((a) => a.fields.map((f) => f.flag)).filter(Boolean));
for (const [f, flags] of perFile) {
  const missing = [...flags].filter((x) => !guiFlags.has(x) && !COMMON.has(x));
  if (missing.length && missing.length < 40) console.log(`  ${f.padEnd(24)} ${missing.join(" ")}`);
}
