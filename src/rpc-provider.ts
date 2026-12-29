// ── An RPC endpoint with a deadline ─────────────────────────────────────────
//
// ethers v6 has no per-request timeout. `FetchRequest` carries one, and it
// defaults to **300,000 ms** (five minutes) — see its constructor. Every provider
// in this repo was built straight from a URL string, so every read inherited that
// five-minute default: an endpoint that accepts the connection and then goes quiet
// (a rate-limited proxy, a half-dead load balancer, a node mid-resync) left the
// run sitting there. From the outside it looks like minter is thinking, which is
// the failure mode this codebase works hardest to avoid — a mint window does not
// wait five minutes, and neither should a scan.
//
// So: one constructor, with a deadline. Nine seconds is deliberate — long enough
// for a slow archive node to answer `eth_getLogs` over a wide range, short enough
// that a dead endpoint gives up inside a fire window and lets the caller fall
// through to the next URL in the list (every consumer here already has a fallback
// chain; what it lacked was a reason to advance along it).
//
// The deadline is a *bound*, not a policy: a caller that knows it is asking for
// something slow can pass its own.

import { FetchRequest, JsonRpcProvider } from "ethers";

/** How long one RPC request may take before the endpoint is treated as dead. */
export const DEFAULT_RPC_TIMEOUT_MS = 9_000;

export interface RpcProviderOptions {
  /** Per-request deadline. Defaults to DEFAULT_RPC_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Passed to ethers untouched: staticNetwork, pollingInterval, batchMaxCount… */
  [key: string]: unknown;
}

/**
 * A provider for `url` that cannot hang for five minutes.
 *
 * Non-HTTP endpoints (`wss://`, `ws://`) are rewritten to their HTTP form: a
 * `JsonRpcProvider` built from a `FetchRequest` speaks HTTP only, and a browser-style
 * fetch cannot POST to a websocket URL. The same normalisation `hot-cli`'s scanner
 * needed, applied once for everyone.
 */
export function rpcProvider(
  url: string,
  chainId?: number | null,
  opts: RpcProviderOptions = {}
): JsonRpcProvider {
  const { timeoutMs, ...providerOptions } = opts;

  const request = new FetchRequest(normaliseRpcUrl(url));
  request.timeout = providerTimeoutMs(timeoutMs);

  return new JsonRpcProvider(
    request,
    chainId === null || chainId === undefined ? undefined : chainId,
    providerOptions as any
  );
}

/**
 * The URL a JsonRpcProvider built from a FetchRequest can actually reach.
 *
 * A `wss://` endpoint is valid for ethers' WebSocket provider and for our own
 * scanner, but a fetch cannot POST to it — it has to become the HTTP form of the
 * same host. Left alone, such an endpoint silently answers nothing.
 */
export function normaliseRpcUrl(url: string): string {
  return /^wss:\/\//i.test(url) ? `https://${url.slice(6)}` : /^ws:\/\//i.test(url) ? `http://${url.slice(5)}` : url;
}

/**
 * The deadline, clamped into a range where the value means something. Under a
 * second would expire before a TLS handshake; the default is what a hung endpoint
 * costs when nobody decided.
 */
export function providerTimeoutMs(requested?: number): number {
  const n = Math.floor(requested ?? DEFAULT_RPC_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.max(1_000, n) : DEFAULT_RPC_TIMEOUT_MS;
}
