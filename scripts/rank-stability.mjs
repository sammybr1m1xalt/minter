// Two scans of the same chain, same window, a minute apart: is a rank a stable
// way to name a contract? This is the question the GUI's picker depends on.
import { spawn } from "node:child_process";

const CHAIN = process.argv[2] || "ink";
const WINDOW = process.argv[3] || "15m";
import path from "node:path";
import { fileURLToPath } from "node:url";
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function scan() {
  return new Promise((resolve) => {
    const out = [];
    const child = spawn(process.execPath, [`${REPO}/dist/index.js`, "--hot", "--chain", CHAIN, "--window", WINDOW, "--top", "6"], {
      cwd: REPO,
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => out.push(String(d)));
    child.stderr.on("data", (d) => out.push(String(d)));
    child.on("close", (code) => resolve({ text: out.join(""), code }));
  });
}

const parse = (text) => {
  const rows = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(0x[0-9a-fA-F]{40})\s+(.{0,26}?)\s{2,}(erc\d+|unknown|erc20-like)/);
    if (m) rows.push({ rank: Number(m[1]), addr: m[2].toLowerCase(), name: m[3].trim(), type: m[4] });
  }
  return rows;
};

const first = await scan();
const rows1 = parse(first.text);
await new Promise((r) => setTimeout(r, 60_000));
const second = await scan();
const rows2 = parse(second.text);

const show = (label, rows) => console.log(label + "\n" + rows.map((r) => `  ${r.rank}  ${r.addr}  ${r.name}`).join("\n") || "  (no rows)");
show("scan 1", rows1);
show("scan 2 (60s later)", rows2);

console.log("\nwhat the picker would do:");
for (const r of rows1) {
  const same = rows2.find((x) => x.rank === r.rank);
  const verdict = !same ? "rank no longer exists" : same.addr === r.addr ? "same contract" : `DIFFERENT contract (${same.name})`;
  console.log(`  ticked rank ${r.rank} = ${r.name.padEnd(24)} -> ${verdict}`);
}
