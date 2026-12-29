// ── The deadline that keeps a dead RPC from looking like a slow one ─────────
//
// The report this closes: nothing was wrong with the code's own fetches, but every
// `JsonRpcProvider` in src/ was built from a bare URL string, and ethers' own
// per-request timeout defaults to 300,000 ms. An endpoint that accepts the socket
// and then goes quiet therefore held the run for five minutes — a mint window
// missed, and the operator left guessing whether the tool was working.
//
// The test that matters is the last one here: a real socket that accepts and never
// answers. Everything else is the arithmetic around it.

import * as net from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_RPC_TIMEOUT_MS,
  normaliseRpcUrl,
  providerTimeoutMs,
  rpcProvider,
} from "../src/rpc-provider";

describe("the deadline", () => {
  it("is nine seconds by default — inside a fire window, not five minutes", () => {
    expect(DEFAULT_RPC_TIMEOUT_MS).toBe(9_000);
    expect(providerTimeoutMs()).toBe(9_000);
    expect(providerTimeoutMs(undefined)).toBe(9_000);
  });

  it("honours a caller that knows it is asking for something slow", () => {
    expect(providerTimeoutMs(30_000)).toBe(30_000);
  });

  it("clamps nonsense rather than trusting it", () => {
    // 0 would mean "expired before it started", which is not a policy anyone meant.
    expect(providerTimeoutMs(0)).toBe(9_000);
    expect(providerTimeoutMs(-5)).toBe(9_000);
    expect(providerTimeoutMs(Number.NaN)).toBe(9_000);
    expect(providerTimeoutMs(12)).toBe(1_000);
  });
});

describe("the URL is one a fetch can reach", () => {
  it("turns a websocket endpoint into its HTTP form instead of silently failing", () => {
    expect(normaliseRpcUrl("wss://base.example/rpc")).toBe("https://base.example/rpc");
    expect(normaliseRpcUrl("ws://127.0.0.1:8545")).toBe("http://127.0.0.1:8545");
  });

  it("leaves every http endpoint exactly as given", () => {
    for (const url of ["https://a.example", "http://b.example:8545/v1", "https://c.example/?k=1"]) {
      expect(normaliseRpcUrl(url)).toBe(url);
    }
  });
});

describe("a provider against an endpoint that never answers", () => {
  const sockets: net.Socket[] = [];
  let server: net.Server | null = null;

  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  });

  it("gives up in about the deadline, not in five minutes", async () => {
    // Accepts the connection, reads nothing, writes nothing: the exact shape of a
    // half-dead load balancer, and the case ethers would have waited 300 s for.
    server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as net.AddressInfo).port;

    const provider = rpcProvider(`http://127.0.0.1:${port}`, 1, { timeoutMs: 1_000, staticNetwork: true });
    const started = Date.now();
    await expect(provider.getBlockNumber()).rejects.toBeTruthy();
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(900); // it did wait for its deadline
    expect(elapsed).toBeLessThan(5_000); // and did not wait for ethers' five minutes
  }, 20_000);
});
