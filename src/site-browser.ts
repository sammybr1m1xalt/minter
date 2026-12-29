// ── Injected-provider simulation (opt-in fallback) ───────────────────────────
//
// site-auth.ts handles SIWE sites by reading text and replaying an HTTP login.
// A site that only exposes `window.ethereum` cannot be driven that way: its
// connect flow is JavaScript that must actually run. This module runs the page
// in headless Chromium with an injected provider backed by our wallet, then
// reads the proof/eligibility responses the page makes after connecting.
//
// Uses playwright-core, which does NOT download a browser. An installed
// Chrome/Chromium is required; if none is found the caller gets install
// instructions instead of a silent failure or a surprise download.
//
// Only read-only network activity is observed. `eth_sendTransaction` is refused
// in the shim — broadcasting stays in the existing, on-chain-simulated path.

import fs from "fs";
import { getBytes, JsonRpcProvider, Wallet } from "ethers";
import { chromium, type Browser } from "playwright-core";
import { chainKeyFromId } from "./chains";
import { resolveRpcsForChain } from "./rpc-resolver";
import { findProof, type SiteProof } from "./site-auth";
import { swallow } from "./swallow";
import {
  isJunkAddress, CURRENCY_SENTINELS, SHARED_INFRASTRUCTURE_SENTINELS,
} from "./site-scanner";
import { rpcProvider } from "./rpc-provider";

const BROWSER_CANDIDATES = [
  process.env.CHROME_PATH,
  process.env.CHROMIUM_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
].filter(Boolean) as string[];

export function findBrowserExecutable(): string | null {
  for (const p of BROWSER_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch (e) { swallow(e, "site-browser.ts:findBrowserExecutable");}
  }
  return null;
}

export function browserInstallHint(): string {
  return (
    "No Chrome/Chromium found. Install Chrome, or set CHROME_PATH=/path/to/chrome. " +
    "Alternatively run `npx playwright install chromium` and set " +
    "CHROME_PATH to the downloaded executable (playwright-core never downloads one itself)."
  );
}

export interface BrowserProbeResult {
  proof?: string[];
  signature?: string;
  source: string;
  note: string;
  observed: string[];
  connected: boolean;
  clickAttempted: boolean;
  /** Button patterns actually clicked after connect. */
  clicks: string[];
  /** POST bodies seen on proof-like endpoints (address correlation only). */
  requests: string[];
  /** Contract addresses harvested from same-origin API responses (unverified). */
  addresses: string[];
  /** Top-N ranked proof candidates, for diagnostics even when the best failed. */
  candidates?: string[];
  /** True when a captcha/Cloudflare challenge blocked the page. */
  blocked?: boolean;
  error?: string;
}

/**
 * Open `url` with a wallet-backed `window.ethereum`, trigger the connect flow,
 * and report any proof/signature the page obtains. Returns null when nothing
 * was found or no browser is available (the caller reports why).
 */
