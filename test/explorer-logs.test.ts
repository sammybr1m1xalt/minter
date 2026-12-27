import { describe, expect, it } from "vitest";
import {
  classifyExplorerPage,
  fetchExplorerLogs,
  retryAfterMs,
} from "../src/explorer-logs";

const row = (i: number) => ({ blockNumber: String(i), topics: [] });

describe("classifyExplorerPage", () => {
  it("treats a status-1 array as logs and an empty array as a complete scan", () => {
    expect(classifyExplorerPage({ status: "1", result: [row(1)] }).kind).toBe("logs");
    expect(classifyExplorerPage({ status: "1", result: [] }).kind).toBe("empty");
    expect(classifyExplorerPage([]).kind).toBe("empty");
    expect(classifyExplorerPage([row(1)]).kind).toBe("logs");
  });

  it("reads etherscan's rate-limit body as throttling, not as an empty chain", () => {
    const got = classifyExplorerPage({
      status: "0",
      message: "NOTOK",
      result: "Max rate limit reached, please use API Key for higher rate limit",
    });
    expect(got.kind).toBe("throttled");
  });

  it("reads blockscout's null result as throttling too", () => {
    expect(classifyExplorerPage({ status: "0", message: "NOTOK", result: null }).kind).toBe("throttled");
  });

  it("keeps 'no records found' as a genuine empty result", () => {
    expect(
      classifyExplorerPage({ status: "0", message: "No records found", result: [] }).kind
    ).toBe("empty");
  });

  it("reports an unknown refusal as an error with its reason", () => {
    const got = classifyExplorerPage({ status: "0", message: "NOTOK", result: "Query timeout" });
    expect(got.kind).toBe("error");
    expect(got.kind === "error" && got.reason).toContain("Query timeout");
  });
});

describe("retryAfterMs", () => {
  it("accepts seconds and HTTP dates", () => {
    expect(retryAfterMs({ get: () => "2" })).toBe(2000);
    expect(retryAfterMs({ get: () => null })).toBeNull();
    const when = new Date(Date.now() + 3000).toUTCString();
    const got = retryAfterMs({ get: () => when });
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThanOrEqual(3000);
  });
});

const opts = (over: Partial<Parameters<typeof fetchExplorerLogs>[0]> = {}) => ({
  url: "https://explorer.test/api",
  params: { module: "logs", action: "getLogs", fromBlock: "0", toBlock: "latest" },
  pageSize: 2,
  sleep: async () => {},
  ...over,
});

describe("fetchExplorerLogs", () => {
  it("pages until a short page and reports complete", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      const page = new URL(url).searchParams.get("page");
      seen.push(page!);
      const body =
        page === "1"
          ? { status: "1", result: [row(1), row(2)] }
          : { status: "1", result: [row(3)] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;

    const got = await fetchExplorerLogs(opts({ fetchImpl }));
    expect(got.logs).toHaveLength(3);
    expect(got.pages).toBe(2);
    expect(got.truncated).toBe(false);
    expect(seen).toEqual(["1", "2"]);
  });

  it("retries a 429 and finishes without losing the page", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      if (calls === 1) {
        return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
      }
      return new Response(JSON.stringify({ status: "1", result: [row(1)] }), { status: 200 });
    }) as unknown as typeof fetch;

    const got = await fetchExplorerLogs(opts({ fetchImpl }));
    expect(got.truncated).toBe(false);
    expect(got.retries).toBe(1);
    expect(got.logs).toHaveLength(1);
  });

  it("retries a throttled 200 body instead of reading it as no logs", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      const body =
        calls === 1
          ? { status: "0", message: "NOTOK", result: null }
          : { status: "1", result: [row(1)] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;

    const got = await fetchExplorerLogs(opts({ fetchImpl }));
    expect(got.logs).toHaveLength(1);
    expect(got.truncated).toBe(false);
    expect(got.retries).toBe(1);
  });

  it("reports truncated WITH the reason when throttling never clears", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ status: "0", message: "NOTOK", result: null }), {
        status: 200,
      })) as unknown as typeof fetch;

    const got = await fetchExplorerLogs(opts({ fetchImpl, attempts: 3 }));
    expect(got.truncated).toBe(true);
    expect(got.reason).toMatch(/page 1 refused after 3 attempts/);
    expect(got.retries).toBe(2);
  });

  it("keeps the pages it did read and flags the one it lost", async () => {
    const fetchImpl = (async (url: string) => {
      const page = new URL(url).searchParams.get("page");
      if (page === "1") return new Response(JSON.stringify({ status: "1", result: [row(1), row(2)] }), { status: 200 });
      return new Response("nope", { status: 503 });
    }) as unknown as typeof fetch;

    const got = await fetchExplorerLogs(opts({ fetchImpl, attempts: 2 }));
    expect(got.logs).toHaveLength(2);
    expect(got.truncated).toBe(true);
    expect(got.reason).toContain("HTTP 503");
  });

  it("flags the page cap as truncation rather than claiming the scan ended", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ status: "1", result: [row(1), row(2)] }), {
        status: 200,
      })) as unknown as typeof fetch;

    const got = await fetchExplorerLogs(opts({ fetchImpl, maxPages: 3 }));
    expect(got.logs).toHaveLength(6);
    expect(got.truncated).toBe(true);
    expect(got.reason).toContain("page cap reached");
  });

  it("honours the deadline", async () => {
    const fetchImpl = (async () => new Response("{}", { status: 429 })) as unknown as typeof fetch;
    const got = await fetchExplorerLogs(opts({ fetchImpl, deadlineMs: 1, attempts: 5 }));
    expect(got.truncated).toBe(true);
    expect(got.reason).toMatch(/deadline|refused/);
  });
});
