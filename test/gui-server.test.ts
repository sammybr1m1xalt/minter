// The GUI's HTTP surface is the part that can spend money, so it is tested
// against its refusals rather than its happy path: no token, foreign Host,
// cross-origin POST, and the promise that a passphrase never appears in argv or
// in any JSON response.
//
// Spawning is stubbed. Nothing here starts a child process or touches a chain.

import * as http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createGuiServer, tokenMatches, type GuiServer } from "../src/gui/server";

type Handle = { stop: () => void };

interface Captured {
  argv: string[];
  env: Record<string, string | undefined>;
  stop: () => void;
}

/** A spawn stub that records argv/env and finishes on the next tick. */
function recorder(): { calls: Captured[]; spawnImpl: any } {
  const calls: Captured[] = [];
  const spawnImpl = (
    argv: string[],
    env: Record<string, string | undefined>,
    onLine: (s: "out" | "err", l: string) => void,
    onExit: (c: number | null) => void
  ): Handle => {
    const call: Captured = { argv, env, stop: () => {} };
    calls.push(call);
    onLine("out", "hello from the stub");
    onLine("err", "a warning line");
    setImmediate(() => onExit(0));
    return { stop: () => {} };
  };
  return { calls, spawnImpl };
}

const started: GuiServer[] = [];

async function launch(overrides: Record<string, unknown> = {}): Promise<{ gui: GuiServer; calls: Captured[] }> {
  const rec = recorder();
  const gui = createGuiServer({
    port: 0,
    host: "127.0.0.1",
    quiet: true,
    token: "test-token-0123456789",
    spawnImpl: rec.spawnImpl,
    execPath: "/usr/bin/node",
    scriptPath: "/repo/dist/index.js",
    ...overrides,
  } as any);
  await new Promise<void>((resolve, reject) => {
    gui.server.once("error", reject);
    gui.server.listen(gui.port, "127.0.0.1", () => resolve());
  });
  started.push(gui);
  return { gui, calls: rec.calls };
}

afterEach(async () => {
  while (started.length) await started.pop()!.close();
});

const base = (gui: GuiServer) => `http://127.0.0.1:${gui.port}`;

