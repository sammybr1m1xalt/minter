// The window's files have to be somewhere the compiled app can find them.
//
// This is not a style test: a preload script written as plain .js is silently
// left out of dist/ by tsc, and the app then starts with no bridge at all — every
// button dead, no error in the build. The paths below are the ones main.ts uses.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { ASSETS_DIR, ICON_PATH, PRELOAD_PATH, RENDERER_DIR } from "../src/gui/app/paths";

// The window is optional: this suite must pass on a checkout that never installed
// Electron, which is why the Electron-dependent check below is guarded.
const hasElectron = (() => {
  try {
    require.resolve("electron");
    return true;
  } catch {
    return false;
  }
})();

const repo = path.join(__dirname, "..");

describe("window doctor", () => {
  // The doctor is the thing a stuck operator is told to run, so it has to exist
  // and stay wired to a script — a broken instruction is worse than none.
  it("exists, parses, and is reachable as npm run window:doctor", () => {
    const doctor = path.join(repo, "scripts", "window-doctor.cjs");
    expect(fs.existsSync(doctor)).toBe(true);
    // Parse it without running it: the file calls into Electron, which is not what
    // this suite is testing.
    expect(() => execFileSync(process.execPath, ["--check", doctor], { stdio: "pipe" })).not.toThrow();
    const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
    expect(pkg.scripts["window:doctor"]).toContain("scripts/window-doctor.cjs");
  });
});

