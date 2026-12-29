// ── Generic site authentication ──────────────────────────────────────────────
//
// opensea-session.ts proves a headless SIWE login is possible when the exact
// endpoints are known. This module generalises the *shape* of that flow to an
// arbitrary custom mint site, using the site's own HTML and JS bundles to find
// the endpoints (the scanner already reads bundles as text).
//
// What this can and cannot do:
//   + EIP-4361 (Sign-In With Ethereum) is a standard, so the message signing is
//     generic, and sites that expose nonce/verify endpoints as JSON are covered.
//   - There is no standard "how to log in" discovery endpoint. Classification is
//     heuristic and reported as such; a site using a private protocol is simply
//     reported as unknown, never guessed at.
//   - WalletConnect is a relay handshake, not an HTTP login. We DETECT it so the
//     tool can say "this site needs a browser", but we do not emulate a wallet.
//
// Nothing here fabricates a proof or signature, and nothing is signed until the
// caller explicitly opts in.

import fs from "fs";
import { Wallet } from "ethers";
import { sessionDir } from "./session-store";
import {
  extractApiPaths, expandApiPaths, extractScriptUrls, fetchBundlesBfs,
} from "./site-scanner";
import { findPermitGate, type GateSolution } from "./mint-gate";
import { swallow } from "./swallow";
import { writeJsonAtomic } from "./atomic-write";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// ── Public types ─────────────────────────────────────────────────────────────

export type SiteAuthKind = "siwe" | "walletconnect" | "injected-only" | "unknown";

export interface SiteAuthProfile {
  url: string;
  origin: string;
  domain: string;
  uri: string;
  kind: SiteAuthKind;
  /** What was actually seen, so the report can be judged by the operator. */
  evidence: string[];
  /** Candidate endpoint paths, expanded against the page URL. */
  noncePaths: string[];
  verifyPaths: string[];
  proofPaths: string[];
  /** An EIP-4361 statement found in the bundle, when one is visible. */
  statement?: string;
}

export interface SiteSession {
  origin: string;
  address: string;
  cookies: Map<string, string>;
  /** A bearer/access token if the site returned one, for reporting only. */
  token?: string;
  exp: number;
  /** When the session was established, for expiry when the site states none. */
  savedAt?: number;
  /** The exact message that was signed, so a retry can reuse it if needed. */
  message?: string;
  /** Endpoints that worked last time, tried first on the next run. */
  proofUrl?: string;
  verifyUrls?: string[];
  /** Memory-only session (e.g. for server-signed permits); never written to disk. */
  ephemeral?: boolean;
}

export interface SiteProof {
  proof?: string[];
  signature?: string;
  /** Endpoint the data came from, printed in the report. */
  source: string;
}

// ── Cookie / response helpers ────────────────────────────────────────────────

function extractSetCookie(res: Response): string[] {
  const h = res.headers as any;
  if (typeof h?.getSetCookie === "function") return h.getSetCookie() as string[];
  const raw = h?.get?.("set-cookie");
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) return raw;
  return [];
}

function absorbCookies(jar: Map<string, string>, headers: string[]): void {
  for (const line of headers) {
    const pair = line.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function jwtExp(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64").toString());
    return Number(payload.exp) || 0;
  } catch (e) {
    swallow(e, "site-auth.ts:jwtExp");
    return 0;
  }
}

// ── Persistence (owner-only, like the OpenSea SIWE jar) ──────────────────────

interface PersistedSiteSessions {
  version: 1;
  sessions: Record<string, {
    cookies: Record<string, string>;
    token?: string;
    exp: number;
    savedAt?: number;
    message?: string;
    proofUrl?: string;
    verifyUrls?: string[];
  }>;
}

// A session with no stated expiry is NOT immortal. Re-validate it with a cheap
// authenticated GET, and force a login after this TTL.
const CACHED_SESSION_TTL_SEC = 300;

function siteSessionsFile(): string {
  return `${sessionDir()}/site_sessions.json`;
}

let loadedFromDisk = false;
const sessions = new Map<string, SiteSession>();

function loadSessions(): void {
  if (loadedFromDisk) return;
  loadedFromDisk = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(siteSessionsFile(), "utf-8")) as PersistedSiteSessions;
    for (const [key, s] of Object.entries(parsed?.sessions ?? {})) {
      if (!s || !s.cookies) continue;
      sessions.set(key, {
        origin: key.split("|")[0],
        address: key.split("|")[1] ?? "",
        cookies: new Map(Object.entries(s.cookies)),
        token: s.token,
        exp: Number(s.exp) || 0,
        savedAt: s.savedAt != null ? Number(s.savedAt) : undefined,
        message: s.message,
        proofUrl: s.proofUrl,
        verifyUrls: s.verifyUrls,
      });
    }
  } catch (e) {
    swallow(e, "site-auth.ts:loadSessions");
    // No jar yet, or unreadable — a fresh login is the fallback.
  }
}

