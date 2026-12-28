// ── `--gui`: a local driver for this CLI, not a second implementation ────────
//
// Opt-in only: `node dist/index.js --gui` starts it, and nothing else in the CLI
// changes behaviour. Every button maps to an argv for an entrypoint that already
// exists, spawned as a child process, so the browser inherits the CLI's refusals
// verbatim — --max-price on the send path, the contract screen, "unknown is not
// zero", the auth-gate scan. Re-implementing any of that in the UI would reopen
// the exact gap this repo just closed.
//
// SECURITY MODEL (read this before changing anything):
//
//   * Loopback only by default, ephemeral port.
//   * A random token per launch, required on EVERY request. Without it, any web
//     page you have open could POST to localhost and fire a mint — the classic
//     browser-to-localhost CSRF. Accept requests with no Origin header (curl,
//     the CLI itself) and same-origin ones; reject the rest.
//   * Host header must be loopback, which defeats DNS rebinding.
//   * No CORS headers, ever. No cookie. No X-Frame-Options (the sandbox preview
//     renders the app in an iframe, and a frame-deny header would break it) —
//     the token plus the Origin check are what actually protect the port.
//   * The wallet passphrase travels ONLY in the child's environment as
//     WALLETS_PASSPHRASE, which is the headless mechanism this repo already
//     documents and uses. It is never argv (world-readable in `ps`), never
//     logged, never stored in a job record, and never echoed back.
//
// What this is NOT: a remote service. Binding it to 0.0.0.0 is possible for a
// container preview and prints a warning when you do, because a reachable GUI
// with a passphrase field is a very different risk from a loopback one.

import * as http from "node:http";
import * as crypto from "node:crypto";
import { spawn as nodeSpawn } from "node:child_process";
import { ACTIONS, actionById, buildArgv, type GuiAction } from "./actions";
import { renderAppCss, renderAppJs, renderHtml, renderTokenPage } from "./ui";
import { swallow } from "../swallow";
import { checkWalletPassphrase, type WalletPassCheck } from "./wallet-check";

export interface Job {
  id: string;
  actionId: string;
  label: string;
  argv: string[];
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  lines: string[];
  /** Lines dropped from the front of the buffer, so a digest never implies "all". */
  dropped: number;
  /** True when the child was given WALLETS_PASSPHRASE (never its value). */
  walletUnlocked: boolean;
  warnings: string[];
}

export interface ChildHandle {
  stop: () => void;
}

/** Injected in tests so the HTTP layer can be exercised without spawning. */
export type SpawnFn = (
  argv: string[],
  env: Record<string, string | undefined>,
  onLine: (stream: "out" | "err", line: string) => void,
  onExit: (code: number | null) => void
) => ChildHandle;

export interface GuiServerOptions {
  /** 0 = ephemeral. */
  port?: number;
  host?: string;
  token?: string;
  /** Skip printing/opening a browser (tests, headless). */
  quiet?: boolean;
  spawnImpl?: SpawnFn;
  /** Node executable used for the CLI child. */
  execPath?: string;
  /** Path to the CLI entry script. */
  scriptPath?: string;
  /** Called when a job finishes (the CLI's own logger already writes a log). */
  onJobEnd?: (job: Job) => void;
  maxLines?: number;
  /** Injected in tests; defaults to the real wallet-file check. */
  verifyPassphrase?: (pass: string) => WalletPassCheck;
}

export interface GuiServer {
  server: http.Server;
  port: number;
  token: string;
  url: string;
  close: () => Promise<void>;
  jobs: () => Job[];
  /** Secrets are held here for the life of the process only. */
  setWalletPassphrase: (pass: string | null) => void;
  hasWalletPassphrase: () => boolean;
  /** What the wallet file looked like the last time an unlock was attempted. */
  walletReport: () => WalletPassCheck | null;
}

const MAX_BODY_BYTES = 256 * 1024;

