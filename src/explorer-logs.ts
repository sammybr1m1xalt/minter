// ── Explorer log pagination with throttling ──────────────────────────────────
//
// Every explorer log API the tool talks to (Etherscan V2, Blockscout) answers
// `getLogs` one page at a time and caps a page at 1000 rows. The previous code
// asked for a single page and treated `length >= 1000` as "truncated" — which is
// right, but leaves the caller with a partial result and no way to get the rest.
// Worse, both APIs signal throttling as a NORMAL 200 response:
//
//   Etherscan : {"status":"0","message":"NOTOK","result":"Max rate limit reached"}
//   Blockscout: {"status":"0","message":"NOTOK","result":null}      (HTTP 429 too)
//
// `result: null` decodes as "no logs" in a naive reader, so a throttled minute
// looked like an empty chain. This module pages, backs off on throttling
// (honouring Retry-After), and — when it still cannot read a page — returns
// `truncated: true` with the reason instead of pretending the scan finished.

import { swallow } from "./swallow";
export interface ExplorerLogsOptions {
  /** Full endpoint, e.g. https://api.etherscan.io/v2/api */
  url: string;
  /** module/action/fromBlock/toBlock/topic0/… — page & offset are added here. */
  params: Record<string, string>;
  pageSize?: number;
  maxPages?: number;
  /** Give up on the whole read after this long. */
  deadlineMs?: number;
  /** Attempts per page (the first try counts). */
  attempts?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Base backoff; doubles per attempt and is capped by `maxBackoffMs`. */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface ExplorerLogsResult {
  logs: any[];
  /** True when at least one page was refused or the page cap was reached. */
  truncated: boolean;
  /** Why it is truncated. Empty string when complete. */
  reason: string;
  pages: number;
  /** Whole-page retries performed (429 / 5xx / transport). */
  retries: number;
}

type PageOutcome =
  | { kind: "logs"; logs: any[] }
  | { kind: "empty" }
  | { kind: "throttled"; reason: string }
  | { kind: "error"; reason: string };

const THROTTLE_RE =
  /rate ?limit|too many requests|throttl|request limit|limit exceeded|try again later|busy/i;

/** Classify one explorer response body. Exported for tests. */
export function classifyExplorerPage(body: any): PageOutcome {
  if (Array.isArray(body)) {
    // Blockscout and some Etherscan-compatible nodes return a bare array.
    return body.length ? { kind: "logs", logs: body } : { kind: "empty" };
  }
  if (!body || typeof body !== "object") return { kind: "error", reason: "unparseable response" };
  const status = String(body.status ?? "");
  const message = String(body.message ?? "");
  const result = body.result;

  if (status === "1" && Array.isArray(result)) {
    return result.length ? { kind: "logs", logs: result } : { kind: "empty" };
  }
  // Blockscout serves a bare array in `result`, and `result: null` on throttle.
  if (Array.isArray(result)) {
    return result.length ? { kind: "logs", logs: result } : { kind: "empty" };
  }
  const combined = `${message} ${typeof result === "string" ? result : ""}`;
  if (THROTTLE_RE.test(combined)) return { kind: "throttled", reason: combined.trim() || "throttled" };
  if (result === null || result === undefined) {
    return { kind: "throttled", reason: combined.trim() || "explorer returned a null result (throttled)" };
  }
  if (/no (records|logs) found|no results/i.test(combined) || /no (records|logs) found/i.test(String(result))) {
    return { kind: "empty" };
  }
  return { kind: "error", reason: combined.trim() || `explorer status ${status || "?"}` };
}

/** Retry-After as milliseconds, when the server states it. */
export function retryAfterMs(headers: any): number | null {
  const raw = typeof headers?.get === "function" ? headers.get("retry-after") : headers?.["retry-after"];
  if (raw == null) return null;
  const text = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const when = Date.parse(text);
  return Number.isFinite(when) ? Math.max(0, when - Date.now()) : null;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Read every page of an explorer `getLogs` query.
 *
 * Never throws on throttling: a read that cannot be completed is returned with
 * `truncated: true` and the reason, because "some logs" plus an explicit
 * truncation flag is usable, while an exception is not.
 */
export async function fetchExplorerLogs(opts: ExplorerLogsOptions): Promise<ExplorerLogsResult> {
  const pageSize = Math.min(opts.pageSize ?? 1000, 1000);
  const maxPages = opts.maxPages ?? 20;
  const attempts = Math.max(1, opts.attempts ?? 4);
  const base = opts.baseBackoffMs ?? 500;
  const maxBackoff = opts.maxBackoffMs ?? 8000;
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const deadline = opts.deadlineMs ? Date.now() + opts.deadlineMs : null;

  const logs: any[] = [];
  let retries = 0;
  let pages = 0;
  let truncReason = "";

  for (let page = 1; page <= maxPages; page++) {
    let outcome: PageOutcome | null = null;
    let lastTransport = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (deadline != null && Date.now() > deadline) {
        truncReason = `deadline reached after ${pages} page(s)`;
        return { logs, truncated: true, reason: truncReason, pages, retries };
      }
      const q = new URLSearchParams({ ...opts.params, page: String(page), offset: String(pageSize) });
      let wait = 0;
      try {
        const res = await doFetch(`${opts.url}?${q.toString()}`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(12_000),
        });
        if (res.status === 429 || res.status >= 500) {
          lastTransport = `HTTP ${res.status}`;
          wait = retryAfterMs(res.headers) ?? base * 2 ** (attempt - 1);
        } else if (!res.ok) {
          outcome = { kind: "error", reason: `HTTP ${res.status}` };
          break;
        } else {
          let body: any;
          try {
            body = await res.json();
          } catch (e) {
            swallow(e, "explorer-logs.ts:fetchExplorerLogs");
            lastTransport = "not JSON";
            wait = base * 2 ** (attempt - 1);
            continue;
          }
          const cls = classifyExplorerPage(body);
          if (cls.kind === "throttled") {
            lastTransport = cls.reason;
            wait = retryAfterMs(res.headers) ?? base * 2 ** (attempt - 1);
            outcome = null;
          } else {
            outcome = cls;
            break;
          }
        }
      } catch (e: any) {
        lastTransport = e?.name === "TimeoutError" ? "timeout" : e?.message ?? String(e);
        wait = base * 2 ** (attempt - 1);
      }
      if (attempt < attempts) {
        retries++;
        await sleep(Math.min(wait || base * 2 ** (attempt - 1), maxBackoff));
      }
    }

    if (!outcome) {
      truncReason = lastTransport
        ? `page ${page} refused after ${attempts} attempts (${lastTransport})`
        : `page ${page} unanswered after ${attempts} attempts`;
      return { logs, truncated: true, reason: truncReason, pages, retries };
    }
    if (outcome.kind === "error") {
      return {
        logs,
        truncated: true,
        reason: `page ${page}: ${outcome.reason}`,
        pages,
        retries,
      };
    }
    pages++;
    if (outcome.kind === "empty") {
      return { logs, truncated: false, reason: "", pages, retries };
    }
    logs.push(...outcome.logs);
    // A short page is the last page. A full page means "ask again" — unless the
    // page cap stops us, which is truncation and is reported as such.
    if (outcome.logs.length < pageSize) {
      return { logs, truncated: false, reason: "", pages, retries };
    }
  }
  return {
    logs,
    truncated: true,
    reason: `page cap reached (${maxPages} pages of ${pageSize})`,
    pages,
    retries,
  };
}
