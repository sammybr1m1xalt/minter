// `npm run gui:web` — the window in a browser, for machines where Electron cannot be
// installed. Prints the URL, and opens it as a real window when a Chromium-family
// browser is present (no tabs, no address bar) rather than as a tab.
const path = require("node:path");
const { startWebGui } = require(path.join(__dirname, "..", "dist", "gui", "app", "web.js"));
const { findAppBrowser, openAppWindow, profileDir } = require(path.join(__dirname, "..", "dist", "gui", "app", "browser.js"));

(async () => {
  const gui = await startWebGui({ host: process.env.MINTER_GUI_WEB_HOST || "127.0.0.1" });
  const line = "\n  minter window (browser mode)\n  " + gui.url + "\n";

  // MINTER_GUI_WEB_TAB=1 keeps it in the default browser as a tab.
  const wantWindow = process.env.MINTER_GUI_WEB_TAB !== "1";
  const browser = wantWindow ? findAppBrowser() : null;
  const win = browser ? openAppWindow(gui.url, { browser, profileDir: profileDir() }) : null;

  if (win) {
    console.log(line);
    console.log("  opened as a window in " + win.browser.name + " — no Electron, no download.");
  } else if (wantWindow) {
    console.log(line);
    console.log("  no Chromium-family browser found to open a window: paste that URL into any browser.");
  } else {
    console.log(line);
    console.log("  open that URL in any browser.");
  }
  if (browser) {
    console.log("  the same URL works in a tab, and stays up until ctrl-c.\n");
  } else {
    console.log("  it stays up until ctrl-c.\n");
  }

  const bye = async () => { await gui.close(); process.exit(0); };
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);
})().catch((e) => { console.error(e); process.exit(1); });
