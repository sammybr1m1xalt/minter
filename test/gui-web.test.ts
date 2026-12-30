import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bridgeSource, handleChannel, startWebGui } from "../src/gui/app/web";
import { GuiDriver } from "../src/gui/app/driver";
import { CLI_ENTRY } from "../src/gui/app/paths";

// The window without Electron: the same renderer files, the same driver, a
// different transport. What these tests pin down is not the HTTP plumbing — it is
// that the two worlds are the *same world*: one channel table, one set of shapes.

const RENDERER = path.join(__dirname, "..", "src", "gui", "app", "renderer");

describe("browser mode runs the CLI, not the server that served the page", () => {
  it("builds its driver with the CLI entry", async () => {
    // The bug this pins: `startWebGui` used to construct `new GuiDriver()` with no
    // script, so the driver fell back to `process.argv[1]` — under `npm run gui:web`
    // that is `scripts/gui-web.cjs`. A press then re-ran the web server: its banner
    // appeared in the console pane and a second server came up on a new port. The
    // app:identity channel reports the path the driver would spawn, which is exactly
    // what was wrong.
    const gui = await startWebGui({ rendererDir: RENDERER, token: "tok" });
    try {
      const res = await fetch(`http://127.0.0.1:${new URL(gui.url).port}/api/call`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-minter-token": "tok" },
        body: JSON.stringify({ channel: "app:identity", args: [] }),
      });
      const body = await res.json();
      expect(body.ok).toBe(true);
      // The same path the window's own driver is built with (under vitest paths.ts
      // resolves into src/, in a built tree into dist/ — either way it is index.js).
      expect(body.value.cliPath).toBe(CLI_ENTRY);
      expect(body.value.cliPath).toMatch(/index\.js$/);
      expect(body.value.cliPath).not.toMatch(/gui-web|vitest|node_modules/);
    } finally {
      await gui.close();
    }
  });
});

describe("browser mode needs no Electron, at build time either", () => {
  it("has no electron import anywhere in its compiled closure", () => {
    // The three files `npm run build` emits for browser mode, plus what they require.
    const fs = require("node:fs") as typeof import("node:fs");
    const root = path.join(__dirname, "..", "src", "gui");
    for (const rel of ["app/web.ts", "app/driver.ts", "actions.ts", "wallet-check.ts"]) {
      const src = fs.readFileSync(path.join(root, rel), "utf8");
      expect(src, rel).not.toMatch(/from\s+"electron"|require\("electron"\)/);
    }
    // …and it is part of the plain build, not the Electron-only one.
    const gui = fs.readFileSync(path.join(__dirname, "..", "tsconfig.json"), "utf8");
    expect(gui).not.toMatch(/"src\/gui\/app\/web\.ts"/);
  });
});

describe("the bridge names what the preload names", () => {
  it("implements every method the renderer calls, and nothing else", () => {
    const src = bridgeSource("t");
    for (const m of [
      "listActions",
      "preview",
      "unlock",
      "forget",
      "walletState",
      "run",
      "stop",
      "listJobs",
      "replay",
      "onLine",
      "onEnd",
    ]) {
      expect(src).toContain(`${m}:`);
    }
    // The preload's contract: no passphrase read-back, no arbitrary argv.
    expect(src).not.toMatch(/readPassphrase|argv\s*:/);
  });

  it("bakes the token in and marks the bridge read-only, like contextBridge", () => {
    const src = bridgeSource("abc123");
    expect(src).toContain('"abc123"');
    expect(src).toContain('Object.defineProperty(window, "minter"');
  });
});

describe("handleChannel is registerIpc, without the window", () => {
  const driver = () => new GuiDriver({ scriptPath: "/nonexistent/dist/index.js" });

  it("lists the registry", () => {
    const list = handleChannel(driver(), "actions:list", []) as unknown[];
    expect(list.length).toBeGreaterThan(10);
  });

  it("refuses an unknown channel instead of guessing", () => {
    expect(() => handleChannel(driver(), "actions:delete-everything", [])).toThrow(/unknown channel/);
  });

  it("returns wallet state as a value", () => {
    const state = handleChannel(driver(), "wallet:state", []) as { held: boolean };
    expect(state.held).toBe(false);
  });
});

