import { describe, expect, it } from "vitest";
import {
  authGateRefusal,
  authScanExitCode,
  formatAuthGates,
  mergeRouteProbes,
  probeGatedRoutes,
  routeIsProbeable,
  scanAuthGates,
  scanSiteAuthGates,
} from "../src/auth-scan";

// ── Fixtures taken from the real ScrapCage bundle ───────────────────────────
// The app validates the X OAuth hand-off itself, and its API table names the
// identity routes. These strings are trimmed from new/shell-app-*.js and
// new/shell-game-*.js, not invented.

const X_OAUTH_VALIDATION =
  "if(r.origin!==`https://x.com`||r.port||r.pathname!==`/i/oauth2/authorize`||" +
  "i.get(`response_type`)!==`code`||!no(i.get(`client_id`)??``))throw Error(`bad link`)";

const IDENTITY_ROUTES =
  "const ti={challenge:`/api/identity/challenge`,verify:`/api/identity/verify`," +
  "session:`/api/identity/session`,signOut:`/api/identity/sign-out`," +
  "xAuthorize:`/api/identity/x/authorize`,xCallback:`/api/identity/x/callback`," +
  "pullPermit:`/api/packs/permit`}";

const API_ROUTES = [
  "/api/identity/challenge",
  "/api/identity/verify",
  "/api/identity/session",
  "/api/identity/sign-out",
  "/api/identity/x/authorize",
  "/api/identity/x/callback",
  "/api/packs/permit",
  "/api/packs",
];

describe("scanAuthGates — the ScrapCage case", () => {
  const result = scanAuthGates({
    html: "<html><body><div id=app></div></body></html>",
    scripts: [IDENTITY_ROUTES, X_OAUTH_VALIDATION],
    apiPaths: API_ROUTES,
  });

  it("finds the X gate and calls it blocking", () => {
    const x = result.gates.find((g) => g.providerId === "x")!;
    expect(x).toBeTruthy();
    expect(x.kind).toBe("third-party-oauth");
    expect(x.blocking).toBe(true);
    expect(x.onMintPath).toBe(true);
  });

  it("quotes the evidence, so a false positive is checkable by eye", () => {
    const x = result.gates.find((g) => g.providerId === "x")!;
    expect(x.evidence.join(" ")).toMatch(/x\.com\/i\/oauth2\/authorize|\/i\/oauth2\/authorize/);
    expect(x.evidence.join(" ")).toContain("/api/identity/x/authorize");
  });

  it("reaches a third-party verdict", () => {
    expect(result.verdict).toBe("third-party");
  });

  it("refuses to schedule, and names the provider and the remedy", () => {
    const refusal = authGateRefusal(result)!;
    expect(refusal).toContain("X (Twitter)");
    expect(refusal).toContain("Nothing was scheduled");
    expect(refusal).toContain("--allow-gated");
    expect(refusal).toMatch(/never handles third-party credentials/);
    // One readable sentence, not two clauses glued with "and".
    expect(refusal).toContain("gates this mint: a headless run has no session");
  });

  it("lets --allow-gated through", () => {
    expect(authGateRefusal(result, { allowGated: true })).toBeNull();
  });

  it("lets a run through when the operator supplied the permit themselves", () => {
    // --args-json can carry a permit this tool cannot obtain; refusing a run
    // that is already prepared would be its own kind of wrong.
    expect(authGateRefusal(result, { hasExplicitArgs: true })).toBeNull();
  });

  it("prints a one-block report that states the verdict and the scan size", () => {
    const text = formatAuthGates(result);
    expect(text).toContain("THIRD-PARTY SIGN-IN REQUIRED");
    expect(text).toContain("mint path");
    expect(text).toContain("script(s)");
  });
});

describe("scanAuthGates — false positives it must not produce", () => {
  it("ignores a social link in the page footer", () => {
    const html = `<footer><a href="https://x.com/scrapcage">Follow us on X</a>
      <a href="https://discord.gg/abc">Discord</a></footer>`;
    const got = scanAuthGates({ html });
    expect(got.verdict).toBe("none");
    expect(got.gates).toEqual([]);
  });

  it("ignores an embedded tweet", () => {
    const html = `<blockquote class="twitter-tweet"><a href="https://twitter.com/x/status/1"></a></blockquote>`;
    expect(scanAuthGates({ html }).verdict).toBe("none");
  });

  it("does not call a bare provider name a gate", () => {
    expect(scanAuthGates({ scripts: ["const label = 'connect your x account'"] }).gates).toEqual([]);
  });
});