export async function probeInjectedSite(
  url: string,
  wallet: Wallet,
  opts: {
    chainId?: number;
    executablePath?: string;
    rpcUrl?: string;
    timeoutMs?: number;
    /** Read-only contract discovery: never sign, even if the page asks. */
    discoveryOnly?: boolean;
  } = {}
): Promise<BrowserProbeResult | null> {
  const exe = opts.executablePath ?? findBrowserExecutable();
  if (!exe) return null;
  const discoveryOnly = opts.discoveryOnly === true;
  // Never sign or resolve against an assumed chain. The caller always knows the
  // selected chain; defaulting to 1 risks binding a login to the wrong network.
  const chainId = opts.chainId;
  if (!chainId || !Number.isSafeInteger(chainId) || chainId <= 0) {
    return {
      source: "(browser)",
      note: "probeInjectedSite requires an explicit chainId — refusing to default to chain 1",
      observed: [], connected: false, clickAttempted: false, clicks: [], requests: [],
      addresses: [], error: "missing chainId",
    };
  }
  const key = chainKeyFromId(chainId);
  const rpcUrl = opts.rpcUrl ?? (key ? resolveRpcsForChain(key, []).urls[0] : undefined);
  if (!key || !rpcUrl) {
    return {
      source: "(browser)",
      note: `no configured RPC for chain ${chainId} — refusing to fall back to an Ethereum endpoint`,
      observed: [], connected: false, clickAttempted: false, clicks: [], requests: [],
      addresses: [], error: `no RPC for chain ${chainId}`,
    };
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  const provider = rpcProvider(rpcUrl, chainId, { staticNetwork: true });
  let browser: Browser | null = null;

  try {
    browser = await chromium.launch({
      executablePath: exe,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      timeout: Math.max(1000, deadline - Date.now()),
    });
    const context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      viewport: { width: 1280, height: 900 },
    });

    // Node-side callbacks. The page never sees the private key. The RPC proxy
    // is what makes the app's own post-connect reads (balance, code, block,
    // eth_call on a phase getter) resolve — a thin shim connects but the
    // eligibility button never renders.
    await context.exposeFunction("__minterRpc", async (method: string, params: any[]) => {
      try {
        return await provider.send(method, params ?? []);
      } catch (e) {
        swallow(e, "site-browser.ts:probeInjectedSite");
        return null;
      }
    });
    await context.exposeFunction("__minterSignMessage", async (msg: string, isHex: boolean) => {
      return isHex ? wallet.signMessage(getBytes(msg)) : wallet.signMessage(msg);
    });
    await context.exposeFunction("__minterSignTypedData", async (json: string) => {
      const d = JSON.parse(json);
      const types = { ...(d.types ?? {}) };
      delete types.EIP712Domain; // ethers adds the domain type itself
      return wallet.signTypedData(d.domain ?? {}, types, d.message ?? {});
    });

    await context.addInitScript(
      ({ address, chainId: cid, discoveryOnly: readOnly }) => {
        const g: any = globalThis;
        const listeners: Record<string, Function[]> = {};
        let currentChain = cid;
        const hexChain = () => "0x" + currentChain.toString(16);

        const shim: any = {
          isMetaMask: true,
          isRabby: true,
          isWalletConnect: false,
          selectedAddress: address,
          networkVersion: String(cid),
          on(ev: string, fn: Function) {
            (listeners[ev] ??= []).push(fn);
          },
          removeListener(ev: string, fn: Function) {
            listeners[ev] = (listeners[ev] ?? []).filter((f) => f !== fn);
          },
          request: async ({ method, params }: any = {}) => {
            // Contract discovery needs no signature. Refuse sign requests even
            // with a throwaway wallet so the page can never coerce one.
            if (readOnly && /^(personal_sign|eth_sign|eth_signTypedData)/i.test(String(method ?? ""))) {
              throw new Error("minter: signing is disabled during contract discovery");
            }
            switch (method) {
              case "eth_requestAccounts":
              case "eth_accounts":
                return [address];
              case "eth_chainId":
                return hexChain();
              case "net_version":
                return String(currentChain);
              // Read-only RPC calls the app makes after connecting. Without a
              // proxy these return null and the eligibility UI never fires.
              case "eth_call":
              case "eth_getBalance":
              case "eth_getCode":
              case "eth_blockNumber":
              case "eth_getStorageAt":
              case "eth_getTransactionCount":
              case "eth_estimateGas":
                return g.__minterRpc(method, params ?? []);
              case "wallet_requestPermissions":
                return [{ eth_accounts: {}, parentCapability: "eth_accounts" }];
              case "wallet_getPermissions":
                return [{ eth_accounts: {}, parentCapability: "eth_accounts" }];
              case "personal_sign": {
                const raw = params?.[0];
                const isHex = typeof raw === "string" && /^0x[0-9a-fA-F]*$/.test(raw);
                return g.__minterSignMessage(String(raw ?? ""), isHex);
              }
              case "eth_sign":
                return g.__minterSignMessage(String(params?.[1] ?? ""), false);
              case "eth_signTypedData_v4":
              case "eth_signTypedData_v3": {
                const data = typeof params?.[1] === "string" ? params[1] : JSON.stringify(params?.[1]);
                return g.__minterSignTypedData(data);
              }
              case "eth_signTypedData": {
                // Legacy shape: [address, [{type,name,value}, …]]. Rebuild an
                // EIP-712 payload from the flat entries.
                const entries = Array.isArray(params?.[1]) ? params[1] : [];
                const domain: any = {};
                const types: any = {};
                const message: any = {};
                for (const e of entries) {
                  if (!e || !e.name) continue;
                  if (e.type === "EIP712Domain") {
                    domain[e.name] = e.value;
                  } else {
                    (types[e.type] ??= []).push({ name: e.name, type: e.type });
                    message[e.name] = e.value;
                  }
                }
                return g.__minterSignTypedData(JSON.stringify({ domain, types, message }));
              }
              case "wallet_switchEthereumChain": {
                const raw = params?.[0]?.chainId;
                const n = typeof raw === "string" ? Number.parseInt(raw, 16) : Number(raw);
                if (Number.isFinite(n) && n > 0) {
                  currentChain = n;
                  shim.networkVersion = String(n);
                }
                (listeners["chainChanged"] ?? []).forEach((fn) => fn(hexChain()));
                return null;
              }
              case "wallet_addEthereumChain": {
                // Accept known chains and emit chainChanged so the site's UI
                // proceeds; the shim still refuses every broadcast method.
                const raw = params?.[0]?.chainId;
                const n = typeof raw === "string" ? Number.parseInt(raw, 16) : Number(raw);
                if (Number.isFinite(n) && n > 0 && chainKeyFromId(n)) {
                  currentChain = n;
                  shim.networkVersion = String(n);
                  (listeners["chainChanged"] ?? []).forEach((fn) => fn(hexChain()));
                }
                return null;
              }
              case "eth_sendTransaction":
                throw new Error("minter: browser transaction broadcast is disabled");
              default:
                return null;
            }
          },
        };
        Object.defineProperty(g, "ethereum", { value: shim, configurable: true });
        g.web3 = { currentProvider: shim };

        // Many modern UIs (wagmi / RainbowKit) discover wallets ONLY through
        // EIP-6963. Without an announcement they never see our shim at all.
        const detail = {
          info: {
            uuid: "6f3a1c0e-7d2b-4f8a-9c31-0b5d2e6f7a11",
            name: "Minter Wallet",
            icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E",
            rdns: "io.minter.wallet",
          },
          provider: shim,
        };
        const announce = () =>
          g.dispatchEvent(new g.CustomEvent("eip6963:announceProvider", { detail }));
        g.addEventListener("eip6963:requestProvider", announce);
        announce();

        setTimeout(() => {
          (listeners["connect"] ?? []).forEach((fn) => fn({ chainId: currentChain }));
          (listeners["accountsChanged"] ?? []).forEach((fn) => fn([address]));
          (listeners["chainChanged"] ?? []).forEach((fn) => fn(hexChain()));
        }, 50);
      },
      { address: wallet.address, chainId, discoveryOnly }
    );

    const page = await context.newPage();
    const observed: string[] = [];
    const requests: string[] = [];
    const bodies: { url: string; body: string }[] = [];
    const bodyTasks: Promise<void>[] = [];
    const interesting = /api|eligib|proof|allowlist|whitelist|merkle|claim|mint/i;
    const pageOrigin = new URL(url).origin;

    page.on("request", (req) => {
      if (req.method() !== "POST" || !interesting.test(req.url())) return;
      try {
        const p = req.postData() ?? "";
        requests.push(`POST ${req.url()}${p.includes(wallet.address) ? " (address)" : ""}`);
      } catch (e) { swallow(e, "site-browser.ts:announce");}
    });
    page.on("response", (res) => {
      // Capture XHR/fetch bodies from this origin (plus keyword-matched API
      // hosts) so hydration-only proof AND contract-address responses are seen.
      // Capped; JSON-only parsing downstream keeps noise out.
      const u = res.url();
      const type = res.request().resourceType();
      let sameOrigin = false;
      try { sameOrigin = new URL(u).origin === pageOrigin; } catch (e) { swallow(e, "site-browser.ts:announce");}
      if (type !== "xhr" && type !== "fetch") return;
      if (!sameOrigin && !interesting.test(u)) return;
      if (bodies.length >= 100) return;
      bodyTasks.push(
        res.text().then((t) => {
          bodies.push({ url: u, body: t.slice(0, 1_000_000) });
        }).catch(() => {})
      );
    });

    // Rank as responses land so we can stop waiting the moment a strong proof
    // appears, instead of always burning a fixed 1.2s + 4s.
    let rankedAt = -1;
    let rankedCache: SiteProof[] = [];
    const rankBodies = (): SiteProof[] => {
      if (rankedAt === bodies.length) return rankedCache;
      rankedAt = bodies.length;
      const hits: SiteProof[] = [];
      for (const { url: u, body } of bodies) {
        if (!body) continue;
        let json: any;
        try {
          json = JSON.parse(body);
        } catch (e) {
          swallow(e, "site-browser.ts:rankBodies");
          continue;
        }
        const found: SiteProof = { source: u };
        findProof(json, found);
        if (found.proof?.length || found.signature) hits.push(found);
      }
      // A longer bytes32 array is stronger evidence than a lone signature; both
      // are still verified on-chain by the caller before any broadcast.
      hits.sort(
        (a, b) =>
          (b.proof?.length ?? 0) - (a.proof?.length ?? 0) ||
          (b.signature ? 1 : 0) - (a.signature ? 1 : 0)
      );
      rankedCache = hits;
      return hits;
    };
    // Layer-2 contract discovery: addresses that only appear in post-hydration
    // same-origin API responses. Reuse the static scanner's junk and sentinel
    // filters; callers still verify on-chain before targeting anything.
    const harvestAddresses = (): string[] => {
      const score = new Map<string, { count: number; keyed: number }>();
      const keyedRe = /"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*"(0x[a-fA-F0-9]{40})"/g;
      for (const { url: u, body } of bodies) {
        let origin = "";
        try { origin = new URL(u).origin; } catch (e) { swallow(e, "site-browser.ts:harvestAddresses"); continue; }
        if (origin !== pageOrigin) continue;
        const keyedKeys = new Map<string, string>();
        for (const m of body.matchAll(keyedRe)) keyedKeys.set(m[2].toLowerCase(), m[1].toLowerCase());
        for (const a of body.match(/0x[a-fA-F0-9]{40}/g) ?? []) {
          const lower = a.toLowerCase();
          if (isJunkAddress(lower) || CURRENCY_SENTINELS.has(lower) ||
              SHARED_INFRASTRUCTURE_SENTINELS.has(lower)) continue;
          const cur = score.get(lower) ?? { count: 0, keyed: 0 };
          cur.count++;
          const key = keyedKeys.get(lower) ?? "";
          if (/contract|collection|nft|token|address|mint/.test(key)) cur.keyed++;
          score.set(lower, cur);
        }
      }
      return [...score.entries()]
        .sort((a, b) =>
          (b[1].keyed * 10 + b[1].count) - (a[1].keyed * 10 + a[1].count) ||
          a[0].localeCompare(b[0]))
        .slice(0, 12)
        .map(([a]) => a);
    };
    const strongProof = () => rankBodies().some((h) => (h.proof?.length ?? 0) > 0);
    const hasSignal = () => discoveryOnly ? harvestAddresses().length > 0 : strongProof();
    const waitForHitOr = async (budgetMs: number): Promise<void> => {
      const until = Math.min(deadline, Date.now() + budgetMs);
      while (Date.now() < until) {
        if (hasSignal()) return;
        await page.waitForTimeout(150);
      }
    };

    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: Math.max(1000, deadline - Date.now()),
    });

    // A Cloudflare/captcha interstitial will never yield proof. Say so rather
    // than reporting a misleading "no proof found".
    const challenged = await page.evaluate(() => {
      const doc: any = (globalThis as any).document;
      const text = `${doc?.title ?? ""} ${String(doc?.body?.innerText ?? "").slice(0, 3000)}`;
      return /just a moment|checking your browser|cf-browser-verification|cloudflare ray id|attention required!|verify you are human|pardon our interruption|access denied/i.test(text);
    }).catch(() => false);
    if (challenged) {
      return {
        source: "(browser)",
        note: "blocked by a bot/captcha challenge — no proof could be harvested; supply --proof/--signature or use a non-challenged site route",
        observed: [], connected: false, clickAttempted: false, clicks: [], requests,
        addresses: [], blocked: true,
      };
    }

    // Connect is often only the first step. Click a bounded sequence of the
    // controls that lead to an eligibility/allowlist check. We deliberately do
    // NOT click "Mint": harvest proof, never initiate a browser-side mint.
    const clicks: string[] = [];
    for (const pattern of [
      /connect|sign in|log in|login/i,
      /verify|check eligibility|check allowlist|eligibility|allowlist|whitelist|check access/i,
    ]) {
      if (hasSignal()) break;
      try {
        const control = page
          .locator('button, a, [role="button"]')
          .filter({ hasText: pattern })
          .first();
        if (await control.count()) {
          await control.click({ timeout: 2500 });
          clicks.push(String(pattern));
          await waitForHitOr(1200);
        }
      } catch (e) {
        swallow(e, "site-browser.ts:waitForHitOr");
        // A control that does not respond says nothing; continue the sequence.
      }
    }
    if (!hasSignal()) await waitForHitOr(4000);
    await Promise.all(bodyTasks);
    for (const { url: u } of bodies) if (!observed.includes(u)) observed.push(u);

    const hits = rankBodies();

    const state = await page.evaluate(() => {
      const g: any = globalThis;
      const out: any = { next: g.__NEXT_DATA__ ?? null, ls: {}, ss: {} };
      try {
        for (const k of Object.keys(g.localStorage ?? {})) out.ls[k] = g.localStorage.getItem(k);
        for (const k of Object.keys(g.sessionStorage ?? {})) out.ss[k] = g.sessionStorage.getItem(k);
      } catch (e) { swallow(e, "site-browser.ts:waitForHitOr");}
      return out;
    });
    const fromState: SiteProof = { source: "page state" };
    findProof(state, fromState);
    if (fromState.proof?.length || fromState.signature) hits.push(fromState);

    hits.sort(
      (a, b) =>
        (b.proof?.length ?? 0) - (a.proof?.length ?? 0) ||
        (b.signature ? 1 : 0) - (a.signature ? 1 : 0)
    );
    const candidates = hits.slice(0, 5).map(
      (h) => `${h.source} (${h.proof?.length ?? 0} proof value(s)${h.signature ? ", signature" : ""})`
    );
    const best = hits[0];
    if (best) {
      return {
        proof: best.proof,
        signature: best.signature,
        source: best.source,
        note: `injected-provider connect produced proof data from ${best.source}`,
        observed, connected: true, clickAttempted: clicks.length > 0, clicks, requests,
        addresses: harvestAddresses(), candidates,
      };
    }

    return {
      source: "(browser)",
      note: observed.length
        ? `connected, observed ${observed.length} API response(s), no proof found`
        : "connected, but no proof-like API response was observed",
      observed, connected: true, clickAttempted: clicks.length > 0, clicks, requests,
      addresses: harvestAddresses(), candidates,
    };
  } catch (e: any) {
    return {
      source: "(browser)",
      note: `headless browser failed: ${e?.message ?? e}`,
      observed: [], connected: false, clickAttempted: false, clicks: [], requests: [], addresses: [],
      error: e?.message ?? String(e),
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
    provider.destroy();
  }
}