const defaultSpawn: SpawnFn = (argv, env, onLine, onExit) => {
  const child = nodeSpawn(argv[0], argv.slice(1), {
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pump = (stream: "out" | "err") => (buf: Buffer) => {
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      if (line.trim() !== "") onLine(stream, line);
    }
  };
  child.stdout?.on("data", pump("out"));
  child.stderr?.on("data", pump("err"));
  child.on("error", (e) => {
    onLine("err", `spawn failed: ${e.message}`);
    onExit(null);
  });
  child.on("exit", (code) => onExit(code));
  return {
    stop: () => {
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch (e) {
            swallow(e, "gui/server.ts:kill");
          }
        }, 3000).unref();
      } catch (e) {
        swallow(e, "gui/server.ts:stop");
      }
    },
  };
};

/** Constant-time token comparison; a length mismatch is still a rejection. */
export function tokenMatches(expected: string, got: string | null | undefined): boolean {
  if (!got) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.replace(/:\d+$/, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

function isSameOrigin(origin: string | undefined, hostHeader: string | undefined): boolean {
  if (!origin) return true; // curl / the CLI / same-process tools send none
  try {
    const o = new URL(origin);
    return !!hostHeader && o.host === hostHeader;
  } catch (e) {
    return swallow(e, "gui/server.ts:isSameOrigin") ?? false;
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("body is not JSON"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Create the GUI server without starting it.
 *
 * Split from `runGuiCli` so tests can drive the HTTP surface directly and so the
 * caller decides when to listen.
 */
export function createGuiServer(opts: GuiServerOptions = {}): GuiServer {
  const token = opts.token ?? crypto.randomBytes(24).toString("hex");
  const host = opts.host ?? "127.0.0.1";
  const maxLines = opts.maxLines ?? 4000;
  const jobs: Job[] = [];
  const children = new Map<string, ChildHandle>();
  const subscribers = new Map<string, Set<http.ServerResponse>>();
  let walletPassphrase: string | null = null;
  let walletReport: WalletPassCheck | null = null;
  let boundPort = opts.port ?? 0;
  const verifyPassphrase = opts.verifyPassphrase ?? ((pass: string) => checkWalletPassphrase(pass));

  const spawnImpl: SpawnFn = opts.spawnImpl ?? defaultSpawn;
  const execPath = opts.execPath ?? process.execPath;
  const scriptPath = opts.scriptPath ?? process.argv[1] ?? "";

  const broadcast = (jobId: string, event: string, data: unknown) => {
    const set = subscribers.get(jobId);
    if (!set) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of set) {
      try {
        res.write(payload);
      } catch (e) {
        swallow(e, "gui/server.ts:broadcast");
      }
    }
  };

  const pushLine = (job: Job, stream: "out" | "err", line: string) => {
    job.lines.push(stream === "err" ? line : line);
    if (job.lines.length > maxLines) {
      job.lines.shift();
      job.dropped++;
    }
    broadcast(job.id, "line", { stream, line });
  };

  const startJob = (action: GuiAction, values: Record<string, any>): { job: Job; warnings: string[] } => {
    const { argv, warnings } = buildArgv(action, values);
    const id = crypto.randomBytes(8).toString("hex");
    const job: Job = {
      id,
      actionId: action.id,
      label: action.label,
      argv,
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      lines: [],
      dropped: 0,
      walletUnlocked: !!(action.needsWalletPass && walletPassphrase),
      warnings,
    };
    jobs.unshift(job);
    if (jobs.length > 100) jobs.pop();

    const env: Record<string, string | undefined> = { ...process.env };
    // The passphrase is this process's, held in memory, handed to the child's
    // environment for the length of the run. Never argv, never a log line.
    if (action.needsWalletPass && walletPassphrase) env.WALLETS_PASSPHRASE = walletPassphrase;
    else delete env.WALLETS_PASSPHRASE;

    const handle = spawnImpl(
      [execPath, scriptPath, ...argv],
      env,
      (stream, line) => pushLine(job, stream, line),
      (code) => {
        job.exitCode = code;
        job.endedAt = Date.now();
        children.delete(id);
        broadcast(id, "end", { exitCode: code, endedAt: job.endedAt });
        opts.onJobEnd?.(job);
      }
    );
    children.set(id, handle);
    return { job, warnings };
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

    // Token first: nothing below runs for an unauthenticated caller.
    const supplied = url.searchParams.get("token") ?? (req.headers["x-minter-token"] as string | undefined);
    if (!tokenMatches(token, supplied)) {
      // A browser that lands here without the token gets an explanation instead
      // of a JSON blob — a preview pane or an old bookmark is the usual cause.
      // The token is never echoed back, and neither page reveals anything else.
      const wantsHtml = String(req.headers.accept ?? "").includes("text/html");
      if (wantsHtml && req.method === "GET") {
        const body = renderTokenPage();
        res.writeHead(401, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors *",
          "content-length": Buffer.byteLength(body),
        });
        return res.end(body);
      }
      return json(res, 401, { error: "missing or wrong token — open the URL the CLI printed" });
    }
    if (!isLoopbackHost(req.headers.host) && host === "127.0.0.1") {
      // DNS rebinding: a name that resolves to 127.0.0.1 is not a loopback Host.
      return json(res, 403, { error: "host header is not loopback" });
    }
    if (req.method !== "GET" && !isSameOrigin(req.headers.origin, req.headers.host)) {
      return json(res, 403, { error: "cross-origin request refused" });
    }

    const parts = url.pathname.split("/").filter(Boolean);

    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html = renderHtml(token);
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "content-security-policy":
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors *",
        });
        return res.end(html);
      }
      if (req.method === "GET" && url.pathname === "/app.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        return res.end(renderAppJs(token));
      }
      if (req.method === "GET" && url.pathname === "/app.css") {
        res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
        return res.end(renderAppCss());
      }

      if (req.method === "GET" && url.pathname === "/api/actions") {
        return json(res, 200, {
          actions: ACTIONS,
          chainCount: ACTIONS.length,
          walletPassphraseHeld: !!walletPassphrase,
          wallet: walletReport,
        });
      }

      if (req.method === "GET" && url.pathname === "/api/jobs") {
        return json(res, 200, {
          jobs: jobs.map((j) => ({
            id: j.id,
            actionId: j.actionId,
            label: j.label,
            argv: j.argv,
            startedAt: j.startedAt,
            endedAt: j.endedAt,
            exitCode: j.exitCode,
            lineCount: j.lines.length,
            walletUnlocked: j.walletUnlocked,
          })),
        });
      }

      if (req.method === "POST" && url.pathname === "/api/wallet") {
        const body = await readBody(req);
        if (body?.passphrase === null) {
          walletPassphrase = null;
          walletReport = null;
          return json(res, 200, { held: false, note: "forgotten" });
        }
        const pass = typeof body?.passphrase === "string" ? body.passphrase : "";
        if (!pass) return json(res, 400, { error: "passphrase must be a non-empty string" });

        // A headless GUI is the only place a passphrase is typed outside the
        // terminal's masked prompt, so storing it is not enough: check that it
        // opens the wallet file this CLI would actually read, and refuse to hold
        // a secret that cannot work. "Held" without "verified" was the bug.
        let check: WalletPassCheck;
        try {
          check = verifyPassphrase(pass);
        } catch (e: any) {
          walletReport = null;
          return json(res, 500, { held: false, error: e?.message ?? "could not check the wallet file" });
        }
        walletReport = check;
        if (!check.usable) {
          walletPassphrase = null;
          const status = check.state === "encrypted" ? 400 : 200;
          return json(res, status, { held: false, note: check.note, wallet: check });
        }
        // Held in memory for the life of this process only; never argv, never a
        // log line, never in a response.
        walletPassphrase = pass;
        return json(res, 200, { held: true, note: check.note, wallet: check });
      }

      if (req.method === "POST" && url.pathname === "/api/run") {
        const body = await readBody(req);
        const action = actionById(String(body?.actionId ?? ""));
        if (!action) return json(res, 400, { error: `unknown action: ${body?.actionId}` });
        try {
          const { job, warnings } = startJob(action, body?.values ?? {});
          return json(res, 200, { jobId: job.id, argv: job.argv, warnings });
        } catch (e: any) {
          return json(res, 400, { error: e?.message ?? String(e) });
        }
      }

      if (parts[0] === "api" && parts[1] === "jobs" && parts[3] === "stream" && req.method === "GET") {
        const job = jobs.find((j) => j.id === parts[2]);
        if (!job) return json(res, 404, { error: "no such job" });
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        // Replay what already happened, then follow.
        for (const line of job.lines) res.write(`event: line\ndata: ${JSON.stringify({ stream: "out", line })}\n\n`);
        if (job.endedAt) {
          res.write(`event: end\ndata: ${JSON.stringify({ exitCode: job.exitCode, endedAt: job.endedAt })}\n\n`);
          return res.end();
        }
        const set = subscribers.get(job.id) ?? new Set();
        set.add(res);
        subscribers.set(job.id, set);
        req.on("close", () => set.delete(res));
        return;
      }

      if (parts[0] === "api" && parts[1] === "jobs" && parts[3] === "stop" && req.method === "POST") {
        const handle = children.get(parts[2]);
        if (!handle) return json(res, 404, { error: "no running job with that id" });
        handle.stop();
        return json(res, 200, { stopped: true });
      }

      return json(res, 404, { error: "not found" });
    } catch (e: any) {
      return json(res, 500, { error: e?.message ?? String(e) });
    }
  });

  server.on("listening", () => {
    const addr = server.address();
    if (addr && typeof addr === "object") boundPort = addr.port;
  });

  return {
    server,
    get port() {
      return boundPort;
    },
    token,
    get url() {
      return `http://${host}:${boundPort}/?token=${token}`;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const handle of children.values()) handle.stop();
        for (const set of subscribers.values()) for (const res of set) res.end();
        server.close(() => resolve());
      }),
    jobs: () => jobs.slice(),
    setWalletPassphrase: (pass) => {
      walletPassphrase = pass;
    },
    hasWalletPassphrase: () => !!walletPassphrase,
    walletReport: () => walletReport,
  } as GuiServer;
}

