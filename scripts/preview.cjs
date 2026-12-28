// Build a single self-contained HTML file that behaves like the app window, with
// the preload bridge stubbed and fake output.
//
//   npm run gui:preview   ->  gui-preview.html
//
// Why: the window needs Electron to exist, and sometimes you just want to look at
// (or send someone) the interface. The preview inlines the same CSS and JS the
// window loads, so it cannot drift from the real thing — only the bridge is fake.

const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const renderer = path.join(root, "src", "gui", "app", "renderer");
const read = (f) => fs.readFileSync(path.join(renderer, f), "utf8");

const { ACTIONS } = require(path.join(root, "dist", "gui", "actions.js"));

const SAMPLE = [
  ["out", "Inspecting 0x2291D8128b1A5A4a4F0A9b1e1c9C6b3F1A2B3C4D on Ink Sepolia"],
  ["out", "\u001b[1mAll selectors\u001b[22m · dispatch table 14 · matched 12"],
  ["out", "\u001b[32m  # | selector   | function             | bucket  | probe | note\u001b[39m"],
  ["out", "  1 | 0x49c26d34 | buy(uint256,uint256) | seadrop | ok    | price 0.0005 ETH"],
  ["out", "  2 | 0xa0712d68 | mint(uint256)        | erc721  | ok    | —"],
  ["out", "  3 | 0x4e71d92d | claim()              | unknown | rever | needs proof"],
  ["out", "\u001b[33m  ! price ceiling: --max-price 0.001 ETH per token\u001b[39m"],
  ["out", "\u001b[36m  auth scan: no third-party gate on the mint path\u001b[39m"],
  ["out", "\u001b[32m✓ 2 row(s) selected · quoting gas\u001b[39m"],
  ["err", "  note: history canary on this RPC is stale; block tags may lie"],
];

const stub = `
window.minter = (() => {
  const lineSubs = [], endSubs = [];
  // The real argv comes from the main process's buildArgv; the preview has no
  // main process, so it shows a command line shaped like one. The command is
  // part of what this file is a preview of, so it should not look like a dump
  // of the form's field names.
  function sampleArgv(id, values) {
    const v = values || {};
    const has = (k) => v[k] !== undefined && v[k] !== null && String(v[k]).trim() !== "";
    const chain = has("chain") ? ["--chain", String(v.chain)] : [];
    if (id === "mints") return ["--mints", v.target, ...chain, ...(has("maxPrice") ? ["--max-price", String(v.maxPrice)] : [])].filter(Boolean);
    if (id === "selectors") return ["--selectors", v.target, ...chain].filter(Boolean);
    if (id === "auth-scan") return ["--auth-scan", v.target].filter(Boolean);
    if (id === "hot") return ["--hot", ...chain].filter(Boolean);
    if (id === "doctor") return ["--doctor"];
    return ["--" + id];
  }
  const LINES = ${JSON.stringify(SAMPLE)};
  const JOBS = [
    { id: "j1", label: "Mints — inspect selectors, then fire", startedAt: Date.now() - 94000, endedAt: Date.now() - 12000, exitCode: 0, lineCount: 214, walletUnlocked: true, argv: [] },
    { id: "j2", label: "Auth gate scan — can a headless run even finish?", startedAt: Date.now() - 300000, endedAt: Date.now() - 292000, exitCode: 2, lineCount: 18, walletUnlocked: false, argv: [] },
    { id: "j3", label: "Doctor — keys, wallets, RPC and history health", startedAt: Date.now() - 600000, endedAt: Date.now() - 590000, exitCode: 0, lineCount: 96, walletUnlocked: false, argv: [] },
  ];
  let held = false;
  return {
    listActions: async () => ${JSON.stringify(ACTIONS)},
    preview: async () => ({ ok: true, argv: [], warnings: [] }),
    walletState: async () => (held
      ? { held: true, wallet: { state: "encrypted", path: "wallets.json", verified: true, usable: true, walletCount: 2, note: "unlocked wallets.json (2 wallets)" } }
      : { held: false, wallet: null }),
    unlock: async (p) => {
      held = !!p && p.length > 3;
      return held
        ? { held: true, note: "unlocked wallets.json (2 wallets)", wallet: { state: "encrypted", path: "wallets.json", verified: true, usable: true, walletCount: 2, note: "unlocked wallets.json (2 wallets)" } }
        : { held: false, note: "wrong passphrase, or the encrypted wallet file is damaged.", wallet: null };
    },
    forget: async () => { held = false; return { held: false }; },
    run: async (id, values) => {
      const argv = sampleArgv(id, values);
      setTimeout(() => LINES.forEach(([s, l], i) => setTimeout(() => lineSubs.forEach((f) => f({ stream: s, line: l })), i * 80)), 150);
      setTimeout(() => endSubs.forEach((f) => f({ exitCode: 0 })), LINES.length * 80 + 400);
      return { ok: true, jobId: "preview", argv, warnings: ["This run can send transactions, and a confirmation is asked on a terminal. With \u201cskip the confirmation prompt\u201d unticked the CLI stops before sending rather than guess."] };
    },
    stop: async () => true,
    listJobs: async () => JOBS,
    replay: async () => ({ lines: LINES.map(([stream, line]) => ({ stream, line })), exitCode: 0 }),
    onLine: (cb) => { lineSubs.push(cb); return () => {}; },
    onEnd: (cb) => { endSubs.push(cb); return () => {}; },
  };
})();
`;

const html = read("index.html")
  // the window's CSP is right for Electron; the preview is one file with inline code
  .replace(/<meta http-equiv="Content-Security-Policy"[\s\S]*?>/, "")
  .replace('<link rel="stylesheet" href="app.css">', `<style>\n${read("app.css")}\n</style>`)
  .replace(
    '<script src="view-model.js"></script>\n<script src="app.js"></script>',
    `<script>${stub}</script>\n<script>${read("view-model.js")}</script>\n<script>${read("app.js")}</script>`
  )
  .replace("<title>minter</title>", "<title>minter — interface preview</title>");

const out = path.join(root, "gui-preview.html");
fs.writeFileSync(out, html);
console.log(`wrote ${out} (${(html.length / 1024).toFixed(1)} KB, bridge stubbed)`);