function persistSessions(): void {
  try {
    const payload: PersistedSiteSessions = { version: 1, sessions: {} };
    for (const [key, s] of sessions) {
      if (s.ephemeral) continue; // permit-backed cookies stay in memory only
      payload.sessions[key] = {
        cookies: Object.fromEntries(s.cookies),
        token: s.token,
        exp: s.exp,
        savedAt: s.savedAt,
        message: s.message,
        proofUrl: s.proofUrl,
        verifyUrls: s.verifyUrls,
      };
    }
    fs.mkdirSync(sessionDir(), { recursive: true, mode: 0o700 });
    writeJsonAtomic(siteSessionsFile(), payload, { mode: 0o600 });
    fs.chmodSync(siteSessionsFile(), 0o600);
  } catch (e) {
    swallow(e, "site-auth.ts:persistSessions");
    // A cache that cannot be written must never break a login.
  }
}

const sessionKey = (origin: string, address: string): string =>
  `${origin.toLowerCase()}|${address.toLowerCase()}`;

// Working endpoints survive cookie invalidation: a session can expire while
// the nonce/verify/proof URLs that served it are still the right ones.
const endpointHints = new Map<string, { proofUrl?: string; verifyUrls?: string[] }>();

/** A cached, still-valid session for this site + wallet, or null. */
export function getCachedSiteSession(origin: string, address: string): SiteSession | null {
  loadSessions();
  const s = sessions.get(sessionKey(origin, address));
  if (!s) return null;
  const now = Math.floor(Date.now() / 1000);
  // An explicit expiry wins, with a 60s safety margin.
  if (s.exp > 0) return s.exp > now + 60 ? s : null;
  // No stated expiry is NOT "forever": trust it for a short window only.
  return s.savedAt != null && s.savedAt + CACHED_SESSION_TTL_SEC > now ? s : null;
}

/** Cheap authenticated GET to check that cached cookies still work. */
async function validateCachedSession(
  profile: SiteAuthProfile,
  session: SiteSession,
  deadline: number
): Promise<boolean> {
  const paths = profile.proofPaths.length
    ? [session.proofUrl ?? "", ...profile.proofPaths]
    : [profile.uri];
  for (const full of expandCandidates(paths, profile.uri).slice(0, 5)) {
    if (Date.now() >= deadline) return false;
    try {
      const target = new URL(full);
      target.searchParams.set("address", session.address);
      const res = await fetch(target.toString(), {
        method: "GET",
        headers: { accept: "application/json", "user-agent": UA, cookie: cookieHeader(session.cookies) },
        signal: AbortSignal.timeout(Math.max(500, deadline - Date.now())),
        redirect: "manual",
      });
      if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
        return false; // redirected to a login page — session died
      }
      if (res.ok) return true;
    } catch (e) {
      swallow(e, "site-auth.ts:validateCachedSession");
      // Try the next candidate.
    }
  }
  return false;
}

/** Expand relative, absolute, and previously-successfully-used endpoint URLs. */
function expandCandidates(paths: string[], pageUrl: string): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (!p) continue;
    for (const u of /^https?:\/\//i.test(p) ? [p] : resolvePath(p, pageUrl)) {
      if (!out.includes(u)) out.push(u);
    }
  }
  return out;
}