/** Open a browser without caring whether the opener exists. */
function openBrowser(url: string): void {
  const cmd =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = nodeSpawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch (e) {
    swallow(e, "gui/server.ts:openBrowser");
  }
}

/**
 * `--gui` entrypoint.
 *
 * Flags: --port <n>, --host <h>, --no-open. Everything else after `--gui` is
 * ignored, so `--gui --debug` keeps working (debug is handled by index.ts).
 */
export async function runGuiCli(args: string[]): Promise<number> {
  let port = Number(process.env.MINTER_GUI_PORT ?? 0);
  let host = process.env.MINTER_GUI_HOST ?? "127.0.0.1";
  let open = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--port") port = Number(args[++i] ?? port);
    else if (a === "--host") host = String(args[++i] ?? host);
    else if (a === "--no-open") open = false;
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error("❌ --port must be an integer between 0 and 65535.");
    return 2;
  }

  const gui = createGuiServer({ port, host });
  await new Promise<void>((resolve, reject) => {
    gui.server.once("error", reject);
    gui.server.listen(port, host, () => resolve());
  });

  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  console.log("");
  console.log(`  GUI listening on ${host}:${gui.port}`);
  console.log(`  Open: ${gui.url}`);
  console.log("");
  console.log("  Every button runs the same CLI entrypoint a terminal would, so the");
  console.log("  same refusals apply (--max-price, contract screen, auth-gate scan).");
  console.log("  The wallet passphrase, if you enter one, is held in memory only and");
  console.log("  passed to each child as WALLETS_PASSPHRASE — never argv, never logged.");
  if (!loopback) {
    console.warn("");
    console.warn(`  ⚠ Bound to ${host}, not loopback. Anyone who can reach this port and`);
    console.warn("    has the token can drive the CLI. Use this for a container preview only.");
  }
  console.log("");
  console.log("  Ctrl+C stops the server. Nothing is sent until you press Run.");
  console.log("");

  if (open) openBrowser(gui.url);

  await new Promise<void>((resolve) => {
    const stop = async () => {
      await gui.close();
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  return 0;
}
