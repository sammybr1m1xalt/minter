// ── The window, served to a browser ──────────────────────────────────────────
//
// The same renderer, the same driver, no Electron. This is the whole point: the
// window's interface is files (HTML, CSS, JS, woff2) and its abilities are
// `GuiDriver` — one class with no Electron import in it. Electron supplies two
// things and only two: a Chromium to draw the page, and a transport between the
// page and the driver. A browser already has the first; this file is the second.
//
// What changes, honestly:
//   - the page travels over loopback HTTP instead of `file://`
//   - the transport is fetch + server-sent events instead of ipcRenderer
//   - the token in the URL is what makes the loopback server unusable by anything
//     else on the machine; Electron needed no token because a `file://` page has
//     exactly one client
//
// What does not change: the renderer files, the driver, the CLI behind it, every
// refusal, and the shape of every reply — the bridge below mirrors the preload
// method for method, so `window.minter` means the same thing in both worlds.

import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { GuiDriver } from "./driver";
import { handleChannel } from "./channels";
import { CLI_ENTRY, RENDERER_DIR } from "./paths";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

// The channel table is not a per-transport thing: preload, HTTP and GTK must answer
// identically or the difference surfaces as an app bug. It lives in channels.ts.
export { handleChannel };

export interface WebGuiOptions {
  rendererDir?: string;
  /** The same driver the window uses. Injected in tests. */
  driver?: GuiDriver;
  /** 0 (default) lets the OS pick a free port. */
  port?: number;
  /** Loopback by default. A preview proxy needs 0.0.0.0 and is opt-in. */
  host?: string;
  /** Fixed token for tests; generated otherwise. */
  token?: string;
}

export interface WebGui {
  url: string;
  token: string;
  close: () => Promise<void>;
}

/** The bridge, as the page receives it. Same names, same shapes, HTTP transport. */
export function bridgeSource(token: string): string {
  return `(() => {
  "use strict";
  const TOKEN = ${JSON.stringify(token)};

  async function call(channel, ...args) {
    const res = await fetch("/api/call", {
      method: "POST",
      headers: { "content-type": "application/json", "x-minter-token": TOKEN },
      body: JSON.stringify({ channel, args }),
    });
    const body = await res.json();
    if (!body.ok) throw new Error(body.error || "the minter server refused this call");
    return body.value;
  }

  function subscribe(name, cb) {
    const es = new EventSource("/api/events?token=" + encodeURIComponent(TOKEN));
    const handler = (e) => cb(JSON.parse(e.data));
    es.addEventListener(name, handler);
    return () => es.close();
  }

  const bridge = {
    identity: () => call("app:identity"),
    listActions: () => call("actions:list"),
    preview: (actionId, values) => call("actions:preview", actionId, values),

    unlock: (passphrase) => call("wallet:unlock", passphrase),
    forget: () => call("wallet:forget"),
    walletState: () => call("wallet:state"),

    run: (actionId, values) => call("run:start", actionId, values),
    probe: (actionId, values, addresses) => call("run:probe", actionId, values, addresses),
    stop: (jobId) => call("run:stop", jobId),
    listJobs: () => call("jobs:list"),
    replay: (jobId) => call("jobs:replay", jobId),

    onLine: (cb) => subscribe("line", cb),
    onEnd: (cb) => subscribe("end", cb),
  };

  Object.defineProperty(window, "minter", { value: bridge, writable: false });
})();
`;
}

/**
 * Local pages are the only intended caller, but the token is the gate, not the origin.
 *
 * A browser gives a page served into a sandboxed frame an opaque origin, so its
 * `fetch` to this server is cross-origin and a response without these headers is
 * discarded by the browser — the calls would fail while the page rendered fine. CORS
 * cannot be the security boundary here anyway: anything on this machine can POST to
 * loopback without one. The token can, and does.
 */
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, x-minter-token",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

