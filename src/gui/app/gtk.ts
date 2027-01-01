// ── The window without Electron: GTK4 + WebKit2, from Node ───────────────────
//
// Same renderer, same driver, no Chromium download. GTK4 draws the window, WebKit
// renders the page, and Node — this process — answers the page directly through
// WebKit's script-message channel. There is no HTTP server, no port and no token here,
// because there is no second process: `driver.ts` is called in this one.
//
// What each transport looks like, for the same eleven methods:
//
//   Electron   contextBridge + ipcRenderer.invoke    →  a Channel value
//   browser    fetch("/api/call") + SSE              →  a Channel value
//   GTK        window.webkit.messageHandlers.minter
//              .postMessage(json) → script-message-received
//              → evaluateJavascript("__minterReply(…)")
//
// The pieces that can be reasoned about without a display — the channel table, the
// injected bridge, the reply script, the file URL — are pure and tested. The binding
// calls are written from the WebKitGTK 6.0 and node-gtk API references and are marked
// `UNVERIFIED-LOCALLY` because this development sandbox has no GTK4/WebKit typelibs and
// no root to install them: the first real run is on the operator's machine, which is
// why every stage below names itself when it fails.
//
// Required on the machine (not installable from npm):
//   Debian/Ubuntu  sudo apt install gtk4 libadwaita-1-0 gir1.2-webkit-6.0
//   Fedora         sudo dnf install gtk4 libadwaita webkitgtk6.0
//   Arch           sudo pacman -S gtk4 libadwaita webkitgtk-6.0
//   macOS/brew     brew install gtk4 webkitgtk
// and the binding itself: `npm install node-gtk` (prebuilt for Node 22/24/26).

import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { GuiDriver } from "./driver";
import { RENDERER_DIR } from "./paths";
import { handleChannel } from "./channels";

export type GtkLoad =
  | { ok: true; gi: any }
  | { ok: false; step: "install" | "load"; why: string; hint: string };

/**
 * Find the binding, and say what to do when it is not there.
 *
 * Deliberately not a dependency of this package: a native module that needs GTK headers
 * must never be able to stop `npm ci` — which is exactly what Electron's postinstall did.
 * So it is optional, and its absence is a sentence, not a stack trace.
 */
export function loadNodeGtk(
  requireFn: (id: string) => any = (id) => require(id),
  resolveFn: (id: string) => string = (id) => require.resolve(id)
): GtkLoad {
  try {
    resolveFn("node-gtk");
  } catch (e) {
    return {
      ok: false,
      step: "install",
      why: "node-gtk is not installed, so there is no GTK window to open.",
      // Both halves in one place: the binding, and the system libraries it binds to.
      hint:
        "npm install node-gtk   ·   Debian/Ubuntu: sudo apt install gtk4 gir1.2-webkit-6.0 · Fedora: sudo dnf install gtk4 webkitgtk6.0 · Arch: sudo pacman -S gtk4 webkitgtk-6.0 · brew: brew install gtk4 webkitgtk",
    };
  }
  try {
    return { ok: true, gi: requireFn("node-gtk") };
  } catch (e: any) {
    return {
      ok: false,
      step: "load",
      why: `node-gtk is installed but would not load: ${e?.message ?? e}`,
      hint: "the binding is compiled against a Node ABI and needs the GTK/WebKit libraries present; see docs/gui.md",
    };
  }
}

/**
 * The bridge, as the page receives it.
 *
 * Same eleven names and the same shapes as `preload.ts`. Requests carry an id; the
 * answer comes back through `__minterReply`, which Node calls with
 * `evaluateJavascript`.
 */
export function bridgeScript(): string {
  return `(() => {
  "use strict";
  if (window.minter) return;
  const pending = new Map();
  const listeners = { line: [], end: [] };
  let next = 0;

  const send = (channel, args) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    try {
      window.webkit.messageHandlers.minter.postMessage(JSON.stringify({ id, channel, args }));
    } catch (e) {
      pending.delete(id);
      reject(new Error("the minter window is not listening: " + e.message));
    }
  });

  window.__minterReply = (id, ok, value, error) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (ok) p.resolve(value); else p.reject(new Error(error || "refused"));
  };

  window.__minterEmit = (event, payload) => {
    const list = listeners[event] || [];
    for (const cb of list.slice()) { try { cb(payload); } catch (e) {} }
  };

  const listen = (event, cb) => {
    listeners[event].push(cb);
    return () => {
      const i = listeners[event].indexOf(cb);
      if (i >= 0) listeners[event].splice(i, 1);
    };
  };

  const bridge = {
    listActions: () => send("actions:list", []),
    preview: (actionId, values) => send("actions:preview", [actionId, values]),

    unlock: (passphrase) => send("wallet:unlock", [passphrase]),
    forget: () => send("wallet:forget", []),
    walletState: () => send("wallet:state", []),

    run: (actionId, values) => send("run:start", [actionId, values]),
    probe: (actionId, values, addresses) => send("run:probe", [actionId, values, addresses]),
    stop: (jobId) => send("run:stop", [jobId]),
    listJobs: () => send("jobs:list", []),
    replay: (jobId) => send("jobs:replay", [jobId]),

    onLine: (cb) => listen("line", cb),
    onEnd: (cb) => listen("end", cb),
  };

  Object.defineProperty(window, "minter", { value: bridge, writable: false });
})();
`;
}

