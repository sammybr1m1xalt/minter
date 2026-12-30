import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  answerMessage,
  bridgeScript,
  emitScript,
  loadNodeGtk,
  rendererUrl,
  replyScript,
  runGtkWindow,
} from "../src/gui/app/gtk";
import { GuiDriver } from "../src/gui/app/driver";

// The GTK shell cannot be *opened* in CI — no GTK, no display — so what is tested here
// is everything that decides whether the window works once it is open: the bridge the
// page receives, the round trip through the channel table, and the wiring order that
// WebKit requires (connected before registered, manager before view).

const driver = () => new GuiDriver({ scriptPath: "/nonexistent/dist/index.js" });

/** The payload a reply script carries, as the page would end up with it. */
function unwrap(script: string): unknown {
  const m = /JSON\.parse\(("(?:[^"\\]|\\.)*")\)/.exec(script);
  if (!m) throw new Error(`no JSON.parse literal in: ${script}`);
  return JSON.parse(JSON.parse(m[1]) as string);
}

/** A stand-in for the GTK/WebKit surface, shaped like node-gtk's. */
function fakeGi() {
  const seen = {
    connects: [] as string[],
    registered: [] as string[],
    scripts: [] as any[],
    evaluated: [] as string[],
    loaded: [] as string[],
    events: {} as Record<string, (...a: any[]) => void>,
    presented: false,
    child: null as any,
    appProps: null as any,
    winProps: null as any,
    order: [] as string[],
  };

  class UserContentManager {
    private handler: ((m: any, v: any) => void) | null = null;
    connect(signal: string, cb: any) {
      seen.connects.push(signal);
      seen.order.push("connect");
      this.handler = cb;
      return 1;
    }
    registerScriptMessageHandler(name: string) {
      seen.registered.push(name);
      seen.order.push("register");
      return true;
    }
    addScript(s: any) {
      seen.scripts.push(s);
    }
    /** Pretend the page posted something. */
    post(payload: unknown) {
      const json = typeof payload === "string" ? payload : JSON.stringify(payload);
      // A JSCValue arrives as a value with toJson(), not as a plain string.
      this.handler?.(this, { toJson: () => JSON.stringify(json) });
    }
  }

  class WebView {
    private ucm: any;
    constructor(props: any) {
      this.ucm = props?.userContentManager;
    }
    getUserContentManager() {
      return this.ucm;
    }
    evaluateJavascript(script: string) {
      seen.evaluated.push(script);
    }
    loadUri(url: string) {
      seen.loaded.push(url);
    }
  }

  class ApplicationWindow {
    constructor(props: any) {
      seen.winProps = props;
    }
    setChild(child: any) {
      seen.child = child;
    }
    present() {
      seen.presented = true;
    }
    on(name: string, cb: any) {
      seen.events[name] = cb;
    }
  }

  class Application {
    private handlers: Record<string, (...a: any[]) => void> = {};
    constructor(props: any) {
      seen.appProps = props;
    }
    on(name: string, cb: any) {
      this.handlers[name] = cb;
    }
    runAsync() {
      this.handlers.activate?.();
    }
  }

  const gi = {
    require(namespace: string, version?: string) {
      if (namespace === "Gtk" && version === "4.0") {
        return { Application, ApplicationWindow };
      }
      if (namespace === "WebKit" && version === "6.0") {
        return {
          UserContentManager,
          WebView,
          UserScript: {
            new: (js: string, frames: any, time: any) => ({ js, frames, time }),
          },
          UserContentInjectedFrames: { TOP_FRAME: "top" },
          UserScriptInjectionTime: { START: "start" },
        };
      }
      throw new Error(`no typelib for ${namespace} ${version ?? ""}`);
    },
  };
  return { gi, seen, ucm: UserContentManager, WebView };
}