describe("the server", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gui-web-"));
  fs.mkdirSync(path.join(temp, "fonts"));
  fs.writeFileSync(
    path.join(temp, "index.html"),
    '<!doctype html><script src="view-model.js"></script><script src="app.js"></script>'
  );
  fs.writeFileSync(path.join(temp, "app.css"), "body{}");
  const open: Array<{ close: () => Promise<void> }> = [];
  afterAll(async () => {
    for (const s of open) await s.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const serve = async (host = "127.0.0.1") => {
    const gui = await startWebGui({ rendererDir: temp, host, token: "tok", driver: new GuiDriver({ scriptPath: "/x" }) });
    open.push(gui);
    return gui;
  };

  it("puts the bridge in front of the renderer's own scripts", async () => {
    const gui = await serve();
    const html = await (await fetch(`http://127.0.0.1:${new URL(gui.url).port}/?t=tok`)).text();
    const bridge = html.indexOf("bridge.js");
    expect(bridge).toBeGreaterThan(-1);
    expect(bridge).toBeLessThan(html.indexOf("view-model.js"));
  });

  it("lets the served page reach its own API, and only its own API", async () => {
    // The renderer ships `default-src 'none'` because a file:// page has no network.
    // Served over loopback the bridge has to POST to /api/call and subscribe to
    // /api/events on the same origin, so this transport grants exactly that one thing.
    // Without it the window loads a correct-looking page and then dies on "Failed to
    // fetch" — which is what `npm run gui:web` did.
    const withCsp = fs.mkdtempSync(path.join(os.tmpdir(), "gui-web-csp-"));
    fs.writeFileSync(
      path.join(withCsp, "index.html"),
      '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'"><script src="view-model.js"></script>'
    );
    const opened = await startWebGui({ rendererDir: withCsp, host: "127.0.0.1", token: "tok", driver: new GuiDriver({ scriptPath: "/x" }) });
    open.push(opened);
    const html = await (await fetch(`http://127.0.0.1:${new URL(opened.url).port}/?t=tok`)).text();
    expect(html).toContain("connect-src 'self'");
    // Said once. A duplicate makes Chromium ignore the second copy and log about it.
    expect(html.match(/connect-src/g) ?? []).toHaveLength(1);
    // Nothing else is loosened: the page still cannot load anything off-origin.
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/connect-src \*/);
    // And the file on disk is untouched — the file:// window keeps its lockdown.
    expect(fs.readFileSync(path.join(withCsp, "index.html"), "utf8")).not.toContain("connect-src");
    fs.rmSync(withCsp, { recursive: true, force: true });
  });

  it("refuses the page and the bridge without the token, on loopback", async () => {
    const gui = await serve();
    const base = `http://127.0.0.1:${new URL(gui.url).port}`;
    expect((await fetch(`${base}/`)).status).toBe(403);
    expect((await fetch(`${base}/bridge.js`)).status).toBe(403);
    // A token that is merely wrong is refused the same way.
    expect((await fetch(`${base}/bridge.js?t=nope`)).status).toBe(403);
    expect((await fetch(`${base}/bridge.js?t=tok`)).status).toBe(200);
  });

  it("refuses a call without the token and answers one with it", async () => {
    const gui = await serve();
    const url = `http://127.0.0.1:${new URL(gui.url).port}/api/call`;
    const body = JSON.stringify({ channel: "wallet:state", args: [] });

    const no = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
    const refused = await no.json();
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/bad token/);

    const yes = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-minter-token": "tok" },
      body,
    });
    const reply = await yes.json();
    expect(reply.ok).toBe(true);
    expect(reply.value).toEqual({ held: false, wallet: null });
  });

  it("serves the renderer's files from its own directory and nothing above it", async () => {
    const gui = await serve();
    const base = `http://127.0.0.1:${new URL(gui.url).port}`;
    const css = await fetch(`${base}/app.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/text\/css/);
    // Dot segments are folded by the URL parser before the server sees them, and what
    // does arrive is checked against the renderer directory; either way the file above
    // it is not served. What matters is that it is not *content*, not which code says no.
    for (const attempt of ["/%2e%2e/%2e%2e/package.json", "/../package.json", "/..%2f..%2fpackage.json"]) {
      const escape = await fetch(`${base}${attempt}`);
      expect(escape.status, attempt).toBeGreaterThanOrEqual(400);
    }
  });
});
