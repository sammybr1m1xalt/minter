// ── Third-party auth gates, discovered before a run is scheduled ─────────────
//
// A custom mint site can require an identity the chain knows nothing about.
// ScrapCage is the reference case: a pull needs a SIWE sign-in AND a linked X
// (Twitter) account before `/api/packs/permit` will issue the single-use permit
// the contract demands. Probing that site for a wallet session returned "no
// session" — which the report then rendered as something close to "the mint is
// closed" — on a drop that was wide open to anyone with a linked account. The
// operator found out by minting manually.
//
// So this module answers a different question than site-auth.ts does. Not "can
// we sign in as the wallet" but "does completing this mint require a human
// session somewhere else entirely". A headless run cannot finish such a gate, and
// scheduling one is worse than refusing it: it burns the window and reports a
// failure that has nothing to do with the chain.
//
// Three rules, each one a mistake already made in this repo:
//
//   1. EVIDENCE, NOT NAMES. A footer link to x.com is not an X gate. A gate is
//      an authorize endpoint with its parameters, a provider SDK actually
//      loaded, an identity route that names the provider, or a 401 whose body
//      says "sign in". Anything weaker is not reported at all.
//   2. UNKNOWN IS NOT NONE. A site whose bundle could not be fetched has not
//      been shown to be ungated. The verdict says "unknown" and the run treats
//      it as a warning, never as permission.
//   3. THE PROBE IS BOUNDED AND HARMLESS. Route probing POSTs an empty body —
//      the method these APIs actually use, which is how `POST /api/packs/permit`
//      could answer `401 Sign in to use your cards.` while a GET answered
//      `404 Endpoint not found.` — and only against route names that read
//      state (session/identity/challenge/permit/me/profile/status). Nothing
//      verb-shaped, never with a cookie, never with a payload.

import { swallow } from "./swallow";

export type AuthGateKind = "wallet" | "third-party-oauth" | "human-challenge";

export type AuthVerdict = "none" | "wallet-only" | "third-party" | "human-challenge" | "unknown";

export interface AuthGate {
  providerId: string;
  label: string;
  kind: AuthGateKind;
  /** A headless run cannot complete this gate. */
  blocking: boolean;
  /** Evidence sits next to a mint-path token in the same source. */
  onMintPath: boolean;
  /** Matched snippets, whitespace-collapsed, so a false positive is checkable. */
  evidence: string[];
}

export interface AuthScanResult {
  verdict: AuthVerdict;
  gates: AuthGate[];
  scanned: { html: boolean; scripts: number; chars: number };
  notes: string[];
}

interface EvidencePattern {
  re: RegExp;
  note: string;
}

interface Provider {
  id: string;
  label: string;
  kind: AuthGateKind;
  blocking: boolean;
  patterns: EvidencePattern[];
  /** Identity routes that name this provider, e.g. /api/identity/x/authorize. */
  routePattern?: RegExp;
}

/**
 * Providers whose auth flows are recognisable from their endpoints.
 *
 * Every pattern names an AUTHORIZE surface or a loaded SDK host. Deliberately
 * absent: bare mentions of `x.com`, `twitter`, `discord` — a social link, an
 * embed or a marketing line would match those, and a report full of false gates
 * is worth less than no report.
 */