describe("the bridge the page receives", () => {
  it("names the same eleven methods as the preload", () => {
    const src = bridgeScript();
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
    // It runs inside the page's world: no Node, no require.
    expect(src).not.toMatch(/\brequire\s*\(/);
    expect(src).toContain('Object.defineProperty(window, "minter"');
  });

  it("sends over WebKit's message channel and takes the answer by id", () => {
    const src = bridgeScript();
    expect(src).toContain("window.webkit.messageHandlers.minter.postMessage");
    expect(src).toContain("window.__minterReply");
  });
});

describe("the round trip", () => {
  it("answers a channel with the driver's value", () => {
    const { id, script } = answerMessage(driver(), JSON.stringify({ id: 7, channel: "wallet:state", args: [] }));
    expect(id).toBe(7);
    expect(script).toContain("window.__minterReply(7, true,");
    // The payload travels as a JSON string literal, so its own quotes are escaped.
    expect(unwrap(script)).toEqual({ held: false, wallet: null });
  });

  it("answers an unknown channel with an error the page can render", () => {
    const { script } = answerMessage(driver(), JSON.stringify({ id: 2, channel: "nope", args: [] }));
    expect(script).toContain("window.__minterReply(2, false,");
    expect(script).toContain("unknown channel: nope");
  });

  it("survives a JSCValue that arrives as a JSON string once more", () => {
    // WebKit hands over a JS string; postMessage(JSON.stringify(...)) means the value is
    // a string containing JSON, so it is quoted on the way in.
    const raw = JSON.stringify(JSON.stringify({ id: 3, channel: "actions:list", args: [] }));
    expect(answerMessage(driver(), raw).id).toBe(3);
  });

  it("says so instead of throwing on a malformed message", () => {
    expect(answerMessage(driver(), "not json").script).toContain("malformed message");
  });

  it("carries the passphrase in, and never back out", () => {
    const d = driver();
    answerMessage(d, JSON.stringify({ id: 1, channel: "wallet:unlock", args: ["correct horse"] }));
    const state = answerMessage(d, JSON.stringify({ id: 2, channel: "wallet:state", args: [] }));
    expect(state.script).not.toContain("correct horse");
  });
});

describe("the scripts are data, not code", () => {
  it("cannot be broken out of by a value containing quotes or a newline", () => {
    const nasty = '"; throw new Error("pwned"); //\n';
    const script = replyScript(1, { ok: true, value: { line: nasty } });
    // The payload is a JSON string literal, so its quotes are escaped inside it and the
    // statement cannot be broken out of.
    expect(script).not.toContain('throw new Error("pwned")');
    expect(unwrap(script)).toEqual({ line: nasty });
  });

  it("escapes events the same way", () => {
    const script = emitScript("line", { jobId: "j", stream: "out", line: 'a "quoted" line' });
    expect(script).toContain('window.__minterEmit("line"');
    expect(script).not.toMatch(/\+ line \+/);
  });
});

describe("opening the window", () => {
  it("wires WebKit in the order it requires", () => {
    const { gi, seen } = fakeGi();
    runGtkWindow({ gtk: { gi }, driver: driver(), log: () => {} });
    // Connected before registered: a message between the two is lost.
    expect(seen.order).toEqual(["connect", "register"]);
    expect(seen.registered).toEqual(["minter"]);
    // The bridge is injected at document start, into the top frame.
    expect(seen.scripts).toHaveLength(1);
    expect(seen.scripts[0].time).toBe("start");
    expect(seen.scripts[0].frames).toBe("top");
    expect(seen.scripts[0].js).toContain("window.minter");
  });

  it("creates the manager before the view, and loads the renderer from disk", () => {
    const { gi, seen } = fakeGi();
    runGtkWindow({ gtk: { gi }, driver: driver(), log: () => {} });
    expect(seen.child?.getUserContentManager?.()).toBeTruthy();
    expect(seen.loaded[0]).toMatch(/^file:\/\/.*index\.html$/);
    expect(seen.loaded[0]).toBe(rendererUrl());
    expect(seen.winProps.title).toBe("minter");
    expect(seen.presented).toBe(true);
  });

  it("answers a message from the page by evaluating a script back into it", () => {
    const { gi, seen, WebView } = fakeGi();
    runGtkWindow({ gtk: { gi }, driver: driver(), log: () => {} });
    const view = seen.child as InstanceType<typeof WebView>;
    view.getUserContentManager().post({ id: 11, channel: "wallet:state", args: [] });
    expect(seen.evaluated.at(-1)).toContain("window.__minterReply(11, true,");
  });

  it("does not run a window that cannot be built, and says which stage failed", () => {
    const noGtk = { require: (ns: string) => { throw new Error(`no ${ns}`); } };
    const r = runGtkWindow({ gtk: { gi: noGtk }, driver: driver(), log: () => {} });
    expect(r.ok).toBe(false);
    expect(r.step).toBe("gtk4");
    expect(r.hint).toMatch(/gtk4/);
  });

  it("names the GTK3 generation when that is the only WebKit present", () => {
    const gi = {
      require(ns: string, v?: string) {
        if (ns === "Gtk" && v === "4.0") return { Application: class {}, ApplicationWindow: class {} };
        if (ns === "WebKit2" && v === "4.1") return {};
        throw new Error(`no ${ns} ${v}`);
      },
    };
    const r = runGtkWindow({ gtk: { gi }, driver: driver(), log: () => {} });
    expect(r.step).toBe("webkit-version");
    expect(r.why).toMatch(/GTK 3 generation/);
  });
});

describe("the binding, when it is not installed", () => {
  it("is a sentence and a command, not a stack trace", () => {
    const r = loadNodeGtk(
      () => ({}),
      () => {
        throw new Error("Cannot find module 'node-gtk'");
      }
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.step).toBe("install");
      expect(r.hint).toContain("npm install node-gtk");
    }
  });

  it("is never part of the build: the module loads without it", () => {
    // This file imports gtk.ts at the top. If node-gtk were a hard dependency, that
    // import would already have failed on a machine without GTK — the Electron lesson.
    expect(loadNodeGtk().ok === false || loadNodeGtk().ok === true).toBe(true);
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
    expect(pkg.dependencies?.["node-gtk"]).toBeUndefined();
    expect(pkg.devDependencies?.["node-gtk"]).toBeUndefined();
  });
});
