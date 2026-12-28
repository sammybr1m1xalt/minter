// ── Is the machine able to show a window at all? ────────────────────────────
//
//   npm run window:doctor
//
// This is deliberately *not* the app: no preload, no CSP, no IPC, no files on
// disk — one BrowserWindow with inline HTML. If this window does not appear
// either, the problem is the display/session/Electron, not minter. If it does,
// the problem is in our boot path and the app's own error output will say what.

const { app, BrowserWindow, screen } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const lines = [];
const say = (s) => {
  lines.push(s);
  console.log("  " + s);
};

function fail(what, detail) {
  console.error(`\n  ❌ window doctor: ${what}`);
  if (detail) console.error("     " + String(detail).split("\n").join("\n     "));
  console.error("");
}

process.on("uncaughtException", (e) => fail("uncaught exception", e.stack || e.message));
process.on("unhandledRejection", (e) => fail("unhandled rejection", e));

app.whenReady().then(async () => {
  say(`electron   ${process.versions.electron}   chrome ${process.versions.chrome}   node ${process.versions.node}`);
  say(`platform   ${process.platform} ${process.arch}`);
  say(`session    ${process.env.XDG_SESSION_TYPE || "(unset)"}`);
  say(`display    ${process.env.DISPLAY || "(unset)"}   wayland ${process.env.WAYLAND_DISPLAY || "(unset)"}`);

  // A window icon is invisible in a screenshot and silent when it is missing — the
  // app just wears Electron's. Say which files exist, so a stale checkout or a
  // failed `npm run icons` is one line rather than a mystery.
  const iconDir = path.join(__dirname, "..", "assets");
  const icons = [".png", ".ico", ".icns"].map((ext) => {
    const file = path.join(iconDir, `minter-icon${ext}`);
    try {
      return `${ext.slice(1)} ${Math.round(fs.statSync(file).size / 1024)} KB`;
    } catch {
      return `${ext.slice(1)} MISSING`;
    }
  });
  say(`icon       ${icons.join(" · ")}${icons.some((i) => i.includes("MISSING")) ? "   ← run: npm run icons" : ""}`);

  try {
    const d = screen.getPrimaryDisplay();
    say(`screen     ${d.size.width}x${d.size.height} @${d.scaleFactor}x   work ${d.workAreaSize.width}x${d.workAreaSize.height}`);
  } catch (e) {
    say(`screen     could not be queried: ${e.message}`);
  }

  try {
    const info = await app.getGPUInfo("basic");
    const ok = info?.gpuDevice?.length ? `device: ${info.gpuDevice[0]?.deviceString ?? "?"}` : "no GPU device reported";
    say(`gpu        ${ok}${app.isHardwareAccelerationEnabled?.() === false ? " (acceleration off)" : ""}`);
  } catch (e) {
    say(`gpu        could not be queried: ${e.message}`);
  }

  const win = new BrowserWindow({
    width: 520,
    height: 320,
    show: false,
    title: "minter window doctor",
    backgroundColor: "#0b0f14",
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });

  let ready = false;
  win.once("ready-to-show", () => {
    ready = true;
    win.show();
    say("ready-to-show  fired");
    say("✓ a plain window rendered — Electron and this display work");
    say("  if minter's own window stays invisible, its terminal output now says why");
    say("  (run: MINTER_GUI_DEBUG=1 npm run app)");
  });
  win.webContents.on("did-finish-load", () => say("did-finish-load fired"));
  win.webContents.on("did-fail-load", (_e, code, desc) => fail(`load failed ${code} ${desc}`));
  win.webContents.on("render-process-gone", (_e, details) => fail("renderer died", JSON.stringify(details)));

  const html =
    '<!doctype html><meta charset="utf-8"><body style="margin:0;background:#0b0f14;color:#e9f0f8;' +
    'font:14px ui-sans-serif,system-ui;display:grid;place-content:center;height:100vh;text-align:center">' +
    "<div style=\"font-size:15px\">window doctor</div>" +
    '<div style="color:#7c8fa3;margin-top:6px">this window is not minter — it only proves a window can open</div>' +
    "</body>";
  win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));

  setTimeout(() => {
    if (!ready) {
      fail(
        "no window appeared and ready-to-show never fired",
        "so this is the environment, not minter: check the session type and display above " +
          "(WSL needs WSLg, SSH needs -X, a container needs a real X server or xvfb + a VNC/viewer)"
      );
    }
    console.log("");
    app.exit(ready ? 0 : 1);
  }, 6000);
});
