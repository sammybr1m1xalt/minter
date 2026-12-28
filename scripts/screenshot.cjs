// Development harness: open the window, optionally drive it, save a PNG.
//
//   npm run build && SHOT_OUT=shot.png xvfb-run -a npx electron scripts/screenshot.cjs
//   SHOT_SCRIPT='document.getElementById("search").focus()' … to prepare a state
//
// It is not part of the app. It exists so the window can be looked at in CI or on
// a headless box, where "it compiles" is not the same as "it renders".

// main.js boots the app by default now; this harness only wants createWindow().
process.env.MINTER_GUI_NO_BOOT = "1";

const { app } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const out = process.env.SHOT_OUT || path.join(__dirname, "..", "shot.png");
const script = process.env.SHOT_SCRIPT || "";
const waitMs = Number(process.env.SHOT_WAIT || 900);

// Crisp text: render at 2x and let the PNG be big.
app.commandLine.appendSwitch("force-device-scale-factor", "2");
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const { createWindow } = require("../dist/gui/app/main.js");
  const win = createWindow({ show: true });
  await new Promise((resolve) => win.webContents.once("did-finish-load", resolve));
  await new Promise((r) => setTimeout(r, waitMs));

  if (script) {
    try {
      await win.webContents.executeJavaScript(script, true);
    } catch (e) {
      console.error("SHOT_SCRIPT failed:", e.message);
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  const image = await win.webContents.capturePage();
  fs.writeFileSync(out, image.toPNG());
  console.log(`wrote ${out} (${image.getSize().width}x${image.getSize().height})`);
  app.exit(0);
});