export const AUTH_PROVIDERS: Provider[] = [
  {
    id: "x",
    label: "X (Twitter) account link",
    kind: "third-party-oauth",
    blocking: true,
    patterns: [
      { re: /https?:\/\/(?:www\.)?x\.com\/i\/oauth2\/authorize[^\s"'`]*/gi, note: "X OAuth2 authorize endpoint" },
      { re: /https?:\/\/(?:api\.)?twitter\.com\/i\/oauth\/authorize[^\s"'`]*/gi, note: "Twitter OAuth1 authorize endpoint" },
      { re: /https?:\/\/(?:api\.)?twitter\.com\/oauth\/authorize[^\s"'`]*/gi, note: "Twitter OAuth authorize endpoint" },
      { re: /["'`]\/i\/oauth2\/authorize["'`]/g, note: "OAuth2 authorize path checked by the app" },
    ],
    routePattern: /\/x\/(?:authorize|callback)|twitter\/(?:authorize|callback)/i,
  },
  {
    id: "discord",
    label: "Discord account link",
    kind: "third-party-oauth",
    blocking: true,
    patterns: [
      { re: /https?:\/\/discord\.com\/(?:api\/)?oauth2\/authorize[^\s"'`]*/gi, note: "Discord OAuth2 authorize endpoint" },
    ],
    routePattern: /\/discord\/(?:authorize|callback)/i,
  },
  {
    id: "google",
    label: "Google account link",
    kind: "third-party-oauth",
    blocking: true,
    patterns: [
      { re: /https?:\/\/accounts\.google\.com\/o\/oauth2[^\s"'`]*/gi, note: "Google OAuth2 endpoint" },
    ],
  },
  {
    id: "github",
    label: "GitHub account link",
    kind: "third-party-oauth",
    blocking: true,
    patterns: [
      { re: /https?:\/\/github\.com\/login\/oauth\/authorize[^\s"'`]*/gi, note: "GitHub OAuth authorize endpoint" },
    ],
  },
  {
    id: "apple",
    label: "Apple account link",
    kind: "third-party-oauth",
    blocking: true,
    patterns: [
      { re: /https?:\/\/appleid\.apple\.com\/auth\/authorize[^\s"'`]*/gi, note: "Apple sign-in endpoint" },
    ],
  },
  {
    id: "farcaster",
    label: "Farcaster (Sign In With Farcaster)",
    kind: "third-party-oauth",
    blocking: true,
    patterns: [
      { re: /https?:\/\/(?:warpcast\.com\/~\/siwf|app\.farcaster\.xyz[^\s"'`]*)/gi, note: "Farcaster SIWF endpoint" },
      { re: /["'`]siwf["'`]/g, note: "SIWF marker" },
    ],
  },
  {
    id: "telegram",
    label: "Telegram login",
    kind: "third-party-oauth",
    blocking: true,
    patterns: [
      { re: /https?:\/\/oauth\.telegram\.org[^\s"'`]*/gi, note: "Telegram OAuth endpoint" },
    ],
  },
  {
    id: "turnstile",
    label: "Cloudflare Turnstile challenge",
    kind: "human-challenge",
    blocking: true,
    patterns: [
      { re: /challenges\.cloudflare\.com\/turnstile[^\s"'`]*/gi, note: "Turnstile widget host" },
      { re: /cf-turnstile/g, note: "Turnstile DOM marker" },
    ],
  },
  {
    id: "hcaptcha",
    label: "hCaptcha challenge",
    kind: "human-challenge",
    blocking: true,
    patterns: [
      { re: /https?:\/\/(?:hcaptcha\.com|js\.hcaptcha\.com)[^\s"'`]*/gi, note: "hCaptcha host" },
      { re: /h-captcha/g, note: "hCaptcha DOM marker" },
    ],
  },
  {
    id: "recaptcha",
    label: "reCAPTCHA challenge",
    kind: "human-challenge",
    blocking: true,
    patterns: [
      { re: /https?:\/\/(?:www\.)?(?:google\.com\/recaptcha|gstatic\.com\/recaptcha)[^\s"'`]*/gi, note: "reCAPTCHA host" },
      { re: /g-recaptcha/g, note: "reCAPTCHA DOM marker" },
    ],
  },
  {
    id: "privy",
    label: "Privy embedded wallet auth",
    kind: "wallet",
    blocking: false,
    patterns: [
      { re: /https?:\/\/auth\.privy\.io[^\s"'`]*/gi, note: "Privy auth host" },
      { re: /@privy-io\//g, note: "Privy SDK import" },
    ],
  },
  {
    id: "dynamic",
    label: "Dynamic embedded wallet auth",
    kind: "wallet",
    blocking: false,
    patterns: [{ re: /https?:\/\/[a-z0-9.-]*dynamic\.xyz[^\s"'`]*/gi, note: "Dynamic host" }],
  },
  {
    id: "web3auth",
    label: "Web3Auth embedded wallet auth",
    kind: "wallet",
    blocking: false,
    patterns: [{ re: /https?:\/\/[a-z0-9.-]*web3auth\.io[^\s"'`]*/gi, note: "Web3Auth host" }],
  },
  {
    id: "siwe",
    label: "Sign-In With Ethereum wallet gate",
    kind: "wallet",
    blocking: false,
    patterns: [
      { re: /["'`][^"'`]{0,40}\/api\/identity\/(?:challenge|verify|session)["'`]/gi, note: "SIWE identity route table" },
      { re: /\bSign in with Ethereum\b/gi, note: "SIWE copy" },
      { re: /["'`]siwe["'`]/gi, note: "SIWE marker" },
    ],
  },
];

/** Tokens that mean "this code is on the mint path". */
export const MINT_PATH_HINTS = [
  "/api/packs/permit",
  "permit",
  "mintPrice",
  "/mint",
  "buy(",
  "purchase",
  "checkout",
  "pull",
];

/** How close (in characters) evidence must sit to a mint-path token. */
const MINT_PROXIMITY = 3000;

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim().slice(0, 220);
}

function snippet(source: string, index: number, length: number): string {
  const start = Math.max(0, index - 70);
  const end = Math.min(source.length, index + length + 130);
  const raw = collapse(source.slice(start, end));
  // Starting mid-identifier produced evidence like "rigin!==`https://x.com`".
  // Cut forward to the first token boundary so the quote reads as code.
  const cut = raw.search(/[`"'(\s]/);
  return cut > 0 && cut < 40 ? raw.slice(cut) : raw;
}

/**
 * One line per KIND of evidence, with a count for repeats.
 *
 * A route table matches several patterns at several offsets; printing each one
 * made a single identity layer look like five separate findings.
 */
function compactEvidence(evidence: string[]): string[] {
  const order: string[] = [];
  const byNote = new Map<string, { first: string; count: number }>();
  for (const line of evidence) {
    const colon = line.indexOf(": ");
    const note = colon === -1 ? line : line.slice(0, colon);
    const existing = byNote.get(note);
    if (existing) {
      existing.count++;
      continue;
    }
    byNote.set(note, { first: line, count: 1 });
    order.push(note);
  }
  return order.slice(0, 5).map((note) => {
    const { first, count } = byNote.get(note)!;
    return count > 1 ? `${first} (+${count - 1} more match${count - 1 === 1 ? "" : "es"})` : first;
  });
}

function nearMintPath(source: string, index: number): boolean {
  const lo = Math.max(0, index - MINT_PROXIMITY);
  const hi = Math.min(source.length, index + MINT_PROXIMITY);
  const window = source.slice(lo, hi).toLowerCase();
  return MINT_PATH_HINTS.some((hint) => window.includes(hint.toLowerCase()));
}

/**
 * Scan page markup and bundle text for third-party auth gates.
 *
 * Pass whatever was fetched. Nothing is fetched here, so the result is a pure
 * function of its input and cannot differ between runs.
 */
export function scanAuthGates(input: {
  html?: string | null;
  scripts?: string[] | null;
  apiPaths?: string[] | null;
}): AuthScanResult {
  const html = input.html ?? "";
  const scripts = (input.scripts ?? []).filter((s) => typeof s === "string" && s.length > 0);
  const apiPaths = input.apiPaths ?? [];
  const sources: Array<{ kind: "html" | "script"; text: string }> = [];
  if (html) sources.push({ kind: "html", text: html });
  for (const text of scripts) sources.push({ kind: "script", text });

  const chars = sources.reduce((n, s) => n + s.text.length, 0);
  const notes: string[] = [];
  if (!sources.length) {
    return {
      verdict: "unknown",
      gates: [],
      scanned: { html: false, scripts: 0, chars: 0 },
      notes: ["nothing was fetched — an unread site is unknown, not ungated"],
    };
  }

  const gates: AuthGate[] = [];
  for (const provider of AUTH_PROVIDERS) {
    const evidence: string[] = [];
    let onMintPath = false;

    for (const source of sources) {
      for (const pattern of provider.patterns) {
        // A global regex carries lastIndex between calls; reset it per source.
        pattern.re.lastIndex = 0;
        const matches = [...source.text.matchAll(pattern.re)].slice(0, 3);
        const seenHere = new Set<string>();
        for (const m of matches) {
          const index = m.index ?? 0;
          const snip = snippet(source.text, index, m[0].length);
          // The same route table matches several patterns; quoting it three
          // times makes the report look like three separate findings.
          if (seenHere.has(snip)) continue;
          seenHere.add(snip);
          evidence.push(`${pattern.note}: ${snip}`);
          if (nearMintPath(source.text, index)) onMintPath = true;
        }
      }
    }

    if (provider.routePattern) {
      const route = apiPaths.find((p) => provider.routePattern!.test(p));
      if (route) {
        evidence.push(`identity route naming the provider: ${route}`);
        // An identity route in the app's API table is on the mint path by
        // construction: the permit endpoint sits in the same table.
        onMintPath = onMintPath || apiPaths.some((p) => /permit|mint|pull|buy/i.test(p));
      }
    }

    if (!evidence.length) continue;
    gates.push({
      providerId: provider.id,
      label: provider.label,
      kind: provider.kind,
      blocking: provider.blocking,
      onMintPath,
      evidence: compactEvidence(evidence),
    });
  }

  const blockingChallenge = gates.filter((g) => g.blocking && g.kind === "human-challenge");
  const blockingOauth = gates.filter((g) => g.blocking && g.kind === "third-party-oauth");
  const wallets = gates.filter((g) => g.kind === "wallet");

  let verdict: AuthVerdict;
  if (blockingChallenge.length) verdict = "human-challenge";
  else if (blockingOauth.length) verdict = "third-party";
  else if (wallets.length) verdict = "wallet-only";
  else verdict = "none";

  if (verdict === "third-party" && !blockingOauth.some((g) => g.onMintPath)) {
    notes.push(
      "a third-party sign-in is present but no mint-path evidence ties it to this drop — " +
        "treated as a warning, not a refusal"
    );
  }
  if (verdict === "human-challenge" && !blockingChallenge.some((g) => g.onMintPath)) {
    notes.push("a human challenge is present but not on the mint path — warning only");
  }
  if (verdict === "wallet-only") {
    notes.push("wallet-only auth: the wallet can sign this, so a headless run is possible in principle");
  }

  return {
    verdict,
    gates: gates.sort((a, b) => Number(b.blocking) - Number(a.blocking) || Number(b.onMintPath) - Number(a.onMintPath)),
    scanned: { html: !!html, scripts: scripts.length, chars },
    notes,
  };
}

/** One-block report: verdict, then the evidence that produced it. */
export function formatAuthGates(result: AuthScanResult): string {
  const head: Record<AuthVerdict, string> = {
    none: "no third-party auth evidence found",
    "wallet-only": "wallet-only auth — a headless run can sign this",
    "third-party": "THIRD-PARTY SIGN-IN REQUIRED — a headless run cannot complete this",
    "human-challenge": "HUMAN CHALLENGE REQUIRED — a headless run cannot complete this",
    unknown: "auth requirements UNKNOWN — the site could not be read",
  };
  const lines = [`Auth scan: ${head[result.verdict]}`];
  for (const gate of result.gates) {
    const where = gate.onMintPath ? "mint path" : "site-wide";
    lines.push(`  · ${gate.label} [${gate.kind}, ${where}]${gate.blocking ? " — blocking" : ""}`);
    for (const e of gate.evidence) lines.push(`      ${e}`);
  }
  for (const note of result.notes) lines.push(`  note: ${note}`);
  lines.push(`  scanned: ${result.scanned.html ? "page" : "no page"} + ${result.scanned.scripts} script(s), ${result.scanned.chars} chars`);
  return lines.join("\n");
}

/**
 * The message that refuses a schedule, or null when the scan does not block.
 *
 * A gate blocks only when it is (a) blocking by kind, (b) tied to the mint path,
 * and (c) not overridden by `--allow-gated`. Ambiguous evidence warns instead:
 * refusing a run on a sign-in the site does not actually require would be its
 * own kind of wrong.
 */
export function authGateRefusal(
  result: AuthScanResult,
  opts: { allowGated?: boolean; hasExplicitArgs?: boolean } = {}
): string | null {
  if (opts.allowGated) return null;
  // The operator already did the out-of-band step: `--args-json` can carry a
  // permit this tool cannot obtain. Refusing then would block the one run that
  // is actually ready to fire.
  if (opts.hasExplicitArgs) return null;
  if (result.verdict !== "third-party" && result.verdict !== "human-challenge") return null;
  const blocking = result.gates.filter((g) => g.blocking && g.onMintPath);
  if (!blocking.length) return null;
  const names = [...new Set(blocking.map((g) => g.label))].join(", ");
  const remedy =
    result.verdict === "human-challenge"
      ? "this tool will not attempt to solve or bypass a human challenge"
      : "a headless run has no session with that provider, and this tool never handles third-party credentials";
  return (
    `${names} gates this mint: ${remedy}. Nothing was scheduled.\n` +
    `  Complete the gate in a browser (connect the account, then obtain the permit from the site), ` +
    `or re-run with --allow-gated if the site also permits a plain wallet mint.`
  );
}

// ── Route probing ───────────────────────────────────────────────────────────

export interface RouteProbe {
  route: string;
  /** HTTP status, or null when the request itself failed. */
  status: number | null;
  /** True when the route answered with a sign-in requirement. */
  gated: boolean;
  /** The server's own words, when it said why. */
  hint: string | null;
}

/**
 * Is this a route worth asking about — and safe to ask about?
 *
 * Allow only names that READ state. A route whose name contains a verb
 * (sign-out, delete, revoke, claim, mint, buy, redeem, create, update) is never
 * probed: an empty POST to `sign-out` is a side effect, and probing must not
 * have side effects.
 */
export function routeIsProbeable(route: string): boolean {
  let path: string;
  try {
    path = /^https?:/i.test(route) ? new URL(route).pathname : route;
  } catch (e) {
    return swallow(e, "auth-scan.ts:routeIsProbeable") ?? false;
  }
  if (!path.startsWith("/")) return false;
  if (!/(?:identity|session|auth|permit|profile|account|status|challenge|eligible|verify|\/me(?:\/|$))/i.test(path)) {
    return false;
  }
  if (/(?:sign-?out|log-?out|delete|revoke|claim|redeem|mint|buy|pull|order|create|update|remove|cancel|withdraw)/i.test(path)) {
    return false;
  }
  return true;
}

const SIGN_IN_COPY = /sign in|sign-in|log in|login|connect your|link your|verify your|authenticat|unauthori[sz]ed/i;

/**
 * Ask the identity-shaped routes what they require.
 *
 * POST with an empty JSON body, no cookie, no payload: this is the method the
 * API actually uses, and the difference matters — `GET /api/identity/session`
 * returns `404 Endpoint not found.` on a site where `POST` returns
 * `401 Sign in to view your participant profile.`
 */
export async function probeGatedRoutes(
  origin: string,
  routes: string[],
  opts: {
    timeoutMs?: number;
    max?: number;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<{ probes: RouteProbe[]; notes: string[] }> {
  let base: URL;
  try {
    base = new URL(origin);
  } catch (e) {
    swallow(e, "auth-scan.ts:probeGatedRoutes:url");
    return { probes: [], notes: [`not a site URL: ${origin}`] };
  }
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 4000;
  const max = opts.max ?? 4;
  const notes: string[] = [];

  const priority = (path: string): number => {
    if (/permit/i.test(path)) return 0;
    if (/identity\/(?:session|challenge|verify)/i.test(path)) return 1;
    if (/identity/i.test(path)) return 2;
    return 3;
  };
  const ordered = [...routes].sort((a, b) => priority(a) - priority(b));

  const seen = new Set<string>();
  const chosen: string[] = [];
  for (const route of ordered) {
    if (!routeIsProbeable(route)) continue;
    let path: string;
    try {
      path = /^https?:/i.test(route) ? new URL(route).pathname : route;
    } catch {
      continue;
    }
    // Same-origin only: probing a third-party host with someone else's session
    // shape is not this tool's business.
    if (/^https?:/i.test(route) && new URL(route).origin !== base.origin) continue;
    if (path.includes("/api/identity/x/") || path.includes("/callback")) continue;
    if (seen.has(path)) continue;
    seen.add(path);
    chosen.push(path);
    if (chosen.length >= max) break;
  }
  if (!chosen.length) return { probes: [], notes: ["no probeable identity route was discovered"] };

  const probes: RouteProbe[] = [];
  for (const route of chosen) {
    try {
      const res = await doFetch(new URL(route, base).toString(), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(timeoutMs),
      });
      let hint: string | null = null;
      try {
        const text = await res.text();
        const match = text.match(/"error"\s*:\s*"([^"]{3,160})"/);
        hint = match ? match[1] : null;
      } catch (e) {
        swallow(e, "auth-scan.ts:probeGatedRoutes:body");
      }
      const gated = res.status === 401 || res.status === 403 || (res.ok && !!hint && SIGN_IN_COPY.test(hint));
      probes.push({ route, status: res.status, gated, hint });
    } catch (e: any) {
      // A transport failure says nothing about the gate.
      swallow(e, "auth-scan.ts:probeGatedRoutes:fetch");
      probes.push({
        route,
        status: null,
        gated: false,
        hint: e?.name === "TimeoutError" ? "timed out" : (e?.message ?? String(e)),
      });
    }
  }
  if (probes.some((p) => p.status === null)) {
    notes.push("a route probe failed in transport — treat its result as unknown, not as ungated");
  }
  return { probes, notes };
}

/** Merge route-probe evidence into a static scan result. */
export function mergeRouteProbes(result: AuthScanResult, probes: RouteProbe[]): AuthScanResult {
  const gated = probes.filter((p) => p.gated);
  if (!gated.length) return result;
  const gates = [...result.gates];
  const existing = gates.find((g) => g.providerId === "siwe");
  const evidence = gated.map((p) => `${p.route} → ${p.status}${p.hint ? ` "${p.hint}"` : ""}`);
  if (existing) {
    existing.evidence = [...new Set([...existing.evidence, ...evidence])].slice(0, 6);
    existing.onMintPath = true;
  } else {
    gates.push({
      providerId: "siwe",
      label: "Site sign-in gate (identity routes answered with a 401)",
      kind: "wallet",
      blocking: false,
      onMintPath: true,
      evidence: evidence.slice(0, 6),
    });
  }
  const verdict: AuthVerdict =
    result.verdict === "none" || result.verdict === "unknown" ? "wallet-only" : result.verdict;
  return {
    ...result,
    verdict,
    gates,
    notes: [...result.notes, "identity routes answered with a sign-in requirement (probed with an empty POST)"],
  };
}

/**
 * Fetch what a site publishes and scan it.
 *
 * Bounded on purpose: one page plus at most `maxScripts` same-origin bundles,
 * `maxBytes` each. A gate scan runs at planning time and must not turn into a
 * crawl — and a bundle we skip is a note, not a silent gap in the verdict.
 */
export async function scanSiteAuthGates(
  origin: string,
  opts: {
    maxScripts?: number;
    maxBytes?: number;
    timeoutMs?: number;
    probeRoutes?: boolean;
    /** How far to follow chunk imports from the entry bundle (default 2). */
    maxDepth?: number;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<
  AuthScanResult & { probes: RouteProbe[]; notes: string[]; routeCandidates: string[]; scriptPaths: string[] }
> {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const maxScripts = opts.maxScripts ?? 6;
  const maxBytes = opts.maxBytes ?? 1_500_000;
  const notes: string[] = [];
  const scripts: string[] = [];
  const scriptPaths: string[] = [];
  const routeCandidates = new Set<string>();
  let html = "";

  const base = new URL(origin);
  try {
    const res = await doFetch(base.toString(), {
      headers: { accept: "text/html", "user-agent": "Mozilla/5.0 (compatible; minter-auth-scan)" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) html = (await res.text()).slice(0, maxBytes);
    else notes.push(`page fetch → HTTP ${res.status}`);
  } catch (e: any) {
    notes.push(`page fetch failed: ${e?.name === "TimeoutError" ? "timed out" : (e?.message ?? e)}`);
  }

  // Scripts: the page's own <script src> tags, then ONE level of chunk imports.
  //
  // Following imports matters: on a code-split app (ScrapCage is one) the entry
  // bundle is a loader, and the identity/auth code lives in a lazily imported
  // chunk. Scanning only the <script> tags of the page found 12k characters of
  // loader and no gate at all — a false "no third-party auth evidence found" on
  // a site that gates every pull behind a linked X account.
  const queue: { url: string; depth: number }[] = [];
  const seenScripts = new Set<string>();
  for (const m of html.matchAll(/<script[^>]*src\s*=\s*["']([^"']+)["']/gi)) {
    try {
      const u = new URL(m[1], base);
      if (u.origin !== base.origin) continue;
      if (!/\.m?js(\?|$)/i.test(u.pathname)) continue;
      if (seenScripts.has(u.toString())) continue;
      seenScripts.add(u.toString());
      queue.push({ url: u.toString(), depth: 0 });
    } catch (e) {
      swallow(e, "auth-scan.ts:scanSiteAuthGates:scriptUrl");
    }
  }

  const maxDepth = opts.maxDepth ?? 2;
  while (queue.length && scripts.length < maxScripts) {
    const { url, depth } = queue.shift()!;
    let text = "";
    try {
      const res = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        notes.push(`${new URL(url).pathname} → HTTP ${res.status}`);
        continue;
      }
      text = (await res.text()).slice(0, maxBytes);
      scripts.push(text);
      scriptPaths.push(new URL(url).pathname);
    } catch (e: any) {
      notes.push(`${new URL(url).pathname} failed: ${e?.name === "TimeoutError" ? "timed out" : (e?.message ?? e)}`);
      continue;
    }
    if (depth >= maxDepth) continue;
    // Chunk references: import("./x.js"), from"./x.js", and bare "assets/x.js".
    for (const m of text.matchAll(/["'`(]((?:\.{0,2}\/)?[A-Za-z0-9_@./-]+\.m?js)(?:["'`)]|\?)/g)) {
      try {
        const u = new URL(m[1], url);
        if (u.origin !== base.origin) continue;
        if (seenScripts.has(u.toString())) continue;
        seenScripts.add(u.toString());
        queue.push({ url: u.toString(), depth: depth + 1 });
      } catch (e) {
        swallow(e, "auth-scan.ts:scanSiteAuthGates:chunkUrl");
      }
    }
  }
  const skippedScripts = [...seenScripts].length - scripts.length;
  if (skippedScripts > 0) {
    notes.push(`${skippedScripts} script(s) not fetched (cap ${maxScripts})`);
  }

  // Route candidates: /api/… and /auth/… strings in the bundle, for the probe.
  for (const text of [html, ...scripts]) {
    for (const m of text.matchAll(/["'`]((?:\/api\/|\/auth\/)[A-Za-z0-9_\-/.{}$]{2,60})["'`]/g)) {
      const route = m[1].replace(/\$\{[^}]*\}/g, ":id");
      if (!route.includes(":")) routeCandidates.add(route);
    }
  }

  const staticResult = scanAuthGates({ html, scripts, apiPaths: [...routeCandidates] });
  let result: AuthScanResult = {
    ...staticResult,
    notes: [...staticResult.notes, ...notes],
  };

  let probes: RouteProbe[] = [];
  if (opts.probeRoutes && routeCandidates.size) {
    const probed = await probeGatedRoutes(base.origin, [...routeCandidates], {
      timeoutMs: Math.min(timeoutMs, 4000),
      fetchImpl: doFetch,
    });
    probes = probed.probes;
    result = mergeRouteProbes(result, probes);
    result.notes = [...result.notes, ...probed.notes];
  }

  return { ...result, probes, routeCandidates: [...routeCandidates], scriptPaths };
}

// ── `--auth-scan <url>` ─────────────────────────────────────────────────────

/**
 * Standalone entrypoint for the gate scan.
 *
 * Exists because the GUI exposes every action as a command, and because a
 * read-only "can a headless run even finish here?" check is useful on its own —
 * before attaching a site to a mint, or when a site keeps refusing a permit for
 * reasons no error message explains.
 */
export async function runAuthScanCli(args: string[]): Promise<number> {
  let target: string | null = null;
  let probe = true;
  let json = false;
  for (const a of args) {
    if (a === "--no-probe") probe = false;
    else if (a === "--json") json = true;
    else if (!a.startsWith("-") && !target) target = a;
  }
  if (!target) {
    console.error("\n❌ --auth-scan needs a site URL.\n");
    return 2;
  }
  let result: Awaited<ReturnType<typeof scanSiteAuthGates>>;
  try {
    result = await scanSiteAuthGates(target, { probeRoutes: probe, timeoutMs: 9000 });
  } catch (e: any) {
    console.log(`\nUNKNOWN — the site could not be scanned: ${e?.message ?? e}`);
    console.log("  An unread site is not an ungated site.\n");
    return 2;
  }

  if (json) {
    console.log(JSON.stringify({ verdict: result.verdict, gates: result.gates, probes: result.probes, notes: result.notes }, null, 2));
    return 0;
  }

  console.log("");
  for (const line of formatAuthGates(result).split("\n")) console.log(`  ${line}`);
  if (result.probes.length) {
    console.log("\n  route probes (POST {}):");
    for (const p of result.probes) {
      const state = p.gated ? "GATED" : p.status === null ? "unknown" : "-";
      console.log(`    ${state.padEnd(7)} ${p.route} → ${p.status ?? "transport"}${p.hint ? ` "${p.hint}"` : ""}`);
    }
  }
  const refusal = authGateRefusal(result);
  if (refusal) console.log(`\n${refusal}\n`);
  else if (result.verdict === "third-party" || result.verdict === "human-challenge") {
    console.log("\n  (not tied to the mint path by the evidence found — a warning, not a refusal)\n");
  } else console.log("");
  // "No" is a refusal, so it exits like one. The JSON branch is a report for a
  // caller that will read the verdict itself, so it stays 0.
  return refusal ? 2 : 0;
}

/** Exit code for a scan result: 2 when a headless run provably cannot finish. */
export function authScanExitCode(result: AuthScanResult): number {
  return authGateRefusal(result) ? 2 : 0;
}
