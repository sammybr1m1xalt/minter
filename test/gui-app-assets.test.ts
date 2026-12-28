// The window's files have to be somewhere the compiled app can find them.
//
// This is not a style test: a preload script written as plain .js is silently
// left out of dist/ by tsc, and the app then starts with no bridge at all — every
// button dead, no error in the build. The paths below are the ones main.ts uses.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { PRELOAD_PATH, RENDERER_DIR } from "../src/gui/app/paths";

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
    for (const file of ["index.html", "app.css", "app.js", "view-model.js"]) {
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
    // Every rule that paints the Run bar must also state its text colour.
    const blocks = [...css.matchAll(/\.btn\.run[^{]*\{([^}]*)\}/g)].map((m) => m[1]);
    expect(blocks.length).toBeGreaterThan(0);
    for (const body of blocks) {
      if (/background:/.test(body) && !/color:/.test(body) && !/transform|border-color/.test(body)) {
        throw new Error(`a .btn.run rule sets a background without a colour: ${body.trim()}`);
      }
    }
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

  it("keeps inline script forbidden in the window", () => {
    const html = fs.readFileSync(path.join(RENDERER_DIR, "index.html"), "utf8");
    const csp = /content="([^"]*)"/.exec(html.replace(/\s+/g, " "))?.[1] ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).toContain("default-src 'none'");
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