/** The script that answers one request, as data rather than as code. */
export function replyScript(id: number, result: { ok: true; value: unknown } | { ok: false; error: string }): string {
  const [ok, payload, error] =
    result.ok === true ? [true, result.value ?? null, ""] : [false, null, result.error];
  // JSON.stringify twice: the payload travels as a JSON string literal, so a value that
  // contains quotes or newlines cannot become script.
  return `window.__minterReply(${Number(id)}, ${ok}, JSON.parse(${JSON.stringify(
    JSON.stringify(payload)
  )}), ${JSON.stringify(String(error))});`;
}

/** The script that pushes an event into the page (job output, job end). */
export function emitScript(event: "line" | "end", payload: unknown): string {
  return `window.__minterEmit(${JSON.stringify(event)}, JSON.parse(${JSON.stringify(JSON.stringify(payload))}));`;
}

/**
 * One message from the page, answered.
 *
 * The whole of the round trip that can be tested without a window: parse, dispatch
 * through the shared channel table, return the script that carries the answer.
 */
export function answerMessage(
  driver: GuiDriver,
  raw: string
): { id: number | null; script: string } {
  let parsed: any;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    // A JSCValue that survived as a JSON string arrives quoted once: unwrap it.
    if (typeof parsed === "string") parsed = JSON.parse(parsed);
  } catch (e: any) {
    return { id: null, script: replyScript(0, { ok: false, error: `malformed message: ${e?.message ?? e}` }) };
  }
  const id = Number(parsed?.id ?? 0);
  try {
    const value = handleChannel(driver, String(parsed?.channel ?? ""), parsed?.args ?? []);
    return { id, script: replyScript(id, { ok: true, value }) };
  } catch (e: any) {
    return { id, script: replyScript(id, { ok: false, error: e?.message ?? String(e) }) };
  }
}

/** `file:///…/renderer/index.html` — the page the view loads. */
export function rendererUrl(dir: string = RENDERER_DIR): string {
  return pathToFileURL(path.join(dir, "index.html")).href;
}

export interface GtkWindowOptions {
  rendererDir?: string;
  driver?: GuiDriver;
  /** Injected in tests: the whole GTK/WebKit surface, as a fake. */
  gtk?: { gi: any } | any;
  log?: (line: string) => void;
}

export interface GtkWindowResult {
  ok: boolean;
  /** The stage that stopped it, named for the operator. */
  step?: string;
  why?: string;
  hint?: string;
}

/** Call a method by whichever of its two spellings the binding exposes. */
function call(target: any, names: string[], ...args: any[]): any {
  for (const name of names) {
    if (typeof target?.[name] === "function") return target[name](...args);
  }
  throw new Error(`none of ${names.join(" / ")} exists on ${target?.constructor?.name ?? typeof target}`);
}

/** A JSCValue out of a script-message payload, as text. */
function jsValueText(value: any): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  for (const getter of ["toJson", "toString", "getValue"]) {
    if (typeof value?.[getter] === "function") {
      const out = getter === "toJson" ? value.toJson(0) : value[getter]();
      if (out != null) return String(out);
    }
  }
  return String(value);
}

/**
 * Open the window. Stage by stage, so a failure is a sentence rather than a stack.
 *
 * Blocks until the window closes (that is the GTK main loop) and returns what happened.
 */