describe("app assets", () => {
  it("points the window at a renderer that exists", () => {
    // Either the copy `build:app` puts next to main.js (what a packaged app has)
    // or the sources (a checkout that has not built the window yet).
    const candidates = [
      path.join(repo, "dist", "gui", "app", "renderer"),
      path.join(repo, "src", "gui", "app", "renderer"),
    ];
    expect(candidates).toContain(path.resolve(RENDERER_DIR));
    expect(fs.existsSync(path.join(RENDERER_DIR, "index.html"))).toBe(true);
    // fleet.js is loaded by index.html; a renderer that forgot to copy it would
    // ship a window whose Fleet tab never fills.
    for (const file of ["index.html", "app.css", "app.js", "view-model.js", "fleet.js"]) {
      expect(fs.existsSync(path.join(RENDERER_DIR, file)), `${file} is missing`).toBe(true);
    }
  });

  it("compiles the preload script instead of shipping a stray .js", () => {
    // tsc emits what it compiles: a .js preload would never reach dist/.
    const source = path.join(repo, "src", "gui", "app", "preload.ts");
    expect(fs.existsSync(source), "preload must be TypeScript so tsc emits it").toBe(true);
    expect(fs.existsSync(path.join(repo, "src", "gui", "app", "preload.js"))).toBe(false);
    expect(path.basename(PRELOAD_PATH)).toBe("preload.js");
  });

  it.skipIf(!hasElectron)("loads the renderer without booting Electron in this process", async () => {
    // Importing main.ts must not start an app: the harnesses turn booting off, and
    // that opt-out is the only thing that stops it.
    process.env.MINTER_GUI_NO_BOOT = "1";
    const main = await import("../src/gui/app/main");
    expect(typeof main.createWindow).toBe("function");
  });

  it("decides to boot without inferring it", () => {
    // Regression, and the reason this test exists at all: the guard used to be
    // `require.main === module`, which is false on some Electron versions even when
    // Electron was handed this file to run. The app then skipped its own boot:
    // no window, no error, a live process. "Are we the app?" must never depend on
    // how the runtime loaded the file.
    const source = fs.readFileSync(path.join(repo, "src/gui/app/main.ts"), "utf8");
    // Comments are allowed to explain the bug; the code is not allowed to have it.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toContain("require.main");
    expect(code).not.toContain("module.parent");
    expect(code).toContain('process.env.MINTER_GUI_NO_BOOT !== "1"');
  });

  it("advertises the version it actually is", () => {
    // The footer is hand-maintained; there is no bridge call for it.
    const html = fs.readFileSync(path.join(RENDERER_DIR, "index.html"), "utf8");
    const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
    expect(html).toContain(`v${pkg.version}`);
  });

  it("keeps the Run bar readable by construction", () => {
    // This was a real bug: `.btn.primary` (two classes) outranked `.run` (one) on
    // `color`, so the Run bar painted ink text on an ink bar — an invisible label on
    // the one control that spends money. The bar is its own control now, and these
    // two assertions are what keep it that way.
    const html = fs.readFileSync(path.join(RENDERER_DIR, "index.html"), "utf8");
    const runTag = /<button[^>]*id="run"[^>]*>/.exec(html)?.[0] ?? "";
    expect(runTag).toContain('class="btn run"');
    expect(runTag).not.toContain("primary");

    const css = fs.readFileSync(path.join(RENDERER_DIR, "app.css"), "utf8");
    // Every rule that paints the Run bar must also state its text colour. The one
    // exception is the hold-fill: it is an empty, aria-hidden span that grows behind
    // the label and carries no text, so it is exempt by name rather than by accident.
    const rules = [...css.matchAll(/(\.btn\.run[^{]*)\{([^}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(0);
    let exempt = 0;
    for (const [, selector, body] of rules) {
      if (/\.run-fill/.test(selector)) {
        exempt += 1;
        continue;
      }
      if (/background:/.test(body) && !/color:/.test(body) && !/transform|border-color/.test(body)) {
        throw new Error(`a .btn.run rule sets a background without a colour: ${body.trim()}`);
      }
    }
    // Exactly one rule may take the exemption, and the markup it paints has to be
    // the fill — otherwise an invisible label could creep back in under its name.
    expect(exempt).toBe(1);
    expect(html).toContain('class="run-fill" aria-hidden="true"');
  });

  it("ships the typefaces it sets type in", () => {
    // No network in the window, so a font that is referenced but not shipped is a
    // silent fall back to the system stack — the design disappears, nothing errors.
    const css = fs.readFileSync(path.join(RENDERER_DIR, "app.css"), "utf8");
    const referenced = [...css.matchAll(/url\("([^"]+\.woff2)"\)/g)].map((m) => m[1]);
    expect(referenced.length).toBeGreaterThanOrEqual(4);
    for (const rel of referenced) {
      expect(fs.existsSync(path.join(RENDERER_DIR, rel)), `${rel} is referenced but not shipped`).toBe(true);
    }
    // The licences travel with them.
    const licences = fs.readdirSync(path.join(RENDERER_DIR, "fonts")).filter((f) => /^OFL/.test(f));
    expect(licences.length).toBeGreaterThanOrEqual(2);
    // And a packaged copy has them too, since dist/ has no src/ to fall back to.
    const copy = fs.readFileSync(path.join(repo, "scripts", "copy-renderer.cjs"), "utf8");
    expect(copy).toContain("fonts");
  });

  it("holds the press, and only where money can move", () => {
    // The press is a hold: 400 ms of pressure actuates, letting go cancels. This is
    // a behaviour, so what is asserted here is the wiring that produces it — the
    // one thing a purely visual test would never catch is the hold silently
    // degrading back into a click.
    const js = fs.readFileSync(path.join(RENDERER_DIR, "app.js"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(js).toMatch(/const HOLD_MS = 400;/);
    // Hold starts on press, and every way of letting go cancels it.
    for (const ev of ["pointerdown", "pointerup", "pointerleave", "pointercancel", "blur"]) {
      expect(js.includes(`addEventListener("${ev}"`), `the press ignores ${ev}`).toBe(true);
    }
    expect(js).toMatch(/function onPress\(event\)[\s\S]{0,220}?if \(!action\.canSend\) \{[\s\S]{0,60}?void run\(\);/);
    expect(js).toMatch(/function beginHold\(event, probeAddresses[\s\S]{0,160}?!action\.canSend/);
    // Complete, not merely close: the fill is a real fraction of HOLD_MS.
    expect(js).toMatch(/fraction = Math\.min\(1, \(Date\.now\(\) - holdStart\) \/ HOLD_MS\)/);
    // The bar says what it is doing, and the state it reads is the action's own.
    expect(js).toMatch(/dataset\.canSend = action\.canSend \? "1" : "0"/);
    expect(js).toMatch(/hold to run/);

    // And the markup it drives has to exist for any of that to be visible.
    const html = fs.readFileSync(path.join(RENDERER_DIR, "index.html"), "utf8");
    const run = /<button[^>]*id="run"[^>]*>([\s\S]*?)<\/button>/.exec(html)?.[1] ?? "";
    expect(run).toContain('class="run-fill"');
    expect(run).toContain('id="run-label"');
  });

  it("never reaches for an element the markup does not have", () => {
    // This was a real bug: boot() rewrote the whole Run bar with innerHTML, which
    // deleted the label span that refresh() writes to — six "Cannot set properties
    // of null" errors and a press with no state copy. Nothing caught it, because a
    // missing node only fails at runtime. So: every id app.js names must exist.
    const html = fs.readFileSync(path.join(RENDERER_DIR, "index.html"), "utf8");
    const declared = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const js = fs.readFileSync(path.join(RENDERER_DIR, "app.js"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const wanted = new Set([...js.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
    const missing = [...wanted].filter((id) => !declared.has(id));
    expect(missing, `app.js looks up ids index.html does not declare: ${missing.join(", ")}`).toEqual([]);
  });

  it("keeps the readout strip a strip, not a place for orphans", () => {
    // The strip replaced the prose statusbar: seven permanent cells saying what the
    // machine is set to. Each one has to exist, be inside .strip, and be painted —
    // a readout that is styled but never written would sit there lying "—".
    const html = fs.readFileSync(path.join(RENDERER_DIR, "index.html"), "utf8");
    // The strip is a flat row of .readout cells; each one holds one id, and the row
    // ends at the first blank line in the markup.
    const strip = /<div class="strip"[^>]*>([\s\S]*?)\n\n/.exec(html)?.[1] ?? "";
    const cells = [...strip.matchAll(/id="(st-[a-z]+)"/g)].map((m) => m[1]);
    expect(cells.sort()).toEqual(["st-action", "st-chain", "st-clock", "st-mode", "st-run", "st-version", "st-wallet"]);
    const js = fs.readFileSync(path.join(RENDERER_DIR, "app.js"), "utf8");
    for (const id of cells.filter((c) => c !== "st-version")) {
      expect(js.includes(`$("${id}")`), `no cell paints ${id}`).toBe(true);
    }
  });

  it("reads legibly: every ink clears 4.5:1 on every paper", () => {
    // The audit found `--ink-3` at 2.66:1 — a third of the window's small type (the
    // flags, the readout keys, the help text) was set in it. Ratios are computed
    // here rather than trusted, because a token is one hex edit away from failing.
    const css = fs.readFileSync(path.join(RENDERER_DIR, "app.css"), "utf8");
    const root = /:root\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? "";
    const token = (name: string) => {
      const value = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(root)?.[1];
      if (!value) throw new Error(`no --${name} token`);
      return value;
    };
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
      const f = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (a: string, b: string) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    for (const ink of ["ink", "ink-2", "ink-3", "stamp", "seal"]) {
      for (const paper of ["paper", "paper-2"]) {
        const r = ratio(token(ink), token(paper));
        expect(r, `--${ink} on --${paper} is ${r.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("gives every pane a splitter that says what it is", () => {
    // Resizing is a control, so it is in the tab order, it announces itself as a
    // separator, and it reports the width it is holding.
    const html = fs.readFileSync(path.join(RENDERER_DIR, "index.html"), "utf8");
    for (const [id, label] of [
      ["split-rail", "Resize the action list"],
      ["split-console", "Resize the console"],
    ]) {
      const tag = new RegExp(`<div[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? "";
      expect(tag, `${id} is missing`).not.toBe("");
      expect(tag).toContain('role="separator"');
      expect(tag).toContain('aria-orientation="vertical"');
      expect(tag).toContain("tabindex=\"0\"");
      expect(tag).toContain(label);
    }
    const js = fs.readFileSync(path.join(RENDERER_DIR, "app.js"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    // The frame's widths come from one clamp, and the clamp has floors: no drag may
    // leave a pane at zero, and the sheet between them may not be crushed.
    expect(js).toMatch(/function applyLayout\(/);
    expect(js).toMatch(/RAIL_MIN = 168/);
    expect(js).toMatch(/CONSOLE_MIN = 300/);
    expect(js).toMatch(/CENTER_MIN = 320/);
    expect(js).toMatch(/aria-valuenow/);
    // Remembered, and clamped again on the way in.
    expect(js).toMatch(/localStorage\.setItem\(\s*LAYOUT_KEY/);
    expect(js).toMatch(/localStorage\.getItem\(LAYOUT_KEY/);
  });

  it("lets the sheet adapt to its pane instead of to the window", () => {
    // Dragging the console wide is a window-independent change, so the form has to
    // respond to the space it is actually in: a media query would miss it entirely.
    const css = fs.readFileSync(path.join(RENDERER_DIR, "app.css"), "utf8");
    expect(css).toMatch(/\.center \{[^}]*container-type: inline-size/);
    expect(css).toMatch(/@container sheet \(max-width: \d+px\)/);
    // A table with six columns must scroll, not squeeze: no clipped column headers.
    expect(css).toMatch(/\.tablev table \{[^}]*min-width: max-content/);
  });

  it("keeps inline script forbidden in the window", () => {
    const html = fs.readFileSync(path.join(RENDERER_DIR, "index.html"), "utf8");
    const csp = /content="([^"]*)"/.exec(html.replace(/\s+/g, " "))?.[1] ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).toContain("default-src 'none'");
    // Browser mode's bridge talks to its own loopback server; without
    // connect-src 'self', default-src 'none' blocks fetch/EventSource and the
    // window shows "This window could not talk to minter".
    expect(csp).toContain("connect-src 'self'");
  });

  it("asks for the encrypted wallet's passphrase in the console after a locked run", () => {
    const html = fs.readFileSync(path.join(RENDERER_DIR, "index.html"), "utf8");
    const js = fs.readFileSync(path.join(RENDERER_DIR, "app.js"), "utf8");
    const css = fs.readFileSync(path.join(RENDERER_DIR, "app.css"), "utf8");
    // Docked in the console body, under the run's own output.
    expect(html).toMatch(/id="out"[\s\S]*id="wallet-ask"[\s\S]*id="ask-pass"[\s\S]*id="ask-unlock"/);
    expect(html).toMatch(/id="ask-pass"[^>]*type="password"/);
    expect(css).toMatch(/\.wallet-ask \{[^}]*position: absolute/);
    // Exit 3 opens the console ask (not the popover), and a verified unlock
    // re-runs the same action once without a second hold.
    expect(js).toMatch(/if \(walletLocked\) \{[\s\S]*?openWalletAsk\(/);
    expect(js).toMatch(/applyUnlock\(res, "console"\)/);
    expect(js).toMatch(/void run\(true\)/);
    expect(js).toMatch(/state\.autoRerunUsed/);
  });
});

describe("ipc contract", () => {
  const read = (rel: string) => fs.readFileSync(path.join(repo, rel), "utf8");

  it("registers exactly the channels the preload script calls", () => {
    const preload = read("src/gui/app/preload.ts");
    const main = read("src/gui/app/main.ts");
    const invoked = new Set([...preload.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1]));
    // main.ts registers through a local `ipcHandle` wrapper (it checks the frame
    // before running anything), so both shapes count as a registration.
    const handled = new Set(
      [...main.matchAll(/(?:ipcMain\.handle|ipcHandle)\("([^"]+)"/g)].map((m) => m[1])
    );
    // A typo on either side is a dead button with no build error, which is the
    // worst kind of bug in a UI whose whole job is to run commands.
    expect([...invoked].sort()).toEqual([...handled].sort());
  });

  it("sends the two event channels main emits", () => {
    const preload = read("src/gui/app/preload.ts");
    const main = read("src/gui/app/main.ts");
    const listened = new Set([...preload.matchAll(/ipcRenderer\.on\("([^"]+)"/g)].map((m) => m[1]));
    const sent = new Set([...main.matchAll(/webContents\.send\("([^"]+)"/g)].map((m) => m[1]));
    expect([...listened].sort()).toEqual([...sent].sort());
  });

  it("only calls bridge methods the preload actually exposes", () => {
    const preload = read("src/gui/app/preload.ts");
    const renderer = read("src/gui/app/renderer/app.js");
    // The bridge object literal is the source of truth for what exists.
    const body = preload.slice(preload.indexOf("const bridge"), preload.indexOf("contextBridge.exposeInMainWorld"));
    const exposed = new Set([...body.matchAll(/^\s{2}(\w+):/gm)].map((m) => m[1]));
    const used = new Set([...renderer.matchAll(/\bapi\.(\w+)\(/g)].map((m) => m[1]));
    expect(used.size).toBeGreaterThan(5);
    for (const method of used) expect(exposed.has(method), `renderer calls api.${method}`).toBe(true);
  });
});

describe("the wallet gate in the window", () => {
  const read = (rel: string) => fs.readFileSync(path.join(repo, rel), "utf8");

  it("carries a stopped-at-the-wallet ending from the child to the page", () => {
    const driver = read("src/gui/app/driver.ts");
    const main = read("src/gui/app/main.ts");
    const preload = read("src/gui/app/preload.ts");
    const renderer = read("src/gui/app/renderer/app.js");
    // The code the CLI returns (3) is what makes the ending nameable; the exit
    // status alone cannot say "unlock and hold again".
    expect(driver).toMatch(/WALLET_LOCKED_EXIT/);
    expect(driver).toMatch(/job\.walletLocked = code === WALLET_LOCKED_EXIT/);
    expect(main).toMatch(/walletLocked: job\.walletLocked/);
    expect(preload).toMatch(/walletLocked\?: boolean/);
    // The payload also carries `stopRequested` (a Stop is not a failure — see the
    // exitWord test), so this matches the destructuring by name rather than by the
    // exact shape it had before.
    expect(renderer).toMatch(/api\.onEnd\(\(\{ exitCode, walletLocked, stopRequested \}\)/);
    // And the page must ask for the passphrase itself, since the child has no stdin.
    expect(renderer).toMatch(/if \(walletLocked\)/);
    expect(renderer).toMatch(/openWalletPop\(\)/);
    expect(renderer).toMatch(/state\.awaitingWallet = true/);
  });

  it("registers every action that can reach a transaction as able to send", () => {
    // `hot --target` printed its ranking and then asked a closed stdin for the
    // passphrase, because the registry described it as read-only: no hold, and no
    // passphrase handed to the child.
    const src = read("src/gui/actions.ts");
    const block = (id: string) => {
      const start = src.indexOf(`id: "${id}"`);
      expect(start, `action ${id}`).toBeGreaterThan(-1);
      return src.slice(start, src.indexOf("\n  },", start));
    };
    // `snipe` is the listing screen only — buying is not reachable from the form,
    // so it stays read-only rather than pretending to be a spend.
    for (const id of ["hot", "mints", "fcfs", "scatter", "token-buy", "tokens-hot"]) {
      const b = block(id);
      expect(b, `${id} declares canSend`).toMatch(/canSend: true/);
    }
    for (const id of ["hot", "mints", "fcfs", "scatter", "token-buy", "tokens-hot", "site-plan"]) {
      expect(block(id), `${id} declares needsWalletPass`).toMatch(/needsWalletPass: true/);
    }
  });
});

describe("the window icon", () => {
  const repo_ = path.join(__dirname, "..");
  const assets = path.join(repo_, "assets");

  // A missing icon does not fail a build and does not throw at runtime: the window
  // simply wears Chromium's logo, which is what shipped for four versions because
  // the brand was only ever drawn as an SVG and a window icon must be a raster.
  it("ships the three containers the desktops ask for", () => {
    const png = fs.readFileSync(path.join(assets, "minter-icon.png"));
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // PNG IHDR: width and height big-endian at bytes 16..24.
    expect(png.readUInt32BE(16)).toBe(512);
    expect(png.readUInt32BE(20)).toBe(512);

    const ico = fs.readFileSync(path.join(assets, "minter-icon.ico"));
    expect(ico.readUInt16LE(0)).toBe(0); // reserved
    expect(ico.readUInt16LE(2)).toBe(1); // 1 = icon
    const count = ico.readUInt16LE(4);
    expect(count).toBeGreaterThanOrEqual(4);
    // Every entry must point at a PNG payload that fits in the file, or Windows
    // shows a blank square with no error anywhere.
    for (let i = 0; i < count; i++) {
      const base = 6 + 16 * i;
      const size = ico.readUInt32LE(base + 8);
      const offset = ico.readUInt32LE(base + 12);
      expect(offset + size).toBeLessThanOrEqual(ico.length);
      expect(ico.readUInt32BE(offset)).toBe(0x89504e47); // \x89PNG
    }

    const icns = fs.readFileSync(path.join(assets, "minter-icon.icns"));
    expect(icns.toString("ascii", 0, 4)).toBe("icns");
    expect(icns.readUInt32BE(4)).toBe(icns.length);
  });

  it("resolves a path that exists, for the platform it is on", () => {
    expect(fs.existsSync(ICON_PATH)).toBe(true);
    expect(path.dirname(ICON_PATH)).toBe(ASSETS_DIR);
    const expected = process.platform === "win32" ? ".ico" : process.platform === "darwin" ? ".icns" : ".png";
    expect(ICON_PATH.endsWith(expected)).toBe(true);
  });

  it("hands the icon to the window, the app identity and the packager", () => {
    const main = fs.readFileSync(path.join(repo_, "src/gui/app/main.ts"), "utf8");
    const packager = fs.readFileSync(path.join(repo_, "scripts/package-app.cjs"), "utf8");
    // Without `icon:` in the BrowserWindow options Electron uses its own.
    expect(main).toMatch(/new BrowserWindow\(\{[\s\S]*?icon: ICON_PATH/);
    expect(main).toMatch(/app\.setName\("minter"\)/);
    expect(main).toMatch(/app\.dock\?\.setIcon\(ICON_PATH\)/);
    expect(packager).toMatch(/^ {4}icon,$/m);
    // And the icon can be rebuilt from the SVG it is drawn in.
    const pkg = JSON.parse(fs.readFileSync(path.join(repo_, "package.json"), "utf8"));
    expect(pkg.scripts.icons).toContain("make-icons");
    expect(fs.existsSync(path.join(repo_, "scripts/make-icons.cjs"))).toBe(true);
  });
});

describe("the readout strip and the table tell the truth about themselves", () => {
  const read = (rel: string) => fs.readFileSync(path.join(repo, rel), "utf8");

  it("paints the strip even when there is no total to print", () => {
    // The strip is about the machine — which action, which chain, which wallet, how
    // long until it fires — not about the figures. It used to be painted at the end of
    // paintPlan(), past the `if (!show) return` that an action with no price or
    // quantity takes, so every such screen kept the dashes it started with: the same
    // window that showed a filled docket in the docs sat blank in the app.
    const renderer = read("src/gui/app/renderer/app.js");
    const body = renderer.slice(renderer.indexOf("function paintPlan()"), renderer.indexOf("function clockText"));
    const strip = body.indexOf("paintStrip()");
    const earlyReturn = body.indexOf("if (!show) return");
    expect(strip, "paintPlan never paints the strip").toBeGreaterThan(-1);
    expect(earlyReturn, "paintPlan has no early return to get past").toBeGreaterThan(-1);
    expect(strip, "the strip is painted after the early return, so it stays blank").toBeLessThan(earlyReturn);
  });

  it("names the build it is running, not a literal", () => {
    // The build cell was `<span class="v" id="st-version">v1.7.14</span>` in the HTML,
    // so it said the same thing before and after a pull and rebuild: "did my update
    // land?" had no answer on screen. It is the program's answer now, over the same
    // bridge as everything else.
    const html = read("src/gui/app/renderer/index.html");
    const renderer = read("src/gui/app/renderer/app.js");
    const preload = read("src/gui/app/preload.ts");
    const channels = read("src/gui/app/channels.ts");
    // A cell with no answer says so instead of keeping the shipped literal: an old
    // preload draws a window where every button works and the only wrong thing is the
    // version, which is why "nothing changed" was reportable three times in a row.
    expect(renderer).toMatch(/\+no-bridge/);
    expect(renderer).toMatch(/dataset\.commit = "no-bridge"/);
    expect(preload).toMatch(/identity: \(\) => ipcRenderer\.invoke\("app:identity"\)/);
    expect(channels).toMatch(/case "app:identity":/);
    expect(renderer).toMatch(/await paintIdentity\(\)/);
    expect(renderer).toMatch(/node\.textContent = id\.stamp/);
    // And the static value cannot go stale again: whatever the HTML ships with is a
    // placeholder, replaced at boot.
    expect(renderer).toMatch(/dataset\.commit = id\.commit/);
    expect(html).toMatch(/id="st-version"/);
    // The literal the page ships with is a fallback drawn before the program answers,
    // so it is stamped from package.json at copy time: typed by hand it is a number
    // that can disagree with the build carrying it, and a stale page then reads as a
    // current one. A stale page should read as the version it was built at.
    const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
    const literal = /id="st-version">v([^<]*)</.exec(html)?.[1];
    expect(literal).toBe(pkg.version);
    const copier = fs.readFileSync(path.join(repo, "scripts", "copy-renderer.cjs"), "utf8");
    expect(copier).toMatch(/id="st-version">/);
    expect(copier).toMatch(/pkgVersion/);
  });

  it("reopens the screen the window was last on", () => {
    // A window that always booted to "Choose an action" gave every launch the empty
    // docket: no action in the strip, no total line, nothing but an invitation.
    const renderer = read("src/gui/app/renderer/app.js");
    expect(renderer).toMatch(/minter\.last-action\.v1/);
    expect(renderer).toMatch(/const reopen = last \? state\.actions\.find/);
    expect(renderer).toMatch(/if \(reopen\) selectAction\(reopen\)/);
    // The values are not remembered: a filled form nobody typed is a lie.
    expect(renderer).not.toMatch(/localStorage\.setItem\(LAST_KEY, JSON\.stringify\(\{\s*id[^}]*values/);
  });

  it("says when the table is wider than its pane", () => {
    // A table whose last two columns sit past the right edge is not a table with two
    // columns, and the window does not let you guess which. It measures and says so.
    const renderer = read("src/gui/app/renderer/app.js");
    expect(renderer).toMatch(/scrollWidth > host\.clientWidth/);
    expect(renderer).toMatch(/Wider than this pane/);
  });
});
