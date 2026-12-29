// `npm run gui:web` — the window in a browser, for machines where Electron cannot
// be installed. Prototype entry point: prints the URL and stays up.
const path = require("node:path");
const { startWebGui } = require(path.join(__dirname, "..", "dist", "gui", "app", "web.js"));

(async () => {
  const gui = await startWebGui({ host: process.env.MINTER_GUI_WEB_HOST || "127.0.0.1" });
  console.log(`\n  minter window (browser mode)\n  ${gui.url}\n\n  no Electron, no download — the same page, the same driver.\n  ctrl-c to stop\n`);
  const bye = async () => { await gui.close(); process.exit(0); };
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);
})().catch((e) => { console.error(e); process.exit(1); });