describe("scanAuthGates — other shapes", () => {
  it("reports a human challenge as its own, higher, verdict", () => {
    // Challenge evidence and the mint-path token must sit in the SAME source:
    // proximity is what ties a gate to this drop rather than to the site.
    const got = scanAuthGates({
      html: `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>
             <script>fetch('/api/packs/permit')</script>`,
    });
    expect(got.verdict).toBe("human-challenge");
    expect(authGateRefusal(got) ?? "").toMatch(/will not attempt to solve or bypass/);
  });

  it("treats a wallet-only SDK as non-blocking and says a headless run can sign it", () => {
    const got = scanAuthGates({
      scripts: ["import {PrivyProvider} from '@privy-io/react-auth'; https://auth.privy.io/api/v1"],
    });
    expect(got.verdict).toBe("wallet-only");
    expect(authGateRefusal(got)).toBeNull();
    expect(got.notes.join(" ")).toContain("headless run is possible");
  });

  it("warns instead of refusing when the gate has no mint-path evidence", () => {
    const got = scanAuthGates({
      scripts: [`${"x".repeat(6000)} https://discord.com/oauth2/authorize?client_id=1`],
    });
    expect(got.verdict).toBe("third-party");
    expect(got.gates[0].onMintPath).toBe(false);
    expect(authGateRefusal(got)).toBeNull();
    expect(got.notes.join(" ")).toContain("warning, not a refusal");
  });

  it("says unknown — never none — when nothing was fetched", () => {
    const got = scanAuthGates({});
    expect(got.verdict).toBe("unknown");
    expect(authGateRefusal(got)).toBeNull();
    expect(got.notes[0]).toContain("unknown, not ungated");
  });

  it("cleans up a plain site with only SIWE", () => {
    const got = scanAuthGates({ scripts: [IDENTITY_ROUTES] });
    expect(got.verdict).toBe("wallet-only");
    expect(got.gates.map((g) => g.providerId)).toContain("siwe");
  });
});

describe("routeIsProbeable", () => {
  it("allows routes that read identity state", () => {
    expect(routeIsProbeable("/api/identity/session")).toBe(true);
    expect(routeIsProbeable("/api/packs/permit")).toBe(true);
    expect(routeIsProbeable("/api/identity/challenge")).toBe(true);
    expect(routeIsProbeable("https://site.test/api/identity/session")).toBe(true);
  });

  it("refuses anything verb-shaped, so probing has no side effects", () => {
    expect(routeIsProbeable("/api/identity/sign-out")).toBe(false);
    expect(routeIsProbeable("/api/claims")).toBe(false);
    expect(routeIsProbeable("/api/identity/revoke")).toBe(false);
    expect(routeIsProbeable("/api/referrals/redeem")).toBe(false);
  });

  it("refuses routes that are not identity-shaped", () => {
    expect(routeIsProbeable("/api/packs")).toBe(false);
    expect(routeIsProbeable("/assets/app.js")).toBe(false);
    // "time" contains "me", which a loose \b anchor wrongly treated as identity.
    expect(routeIsProbeable("/api/time")).toBe(false);
    expect(routeIsProbeable("/api/me")).toBe(true);
  });
});

describe("probeGatedRoutes", () => {
  const responder = (byPath: Record<string, { status: number; body: string }>) => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const fetchImpl = (async (url: string, init: any) => {
      calls.push({ url, method: init?.method, body: init?.body });
      const path = new URL(url).pathname;
      const answer = byPath[path] ?? { status: 404, body: '{"error":"Endpoint not found."}' };
      return new Response(answer.body, { status: answer.status });
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  };

  it("POSTs an empty body — the method that actually answers", async () => {
    const { fetchImpl, calls } = responder({
      "/api/identity/session": { status: 401, body: '{"error":"Sign in to view your participant profile."}' },
    });
    const got = await probeGatedRoutes("https://site.test", ["/api/identity/session"], { fetchImpl });
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toBe("{}");
    expect(got.probes[0]).toMatchObject({ status: 401, gated: true });
    expect(got.probes[0].hint).toContain("Sign in");
  });

  it("reads the permit route's own words", async () => {
    const { fetchImpl } = responder({
      "/api/packs/permit": { status: 401, body: '{"error":"Sign in to use your cards."}' },
    });
    const got = await probeGatedRoutes("https://site.test", ["/api/packs/permit"], { fetchImpl });
    expect(got.probes[0].hint).toBe("Sign in to use your cards.");
  });

  it("does not count a 404 as gated — a wrong method is not a gate", async () => {
    const { fetchImpl } = responder({});
    const got = await probeGatedRoutes("https://site.test", ["/api/identity/session"], { fetchImpl });
    expect(got.probes[0]).toMatchObject({ status: 404, gated: false });
  });

  it("never probes a verb route, a callback or another origin", async () => {
    const { fetchImpl, calls } = responder({});
    await probeGatedRoutes(
      "https://site.test",
      [
        "/api/identity/sign-out",
        "/api/identity/x/callback",
        "https://elsewhere.test/api/identity/session",
        "/api/identity/verify",
      ],
      { fetchImpl }
    );
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/identity/verify"]);
  });

  it("caps the number of probes", async () => {
    const { fetchImpl, calls } = responder({});
    await probeGatedRoutes(
      "https://site.test",
      ["/api/identity/session", "/api/identity/challenge", "/api/identity/verify", "/api/identity/status", "/api/permit"],
      { fetchImpl, max: 2 }
    );
    expect(calls).toHaveLength(2);
  });

  it("reports a transport failure as unknown, not as ungated", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const got = await probeGatedRoutes("https://site.test", ["/api/identity/session"], { fetchImpl });
    expect(got.probes[0]).toMatchObject({ status: null, gated: false });
    expect(got.notes.join(" ")).toContain("unknown, not as ungated");
  });
});