/** fetch() refuses to fake the Host header, so this one test speaks HTTP/1.1. */
function rawGet(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("tokenMatches", () => {
  it("rejects a missing, short or wrong token", () => {
    expect(tokenMatches("abc", null)).toBe(false);
    expect(tokenMatches("abc", undefined)).toBe(false);
    expect(tokenMatches("abc", "")).toBe(false);
    expect(tokenMatches("abc", "ab")).toBe(false);
    expect(tokenMatches("abc", "abd")).toBe(false);
  });

  it("accepts an exact match", () => {
    expect(tokenMatches("abc", "abc")).toBe(true);
  });
});

describe("gui server auth", () => {
  it("401s every route without the token, including the page itself", async () => {
    const { gui } = await launch();
    for (const path of ["/", "/app.js", "/app.css", "/api/actions", "/api/jobs"]) {
      const res = await fetch(base(gui) + path);
      expect(res.status, path).toBe(401);
    }
    const post = await fetch(base(gui) + "/api/run", { method: "POST", body: "{}" });
    expect(post.status).toBe(401);
  });

  it("explains the 401 to a browser instead of returning JSON", async () => {
    const { gui } = await launch();
    const res = await fetch(`${base(gui)}/`, { headers: { accept: "text/html,application/xhtml+xml" } });
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Token required");
    // It explains without handing anything back.
    expect(html).not.toContain("test-token-0123456789");
    // A non-browser caller still gets JSON it can parse.
    const api = await fetch(`${base(gui)}/api/actions`);
    expect((await api.json()).error).toMatch(/token/);
  });

  it("serves the page and assets with the token, and forbids inline script", async () => {
    const { gui } = await launch();
    const res = await fetch(`${base(gui)}/?token=test-token-0123456789`);
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("'unsafe-inline'");
    const html = await res.text();
    expect(html).toContain("/app.js");

    const js = await fetch(`${base(gui)}/app.js?token=test-token-0123456789`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(await js.text()).toContain("x-minter-token");
  });

  it("403s a non-loopback Host header even with a valid token (DNS rebinding)", async () => {
    const { gui } = await launch();
    const path = "/api/actions?token=test-token-0123456789";
    expect(await rawGet(gui.port, path, { host: "evil.example.com" })).toBe(403);
    // …and the same request with a loopback Host is served, so the check is the
    // Host header and not a blanket refusal.
    expect(await rawGet(gui.port, path, { host: `127.0.0.1:${gui.port}` })).toBe(200);
  });

  it("403s a POST whose Origin is another site (browser CSRF)", async () => {
    const { gui } = await launch();
    const res = await fetch(`${base(gui)}/api/run?token=test-token-0123456789`, {
      method: "POST",
      headers: { origin: "https://evil.example.com", "content-type": "application/json" },
      body: JSON.stringify({ actionId: "doctor", values: {} }),
    });
    expect(res.status).toBe(403);
  });
});

describe("gui server runs", () => {
  it("lists actions, and reports no passphrase before one is offered", async () => {
    const { gui } = await launch();
    const res = await fetch(`${base(gui)}/api/actions?token=test-token-0123456789`);
    const body = await res.json();
    expect(body.actions.length).toBeGreaterThan(10);
    expect(body.walletPassphraseHeld).toBe(false);
    expect(body.actions.map((a: any) => a.id)).toContain("mints");
  });

  it("spawns the CLI with the built argv and streams the result", async () => {
    const { gui, calls } = await launch();
    const res = await fetch(`${base(gui)}/api/run`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({ actionId: "auth-scan", values: { target: "https://example.test/" } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.argv).toEqual(["--auth-scan", "https://example.test/"]);
    expect(calls[0].argv).toEqual([
      "/usr/bin/node",
      "/repo/dist/index.js",
      "--auth-scan",
      "https://example.test/",
    ]);

    // The stream replays what already happened, even for a finished job.
    const stream = await fetch(`${base(gui)}/api/jobs/${body.jobId}/stream?token=test-token-0123456789`);
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const text = await stream.text();
    expect(text).toContain("hello from the stub");
    expect(text).toContain("event: end");
    expect(text).toContain('"exitCode":0');
  });

  it("refuses an action with a blank required field instead of spawning", async () => {
    const { gui, calls } = await launch();
    const res = await fetch(`${base(gui)}/api/run`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({ actionId: "auth-scan", values: {} }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Site URL is required/);
    expect(calls.length).toBe(0);
  });

  it("refuses an unknown action id", async () => {
    const { gui, calls } = await launch();
    const res = await fetch(`${base(gui)}/api/run`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({ actionId: "definitely-not-real", values: {} }),
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe("gui server passphrase handling", () => {
  it("hands the passphrase to the child env, never to argv or a response body", async () => {
    const { gui, calls } = await launch({
      // Stand in for a real encrypted wallet file; the check itself has its own suite.
      verifyPassphrase: () => ({
        state: "encrypted",
        path: "wallets.json",
        verified: true,
        usable: true,
        walletCount: 1,
        note: "unlocked wallets.json (1 wallet)",
      }),
    });
    const secret = "correct horse battery staple";

    const put = await fetch(`${base(gui)}/api/wallet`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({ passphrase: secret }),
    });
    const putBody = await put.json();
    expect(putBody.held).toBe(true);
    expect(putBody.wallet.verified).toBe(true);

    const res = await fetch(`${base(gui)}/api/run`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({
        actionId: "mints",
        values: { target: "0x0000000000000000000000000000000000000001", chain: "base" },
      }),
    });
    const body = await res.json();
    expect(calls, JSON.stringify(body)).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain(secret);

    // …argv is what the operator sees and what `ps` shows.
    expect(calls[0].argv.join(" ")).not.toContain(secret);
    expect(calls[0].env.WALLETS_PASSPHRASE).toBe(secret);

    // …and /api/jobs never carries the value either.
    const jobs = await fetch(`${base(gui)}/api/jobs?token=test-token-0123456789`);
    const jobsText = await jobs.text();
    expect(jobsText).not.toContain(secret);
    expect(JSON.parse(jobsText).jobs[0].walletUnlocked).toBe(true);
  });

  it("does not leak the passphrase to an action that cannot use it", async () => {
    const { gui, calls } = await launch();
    gui.setWalletPassphrase("another-secret-value");
    await fetch(`${base(gui)}/api/run`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({ actionId: "doctor", values: {} }),
    });
    expect(calls[0].env.WALLETS_PASSPHRASE).toBeUndefined();
  });

  it("refuses to hold a passphrase that does not open the wallet file", async () => {
    // The bug this replaces: any string lit the "unlocked" badge, and the failure
    // only surfaced later inside a child, which reads exactly like a broken UI.
    const { gui } = await launch({
      verifyPassphrase: (pass: string) => ({
        state: "encrypted",
        path: "wallets.json",
        verified: pass === "the right one",
        usable: pass === "the right one",
        walletCount: pass === "the right one" ? 2 : null,
        note: pass === "the right one" ? "unlocked wallets.json (2 wallets)" : "wrong passphrase, or the encrypted wallet file is damaged.",
      }),
    });
    const bad = await fetch(`${base(gui)}/api/wallet`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({ passphrase: "a typo" }),
    });
    expect(bad.status).toBe(400);
    const badBody = await bad.json();
    expect(badBody.held).toBe(false);
    expect(badBody.note).toMatch(/wrong passphrase/i);
    expect(gui.hasWalletPassphrase()).toBe(false);

    const good = await fetch(`${base(gui)}/api/wallet`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({ passphrase: "the right one" }),
    });
    expect(good.status).toBe(200);
    const goodBody = await good.json();
    expect(goodBody.held).toBe(true);
    expect(goodBody.wallet.verified).toBe(true);
    expect(goodBody.wallet.walletCount).toBe(2);
    expect(gui.hasWalletPassphrase()).toBe(true);
    // The note is a report about the file, never a copy of the secret.
    expect(JSON.stringify(goodBody)).not.toContain("the right one");
  });

  it("does not hold a passphrase when there is no wallet file to unlock", async () => {
    const { gui } = await launch({
      verifyPassphrase: () => ({
        state: "absent",
        path: "wallets.json",
        verified: false,
        usable: false,
        walletCount: null,
        note: "no wallet file at wallets.json — keys would have to come from the environment, so nothing was unlocked",
      }),
    });
    const res = await fetch(`${base(gui)}/api/wallet`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({ passphrase: "anything" }),
    });
    // 200: nothing was wrong with the request, there is simply nothing to unlock.
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.held).toBe(false);
    expect(body.note).toMatch(/no wallet file/);
    expect(gui.hasWalletPassphrase()).toBe(false);

    // …and /api/actions keeps showing the reason, so a reload cannot hide it.
    const actions = await fetch(`${base(gui)}/api/actions?token=test-token-0123456789`);
    const a = await actions.json();
    expect(a.walletPassphraseHeld).toBe(false);
    expect(a.wallet.note).toMatch(/no wallet file/);
  });

  it("forgets the passphrase on request, and rejects an empty one", async () => {
    const { gui } = await launch();
    const empty = await fetch(`${base(gui)}/api/wallet`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({ passphrase: "" }),
    });
    expect(empty.status).toBe(400);

    gui.setWalletPassphrase("temporary");
    expect(gui.hasWalletPassphrase()).toBe(true);
    const forget = await fetch(`${base(gui)}/api/wallet`, {
      method: "POST",
      headers: { "x-minter-token": "test-token-0123456789", "content-type": "application/json" },
      body: JSON.stringify({ passphrase: null }),
    });
    expect((await forget.json()).held).toBe(false);
    expect(gui.hasWalletPassphrase()).toBe(false);
  });
});