export function runGtkWindow(opts: GtkWindowOptions = {}): GtkWindowResult {
  const log = opts.log ?? ((line: string) => console.log(line));
  const driver = opts.driver ?? new GuiDriver();

  const loaded: GtkLoad = opts.gtk ? { ok: true, gi: (opts.gtk as any).gi ?? opts.gtk } : loadNodeGtk();
  if (!loaded.ok) return { ok: false, step: loaded.step, why: loaded.why, hint: loaded.hint };
  const gi = loaded.gi;

  // 1. GTK 4. GTK 3 would need WebKit2 4.x and a different window API; say so instead of
  // guessing which generation this machine has.
  let Gtk: any;
  try {
    Gtk = gi.require("Gtk", "4.0");
  } catch (e: any) {
    return {
      ok: false,
      step: "gtk4",
      why: `the GTK 4 typelib is not available: ${e?.message ?? e}`,
      hint:
        "Debian/Ubuntu: sudo apt install gtk4 gir1.2-gtk-4.0 · Fedora: sudo dnf install gtk4 · Arch: sudo pacman -S gtk4 · brew: brew install gtk4",
    };
  }

  // 2. WebKit. 6.0 for GTK4; 4.1 is the GTK3 generation and is tried only to say why it
  // is the wrong one.
  let WebKit: any;
  let webkitNs = "WebKit";
  try {
    WebKit = gi.require("WebKit", "6.0");
  } catch (e: any) {
    try {
      gi.require("WebKit2", "4.1");
      return {
        ok: false,
        step: "webkit-version",
        why: "only WebKit2 4.1 (the GTK 3 generation) is installed; this window is GTK 4 and needs WebKit 6.0.",
        hint: "Debian/Ubuntu: sudo apt install gir1.2-webkit-6.0 · Fedora: sudo dnf install webkitgtk6.0 · Arch: sudo pacman -S webkitgtk-6.0",
      };
    } catch (e2: any) {
      return {
        ok: false,
        step: "webkit",
        why: `no WebKit typelib is available: ${e2?.message ?? e2}`,
        hint: "Debian/Ubuntu: sudo apt install gir1.2-webkit-6.0 · Fedora: sudo dnf install webkitgtk6.0 · Arch: sudo pacman -S webkitgtk-6.0 · brew: brew install webkitgtk",
      };
    }
  }

  // 3. The application and its one window. GTK 4 has no Gtk.init(): the main loop belongs
  // to Gtk.Application, and the window is built on its "activate".
  let app: any;
  try {
    app = new Gtk.Application({ applicationId: "com.minter.window" });
  } catch (e: any) {
    return { ok: false, step: "application", why: `could not create the GTK application: ${e?.message ?? e}` };
  }

  const state: { view: any; ucm: any; win: any } = { view: null, ucm: null, win: null };

  app.on("activate", () => {
    // The content manager is a construct-only property of the view: it has to exist
    // before the view does, or the bridge is silently absent.
    const ucm = new WebKit.UserContentManager();

    // Connect before registering: WebKit's own documentation warns that a message that
    // arrives between the two is lost, and a lost first message is a blank window.
    ucm.connect("script-message-received::minter", (_manager: any, value: any) => {
      const { script } = answerMessage(driver, jsValueText(value));
      try {
        call(state.view, ["evaluateJavascript", "evaluate_javascript"], script, -1, null, null, null, () => {});
      } catch (e) {
        /* the view may be gone: closing the window is not an error */
      }
    });
    call(ucm, ["registerScriptMessageHandler", "register_script_message_handler"], "minter", null);

    // The bridge, before the page's own scripts run.
    const userScript = WebKit.UserScript.new(
      bridgeScript(),
      WebKit.UserContentInjectedFrames.TOP_FRAME,
      WebKit.UserScriptInjectionTime.START,
      null,
      null
    );
    call(ucm, ["addScript", "add_script"], userScript);

    const view = new WebKit.WebView({ userContentManager: ucm });
    const win = new Gtk.ApplicationWindow({
      application: app,
      title: "minter",
      defaultWidth: 1280,
      defaultHeight: 860,
    });
    call(win, ["setChild", "set_child"], view);
    call(win, ["present"]);

    state.view = view;
    state.ucm = ucm;
    state.win = win;

    // Output flows the other way: driver events are pushed into the page as they happen.
    driver.onLine((_event, job, line) => {
      try {
        call(state.view, ["evaluateJavascript", "evaluate_javascript"], emitScript("line", { jobId: job.id, ...line }), -1, null, null, null, () => {});
      } catch (e) {
        /* view gone */
      }
    });
    driver.onEnd((_event, job) => {
      try {
        call(
          state.view,
          ["evaluateJavascript", "evaluate_javascript"],
          emitScript("end", {
            jobId: job.id,
            exitCode: job.exitCode,
            endedAt: job.endedAt,
            walletLocked: job.walletLocked,
            stopRequested: job.stopRequested,
          }),
          -1,
          null,
          null,
          null,
          () => {}
        );
      } catch (e) {
        /* view gone */
      }
    });

    try {
      call(view, ["loadUri", "load_uri"], rendererUrl(opts.rendererDir ?? RENDERER_DIR));
    } catch (e: any) {
      log(`  ❌ the page did not load: ${e?.message ?? e}`);
    }
  });

  // 4. The main loop. node-gtk exposes GTK4's run in two spellings depending on version.
  try {
    const run = app.runAsync ?? app.run;
    if (typeof run === "function") run.call(app, []);
  } catch (e: any) {
    return { ok: false, step: "loop", why: `the GTK main loop did not start: ${e?.message ?? e}` };
  }

  log(`  opening the minter window… (${webkitNs} · GTK 4)`);
  return { ok: true };
}