describe("mergeRouteProbes", () => {
  it("upgrades a static 'none' to a wallet-only gate when a route says sign in", () => {
    const base = scanAuthGates({ html: "<html></html>" });
    expect(base.verdict).toBe("none");
    const merged = mergeRouteProbes(base, [
      { route: "/api/identity/session", status: 401, gated: true, hint: "Sign in to view your profile." },
    ]);
    expect(merged.verdict).toBe("wallet-only");
    expect(merged.gates[0].evidence.join(" ")).toContain("401");
  });

  it("leaves an ungated probe result alone", () => {
    const base = scanAuthGates({ html: "<html></html>" });
    const merged = mergeRouteProbes(base, [
      { route: "/api/identity/session", status: 404, gated: false, hint: null },
    ]);
    expect(merged).toBe(base);
  });
});

describe("scanSiteAuthGates (offline, injected fetch)", () => {
  const siteFetch = (files: Record<string, string>) => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname === "/" ? "/index.html" : new URL(url).pathname;
      seen.push(path);
      const body = files[path];
      if (body === undefined) return new Response("nope", { status: 404 });
      return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    return { fetchImpl, seen };
  };

  it("fetches the page and its same-origin bundles, then finds the gate", async () => {
    const { fetchImpl, seen } = siteFetch({
      "/index.html": `<html><script src="/assets/app.js"></script></html>`,
      "/assets/app.js": `${IDENTITY_ROUTES} ${X_OAUTH_VALIDATION}`,
    });
    const got = await scanSiteAuthGates("https://site.test", { fetchImpl, probeRoutes: false });
    expect(got.verdict).toBe("third-party");
    expect(seen).toContain("/assets/app.js");
    expect(got.routeCandidates).toContain("/api/packs/permit");
  });

  it("reports a page it could not fetch as unknown, with the reason", async () => {
    const { fetchImpl } = siteFetch({});
    const got = await scanSiteAuthGates("https://site.test", { fetchImpl, probeRoutes: false });
    expect(got.verdict).toBe("unknown");
    expect(got.notes.join(" ")).toContain("HTTP 404");
  });

  it("says how many scripts the cap skipped instead of hiding them", async () => {
    const { fetchImpl } = siteFetch({
      "/index.html":
        `<script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script>`,
      "/a.js": "",
      "/b.js": "",
    });
    const got = await scanSiteAuthGates("https://site.test", { fetchImpl, probeRoutes: false, maxScripts: 2 });
    expect(got.notes.join(" ")).toContain("not fetched (cap 2)");
  });
});

describe("authScanExitCode", () => {
  const base = { scanned: { html: true, scripts: 1, chars: 100 }, notes: [] };

  it("exits 2 when a third-party gate blocks the mint path", () => {
    const result = {
      ...base,
      verdict: "third-party" as const,
      gates: [
        {
          id: "x",
          label: "X (Twitter) account link",
          kind: "third-party-oauth" as const,
          onMintPath: true,
          blocking: true,
          evidence: ["authorize endpoint with response_type=code"],
        },
      ],
    };
    expect(authScanExitCode(result)).toBe(2);
  });

  it("exits 0 when there is nothing blocking", () => {
    expect(authScanExitCode({ ...base, verdict: "none" as const, gates: [] })).toBe(0);
  });

  it("is a warning, not a refusal, when the gate is not on the mint path", () => {
    const result = {
      ...base,
      verdict: "third-party" as const,
      gates: [
        {
          id: "discord",
          label: "Discord sign-in",
          kind: "third-party-oauth" as const,
          onMintPath: false,
          blocking: true,
          evidence: ["oauth endpoint in a footer script"],
        },
      ],
    };
    expect(authScanExitCode(result)).toBe(0);
  });
});
