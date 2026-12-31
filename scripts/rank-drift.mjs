// Does a rank keep naming the same contract between two scans? Three passes,
// 25s apart, same chain and window. Rank + address only — names are decoration.
import { spawn } from "node:child_process";

const CHAIN = process.argv[2] || "ink";
const WINDOW = process.argv[3] || "5m";
const GAP_S = Number(process.argv[4] || 25);
import path from "node:path";
import { fileURLToPath } from "node:url";
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const scan = () =>
  new Promise((resolve) => {
    let out = "";
    const child = spawn(process.execPath, [`${REPO}/dist/index.js`, "--hot", "--chain", CHAIN, "--window", WINDOW, "--top", "6"], {
      cwd: REPO,
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", () => {
      const rows = new Map();
      for (const line of out.split("\n")) {
        const m = line.match(/^\s*(\d+)\s+(0x[0-9a-fA-F]{40})\b/);
        if (m) rows.set(Number(m[1]), m[2].toLowerCase());
      }
      resolve(rows);
    });
  });

const passes = [];
for (let i = 0; i < 3; i++) {
  if (i) await new Promise((r) => setTimeout(r, GAP_S * 1000));
  passes.push(await scan());
  console.log(`pass ${i + 1}: ` + [...passes[i]].map(([r, a]) => `${r}:${a.slice(0, 8)}`).join("  "));
}

console.log("\nrank -> address, across passes:");
const ranks = [...new Set(passes.flatMap((p) => [...p.keys()]))].sort((a, b) => a - b);
for (const r of ranks) {
  const seq = passes.map((p) => (p.get(r) ?? "—").slice(0, 10));
  const distinct = new Set(seq.filter((s) => s !== "—"));
  const verdict = distinct.size > 1 ? "RE-POINTED" : seq.includes("—") ? "vanished" : "stable";
  console.log(`  rank ${String(r).padEnd(2)} ${seq.map((s) => s.padEnd(11)).join("")} ${verdict}`);
}