/** EIP-4361 nonces are non-empty alphanumeric challenges, never arbitrary text. */
const validNonce = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(v.trim()) && !/[\r\n]/.test(v);

/** Report cached site sessions without touching the network. */
export function inspectSiteSessions(): { origin: string; address: string; cookieCount: number; exp: number }[] {
  loadSessions();
  return [...sessions.values()].map((s) => ({
    origin: s.origin, address: s.address, cookieCount: s.cookies.size, exp: s.exp,
  }));
}

// ── URL resolution ───────────────────────────────────────────────────────────

function resolvePath(path: string, pageUrl: string): string[] {
  if (/^https?:\/\//i.test(path)) return [path];
  const page = new URL(pageUrl);
  const origin = page.origin;
  // Both the page and the path can be relative; resolve the path against the
  // ORIGIN (not the page URL) so "/api/x" does not inherit a subpath.
  const absolute = new URL(path, origin);
  const out = [absolute.toString()];
  // A client app mounted at a subpath often serves /api/x at /app/api/x.
  const segs = absolute.pathname.split("/").filter(Boolean);
  const pageSegs = page.pathname.split("/").filter(Boolean);
  if (pageSegs.length && segs.length) {
    out.push(new URL(`/${pageSegs[0]}/${segs.join("/")}`, origin).toString());
  }
  return out;
}

// ── Phase 2: capability probe ────────────────────────────────────────────────

/**
 * Read-only. Fetch the page and its JS bundles, classify the auth mechanism,
 * and collect candidate nonce/verify/proof endpoints. Never signs anything.
 */
export async function probeSiteAuth(
  url: string,
  timeoutMs = 12_000,
  maxBundles = 8
): Promise<SiteAuthProfile | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch (e) {
    swallow(e, "site-auth.ts:probeSiteAuth");
    return null;
  }
  const deadline = Date.now() + timeoutMs;
  let html: string;
  try {
    const res = await fetch(url, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(Math.max(500, deadline - Date.now())),
    });
    if (!res.ok) return null;
    html = (await res.text()).slice(0, 5_000_000);
  } catch (e) {
    swallow(e, "site-auth.ts:probeSiteAuth");
    return null;
  }

  const scriptUrls = extractScriptUrls(html, url).slice(0, maxBundles);
  const bundles = await fetchBundlesBfs(scriptUrls, deadline, maxBundles, url);
  const text = `${html}\n${bundles}`;

  const evidence: string[] = [];
  const hasSiwe =
    /wants you to sign in with your ethereum account/i.test(text) ||
    /\bSIWE\b/i.test(text) ||
    /Nonce:\s*\$\{?/i.test(text) ||
    /issued at/i.test(text) && /nonce/i.test(text);
  const hasWc =
    /@walletconnect|walletconnect\.com|relay\.walletconnect|\bwc:[a-z0-9]/i.test(text);
  const hasInjected = /window\.ethereum|eth_requestAccounts/i.test(text);

  let kind: SiteAuthKind = "unknown";
  if (hasSiwe) {
    kind = "siwe";
    evidence.push("SIWE / EIP-4361 message template found in page or bundle");
  } else if (hasWc) {
    kind = "walletconnect";
    evidence.push("WalletConnect client found — needs a wallet relay handshake, not an HTTP login");
  } else if (hasInjected) {
    kind = "injected-only";
    evidence.push("injected provider (window.ethereum) found — needs a browser wallet");
  } else {
    evidence.push("no recognisable wallet-login mechanism in the text we could read");
  }

  // Statement: a quoted string near the SIWE greeting, when the bundle ships
  // one. Used only to build a message; if the nonce response carries a full
  // message that is preferred verbatim.
  let statement: string | undefined;
  const st = text.match(/["'`]([^"'`]{0,300}wants you to sign in[^"'`]{0,300})["'`]/i);
  if (st) statement = st[1];

  // extractApiPaths deliberately stops before query strings, so calls like
  // fetch('/api/eligibility?address=' + addr) are invisible to it. Pick those
  // up here by stripping the query from quoted data paths in the text.
  const queried: string[] = [];
  for (const m of text.matchAll(/["'`](\/[a-zA-Z][a-zA-Z0-9_\-\/?=&]{2,120})["'`]/g)) {
    const p = m[1].split("?")[0];
    if (/^\/(api|v1|v2|public|mint|drops|collections|nfts|campaigns|graphql)/i.test(p)) {
      queried.push(p);
    }
  }
  const rawPaths = expandApiPaths(
    [
      ...extractApiPaths(html, url),
      ...(bundles ? extractApiPaths(bundles, url) : []),
      ...queried,
    ],
    url
  );
  const noncePaths = rawPaths.filter((p) => /nonce|siwe|challenge|sign-?in|login|auth/i.test(p));
  const verifyPaths = rawPaths.filter((p) => /verify|session|sign-?in|login|auth|complete/i.test(p));
  const proofPaths = rawPaths.filter((p) =>
    /eligib|allowlist|whitelist|proof|merkle|mint-?data|claim|allocation/i.test(p)
  );

  if (noncePaths.length) evidence.push(`nonce-like endpoints: ${noncePaths.slice(0, 4).join(", ")}`);
  if (verifyPaths.length) evidence.push(`verify-like endpoints: ${verifyPaths.slice(0, 4).join(", ")}`);
  if (proofPaths.length) evidence.push(`proof-like endpoints: ${proofPaths.slice(0, 4).join(", ")}`);

  return {
    url, origin: u.origin, domain: u.hostname, uri: `${u.origin}/`,
    kind, evidence, noncePaths, verifyPaths, proofPaths, statement,
  };
}

// ── Phase 3: generic SIWE login ──────────────────────────────────────────────

function buildSiweMessage(p: {
  domain: string;
  address: string;
  statement: string;
  uri: string;
  chainId: number;
  nonce: string;
  issuedAt: string;
}): string {
  return (
    `${p.domain} wants you to sign in with your Ethereum account:\n` +
    `${p.address}\n\n` +
    `${p.statement}\n\n` +
    `URI: ${p.uri}\n` +
    `Version: 1\n` +
    `Chain ID: ${p.chainId}\n` +
    `Nonce: ${p.nonce}\n` +
    `Issued At: ${p.issuedAt}`
  );
}

function structuredMessage(p: {
  domain: string; address: string; statement: string; uri: string;
  chainId: number; nonce: string; issuedAt: string;
}): any {
  return {
    domain: p.domain, address: p.address, statement: p.statement, uri: p.uri,
    version: "1", chainId: String(p.chainId), nonce: p.nonce,
    issuedAt: p.issuedAt, accountType: "Ethereum",
  };
}

/** Read a nonce (or a full SIWE message) from an endpoint response. */
async function readNonce(res: Response): Promise<{ nonce?: string; message?: string }> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text);
    // Some sites return the exact EIP-4361 string; others only the nonce.
    if (typeof j?.message === "string" && /wants you to sign in/i.test(j.message)) {
      return { message: j.message };
    }
    if (typeof j?.message === "string" && validNonce(j.message)) {
      return { nonce: j.message };
    }
    for (const k of ["nonce", "challenge", "token", "value"]) {
      if (validNonce(j?.[k])) return { nonce: j[k].trim() };
    }
    if (j?.data && typeof j.data === "object") {
      for (const k of ["nonce", "challenge", "message"]) {
        const v = j.data[k];
        if (typeof v === "string" && /wants you to sign in/i.test(v)) return { message: v };
        if (validNonce(v)) return { nonce: v.trim() };
      }
    }
  } catch (e) {
    swallow(e, "site-auth.ts:readNonce");
    // Plain-text nonce.
  }
  const trimmed = text.trim();
  if (/^0x[0-9a-zA-Z]{8,}$/.test(trimmed) || /^[A-Za-z0-9_-]{12,}$/.test(trimmed)) {
    return { nonce: trimmed };
  }
  return {};
}

