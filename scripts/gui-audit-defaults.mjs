// What happens when the window's form is submitted untouched? For each action,
// build the argv the GUI would send with its defaults and see how far the CLI
// gets. Anything that dies on a precondition the form could have caught is a
// form defect; anything that dies on the chain, a missing key or a missing file
// is the product being honest.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const mod = await import(`${REPO}/dist/gui/actions.js`);
const vm = await import("/home/user/minter_repo/dist/gui/app/view-model.js?audit=" + Date.now()).catch(() => null);
const ACTIONS = mod.ACTIONS;

function argvFor(action) {
  const argv = [action.flag ?? `--${action.id}`];
  for (const f of action.fields) {
    if (!f.flag) continue;
    const value = f.default ?? (f.type === "select" ? (f.options.find((o) => o.value)?.value ?? "") : "");
    if (f.type === "switch") {
      if (value === true || value === "1") argv.push(f.flag);
      continue;
    }
    if (value === "" || value == null) continue;
    argv.push(f.flag, String(value));
  }
  // The window always has these for send actions; keep them out so nothing sends
  // and nothing is auto-confirmed. This is an audit, not a run.
  return argv.filter((a) => a !== "--yes");
}

function run(argv, ms) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`${REPO}/dist/index.js`, ...argv], {
      cwd: REPO,
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ out, timedOut: true });
    }, ms);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ out, timedOut: false });
    });
  });
}

const IDS = process.argv.slice(2);
for (const a of ACTIONS) {
  if (IDS.length && !IDS.includes(a.id)) continue;
  const argv = argvFor(a);
  const { out, timedOut } = await run(argv, 20_000);
  const lines = out.split("\n").map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim()).filter(Boolean);
  const first = lines.find((l) => /^(❌|⚠|✓|–|No |Usage)/.test(l)) ?? lines[0] ?? "(no output)";
  console.log(`${a.id.padEnd(12)} ${timedOut ? "[20s, still working] " : ""}${first.slice(0, 150)}`);
}