function send(res: http.ServerResponse, status: number, body: string, type: string): void {
  res.writeHead(status, { ...CORS, "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

function sameToken(given: string | undefined, token: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function startWebGui(opts: WebGuiOptions = {}): Promise<WebGui> {
  const dir = opts.rendererDir ?? RENDERER_DIR;
  const host = opts.host ?? "127.0.0.1";
  const token = opts.token ?? randomBytes(24).toString("hex");
  // The child is the CLI, exactly as in the Electron window. Without this the driver
  // falls back to `process.argv[1]` — which here is `scripts/gui-web.cjs`, so every
  // press re-ran the web server instead of `minter` (its banner turned up in the
  // console pane, and a second server on a new port came up beside the first).
  const d = opts.driver ?? new GuiDriver({ scriptPath: CLI_ENTRY });

  const indexHtml = fs.readFileSync(path.join(dir, "index.html"), "utf8");
  // Injected, not edited: the renderer keeps its two script tags and its ordering,
  // and the bridge lands before them the way a preload script would.
  let page = indexHtml.replace(
    '<script src="view-model.js"></script>',
    `<script src="bridge.js?t=${encodeURIComponent(token)}"></script>\n<script src="view-model.js"></script>`
  );

  // The file:// page is `default-src 'none'` because it has no network at all, and that
  // is still true here — but the bridge has to reach /api/call and /api/events on this
  // page's own origin, which `default-src 'none'` forbids. So this transport grants the
  // page exactly one permission and nothing else; without it the window boots to
  // "Failed to fetch" with a correct-looking page behind it.
  //
  // Only if the page does not already grant it: index.html carries `connect-src 'self'`
  // itself now, and a second copy makes Chromium ignore the repeat and log "Ignoring
  // duplicate Content-Security-Policy directive 'connect-src'" on every launch. A
  // directive inside a longer policy counts, so this checks the page, not the neighbour.
  if (!page.includes("connect-src")) {
    page = page.replace("default-src 'none';", "default-src 'none'; connect-src 'self';");
  }

  // One driver, one set of listeners, many connections — the same arrangement the
  // window has with its single webContents, and it keeps the driver's listener list
  // from growing every time a tab reconnects.
  const subscribers = new Set<(event: string, payload: unknown) => void>();
  const broadcast = (event: string, payload: unknown) => {
    for (const write of subscribers) write(event, payload);
  };
  d.onLine((_e, job, line) => broadcast("line", { jobId: job.id, ...line }));
  d.onEnd((_e, job) =>
    broadcast("end", {
      jobId: job.id,
      exitCode: job.exitCode,
      endedAt: job.endedAt,
      walletLocked: job.walletLocked,
      stopRequested: job.stopRequested,
    })
  );

  // Loopback-only is the safe default, so the token gates the page and the bridge as
  // well as the calls: anyone who can load the page learns the token, which would
  // make the token decorative. A server deliberately exposed to a proxy (a preview,
  // a container) says so by binding wider, and then the page is reachable by whoever
  // can reach the port — which is the point of exposing it.
  const gated = host === "127.0.0.1" || host === "::1" || host === "localhost";

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = decodeURIComponent(url.pathname);
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      res.end();
      return;
    }

    if (pathname === "/" || pathname === "/index.html") {
      if (gated && !sameToken(url.searchParams.get("t") ?? undefined, token)) {
        return send(res, 403, "forbidden: open the URL minter printed, it carries the token", TYPES[".txt"]);
      }
      return send(res, 200, page, TYPES[".html"]);
    }
    if (pathname === "/bridge.js") {
      if (gated && !sameToken(url.searchParams.get("t") ?? undefined, token)) {
        return send(res, 403, "forbidden", TYPES[".txt"]);
      }
      return send(res, 200, bridgeSource(token), TYPES[".js"]);
    }

    if (pathname === "/api/events") {
      if (!sameToken(url.searchParams.get("token") ?? undefined, token)) {
        return send(res, 403, "forbidden", TYPES[".txt"]);
      }
      res.writeHead(200, {
        ...CORS,
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      const write = (event: string, payload: unknown) => {
        try {
          res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        } catch (e) {
          /* a closed tab: the broadcast loop drops it below */
        }
      };
      subscribers.add(write);
      // A heartbeat, so a proxy that idles half-closes rather than the page
      // silently stopping: EventSource reconnects on a write failure, not on silence.
      const beat = setInterval(() => write("beat", Date.now()), 15_000);
      res.on("close", () => {
        clearInterval(beat);
        subscribers.delete(write);
      });
      return;
    }

    if (pathname === "/api/call") {
      if (req.method !== "POST") return send(res, 405, "POST only", TYPES[".txt"]);
      if (!sameToken(req.headers["x-minter-token"] as string | undefined, token)) {
        return send(res, 200, JSON.stringify({ ok: false, error: "refused: bad token" }), TYPES[".json"]);
      }
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 1_000_000) req.destroy();
      });
      req.on("end", () => {
        let value: unknown;
        let ok = true;
        let error = "";
        try {
          const body = JSON.parse(raw || "{}") as { channel?: string; args?: unknown[] };
          value = handleChannel(d, String(body.channel), body.args ?? []);
        } catch (e: any) {
          ok = false;
          error = e?.message ?? String(e);
        }
        send(res, 200, JSON.stringify(ok ? { ok: true, value } : { ok: false, error }), TYPES[".json"]);
      });
      return;
    }

    // Static files, from the renderer directory only. `relative` rather than a string
    // prefix: `/renderer-evil` starts with `/renderer` and is not inside it.
    const file = path.resolve(dir, pathname.replace(/^\/+/, ""));
    const rel = path.relative(path.resolve(dir), file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return send(res, 403, "forbidden", TYPES[".txt"]);
    try {
      const body = fs.readFileSync(file);
      res.writeHead(200, {
        ...CORS,
        "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
        "content-length": body.length,
      });
      res.end(body);
    } catch (e) {
      send(res, 404, `not found: ${pathname}`, TYPES[".txt"]);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const shown = host === "0.0.0.0" ? "127.0.0.1" : host;

  return {
    url: `http://${shown}:${port}/?t=${token}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