/**
 * Perform a SIWE login against a custom site. Returns null when the site cannot
 * be logged into this way — never throws a signature error as a wallet error.
 */
export async function loginSiteSiwe(
  url: string,
  wallet: Wallet,
  profile: SiteAuthProfile,
  opts: {
    chainId?: number; timeoutMs?: number;
    /** Opt in ONLY for sites whose SIWE message layout is verified; default refuses. */
    allowConstructedSiweMessage?: boolean;
    /** Keep cookies in memory only (never disk-persist). */
    ephemeral?: boolean;
  } = {}
): Promise<SiteSession | null> {
  // Never bind a signature to an assumed chain. Every caller knows the target's
  // chain; defaulting to 1 could sign an Ethereum SIWE message for a mint on
  // another network.
  if (!opts.chainId || !Number.isSafeInteger(opts.chainId) || opts.chainId <= 0) {
    throw new Error("loginSiteSiwe requires an explicit chainId — refusing to default to 1");
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  const chainId = opts.chainId;
  const jar = new Map<string, string>();
  const address = wallet.address;

  // 1. Get a nonce / message from one of the discovered endpoints.
  let nonce: string | undefined;
  let serverMessage: string | undefined;
  let nonceUrl: string | undefined;
  for (const p of profile.noncePaths) {
    for (const full of resolvePath(p, url)) {
      if (Date.now() >= deadline) break;
      try {
        const res = await fetch(full, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", "user-agent": UA },
          body: JSON.stringify({ address }),
          signal: AbortSignal.timeout(Math.max(500, deadline - Date.now())),
        });
        absorbCookies(jar, extractSetCookie(res));
        if (!res.ok) continue;
        const got = await readNonce(res);
        if (got.message || got.nonce) {
          serverMessage = got.message;
          nonce = got.nonce;
          nonceUrl = full;
          break;
        }
      } catch (e) {
        swallow(e, "site-auth.ts:loginSiteSiwe");
        // Try the next candidate — a path that does not answer says nothing.
      }
    }
    if (nonce || serverMessage) break;
  }
  if (!nonce && !serverMessage) return null;
  if (!serverMessage && !opts.allowConstructedSiweMessage) {
    console.log(
      "  ⚠ Site returned only a nonce, not a full SIWE message — refusing to guess the message layout."
    );
    return null;
  }
  if (nonce && !validNonce(nonce)) {
    console.log("  ⚠ Site returned a malformed nonce — refusing to construct a SIWE message.");
    return null;
  }

  // 2. Build or reuse the message, then sign. The server's exact string wins.
  const issuedAt = new Date().toISOString();
  const fields = {
    domain: profile.domain,
    address,
    statement: profile.statement ?? "Sign in to verify ownership of this wallet.",
    uri: profile.uri,
    chainId,
    nonce: nonce ?? "",
    issuedAt,
  };
  const message = serverMessage ?? buildSiweMessage(fields);
  // Consent was given to "log in"; show exactly what personal_sign will sign.
  console.log(
    `  Signing SIWE (personal_sign): domain=${profile.domain} · URI=${profile.uri} · ` +
    `chain=${chainId} · ${serverMessage ? "server-supplied message" : `nonce ${nonce}`}`
  );
  let signature: string;
  try {
    signature = await wallet.signMessage(message);
  } catch (e) {
    swallow(e, "site-auth.ts:loginSiteSiwe");
    return null;
  }

  // 3. Post the signature to a verify endpoint. Sites vary in the body shape;
  //    try the common ones rather than guessing a single "right" format.
  const obj = structuredMessage(fields);
  const bodies: any[] = [
    { message, signature, address },
    { message: obj, signature, address, chainId, chainArch: "EVM" },
    { message, signature },
    { message: obj, signature },
  ];
  let verified = false;
  let verifiedUrl: string | undefined;
  // Endpoints that succeeded for this origin + wallet last time come first.
  const hintKey = sessionKey(profile.origin, address);
  const cachedVerify = (
    endpointHints.get(hintKey)?.verifyUrls ??
    getCachedSiteSession(profile.origin, address)?.verifyUrls ??
    []
  ).filter((u) => /^https?:\/\//i.test(u));
  for (const group of [cachedVerify, profile.verifyPaths]) {
    for (const full of expandCandidates(group, url)) {
      if (Date.now() >= deadline) break;
      if (nonceUrl && full === nonceUrl) continue;
      for (const body of bodies) {
        try {
          const res = await fetch(full, {
            method: "POST",
            headers: {
              "content-type": "application/json", accept: "application/json",
              "user-agent": UA, cookie: cookieHeader(jar),
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(Math.max(500, deadline - Date.now())),
          });
          absorbCookies(jar, extractSetCookie(res));
          if (res.ok) {
            verified = true;
            verifiedUrl = full;
            break;
          }
        } catch (e) {
          swallow(e, "site-auth.ts:cachedVerify");
          // Try the next body/endpoint.
        }
      }
      if (verified) break;
    }
    if (verified) break;
  }
  if (!verified || jar.size === 0) return null;

  const token = jar.get("access_token") ?? jar.get("token") ?? jar.get("session") ?? jar.get("jwt");
  const session: SiteSession = {
    origin: profile.origin, address, cookies: jar,
    token, exp: token ? jwtExp(token) : 0,
    savedAt: Math.floor(Date.now() / 1000), message,
    verifyUrls: verifiedUrl ? [verifiedUrl] : undefined,
    ephemeral: opts.ephemeral,
  };
  sessions.set(sessionKey(profile.origin, address), session);
  if (verifiedUrl) {
    endpointHints.set(hintKey, { ...endpointHints.get(hintKey), verifyUrls: [verifiedUrl] });
  }
  persistSessions();
  return session;
}

/**
 * One-call orchestration for callers that have already asked for consent.
 * Uses a cached session when possible, reports honestly when the site cannot
 * be handled this way, and never fabricates proof data.
 */
export async function loginAndDiscover(
  url: string,
  wallet: Wallet,
  profile: SiteAuthProfile,
  opts: { chainId?: number; timeoutMs?: number } = {}
): Promise<{
  session: SiteSession | null;
  proof?: string[];
  signature?: string;
  note: string;
}> {
  if (profile.kind !== "siwe") {
    return {
      session: null,
      note: `site uses ${profile.kind} — no HTTP SIWE login is available; supply proof/signature manually if needed`,
    };
  }
  let session = getCachedSiteSession(profile.origin, wallet.address);
  if (session && !(await validateCachedSession(profile, session, Date.now() + (opts.timeoutMs ?? 12_000)))) {
    // Cached cookies are no longer accepted — drop them and log in fresh.
    sessions.delete(sessionKey(profile.origin, wallet.address));
    persistSessions();
    session = null;
  }
  if (!session) session = await loginSiteSiwe(url, wallet, profile, opts);
  if (!session) return { session: null, note: "SIWE login did not yield a session" };
  const found = await discoverSiteProof(url, wallet.address, session, profile, opts);
  return {
    session,
    proof: found?.proof,
    signature: found?.signature,
    note: found
      ? `proof data discovered from ${found.source}`
      : "logged in, but no proof/signature endpoint answered — supply it manually if needed",
  };
}

// ── Phase 4: proof / signature discovery ────────────────────────────────────

export function findProof(value: any, out: SiteProof, key = ""): void {
  const k = key.toLowerCase();
  if (typeof value === "string") {
    const s = value.trim();
    if (/proof|merkle/i.test(k) && /^0x[0-9a-fA-F]{64}$/.test(s)) {
      (out.proof ??= []).push(s);
    } else if (/sig|signature/i.test(k) && /^0x[0-9a-fA-F]{128}$|^0x[0-9a-fA-F]{130}$/.test(s)) {
      out.signature ??= s;
    }
    // A JSON string that holds an array of proofs.
    if (s.startsWith("[") || s.startsWith("{")) {
      try {
        findProof(JSON.parse(s), out, key);
      } catch (e) { swallow(e, "site-auth.ts:findProof");}
    }
    return;
  }
  if (Array.isArray(value)) {
    if (/proof|merkle/i.test(k) && value.length > 0 &&
        value.every((v) => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v))) {
      out.proof = value as string[];
      return;
    }
    value.forEach((v) => findProof(v, out, key));
    return;
  }
  if (value && typeof value === "object") {
    for (const [k2, v2] of Object.entries(value)) findProof(v2, out, k2);
  }
}

/**
 * Ask the site's own proof/eligibility endpoints for this wallet, authenticated
 * with the SIWE session. Returns only data the site actually returned.
 */
export async function discoverSiteProof(
  url: string,
  address: string,
  session: SiteSession,
  profile: SiteAuthProfile,
  opts: { timeoutMs?: number } = {}
): Promise<SiteProof | null> {
  const deadline = Date.now() + (opts.timeoutMs ?? 12_000);
  // Try the endpoint that produced proof on the last run first (HTTP before browser).
  const hintUrl = endpointHints.get(sessionKey(session.origin, session.address))?.proofUrl
    ?? session.proofUrl;
  const cachedProof = hintUrl ? [hintUrl] : [];
  for (const group of [cachedProof, profile.proofPaths]) {
    for (const full of expandCandidates(group, url)) {
      if (Date.now() >= deadline) break;
      try {
        // GET with the wallet in the query; many sites also accept POST JSON.
        const target = new URL(full);
        target.searchParams.set("address", address);
        target.searchParams.set("wallet", address);
        const res = await fetch(target.toString(), {
          headers: {
            accept: "application/json", "user-agent": UA,
            cookie: cookieHeader(session.cookies),
          },
          signal: AbortSignal.timeout(Math.max(500, deadline - Date.now())),
        });
        if (!res.ok) continue;
        const text = await res.text();
        let json: any;
        try {
          json = JSON.parse(text);
        } catch (e) {
          swallow(e, "site-auth.ts:discoverSiteProof");
          continue;
        }
        const found: SiteProof = { source: full };
        findProof(json, found);
        if (found.proof?.length || found.signature) {
          session.proofUrl = full;
          const hk = sessionKey(session.origin, session.address);
          endpointHints.set(hk, { ...endpointHints.get(hk), proofUrl: full });
          persistSessions();
          return found;
        }
      } catch (e) {
        swallow(e, "site-auth.ts:discoverSiteProof");
        // Try the next endpoint.
      }
    }
  }
  return null;
}

/**
 * Discover a typed server-signed permit gate from an authenticated POST endpoint.
 * The session cookie is used in memory only; no cookie or permit is ever written
 * to disk. Returns { gate: { kind: "none" }, error } when the endpoint did not
 * return a type-valid, unexpired permit.
 */
export async function discoverSiteGate(
  endpoint: string,
  address: string,
  session: SiteSession,
  body: Record<string, unknown>,
  opts: { timeoutMs?: number } = {}
): Promise<{ gate: GateSolution; error?: string }> {
  const cookie = cookieHeader(session.cookies);
  if (!cookie) return { gate: { kind: "none" }, error: "no session cookie — log in first" };
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json",
        "user-agent": UA, cookie,
      },
      body: JSON.stringify({ ...body, wallet: address, address }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    const text = await res.text();
    if (!res.ok) {
      return { gate: { kind: "none" }, error: `HTTP ${res.status}: ${text.slice(0, 160)}` };
    }
    let json: any;
    try { json = JSON.parse(text); } catch (e) {
      swallow(e, "site-auth.ts:discoverSiteGate");
      return { gate: { kind: "none" }, error: "endpoint did not return JSON" };
    }
    return findPermitGate(json, { cookie });
  } catch (e: any) {
    return { gate: { kind: "none" }, error: e?.message ?? String(e) };
  }
}
