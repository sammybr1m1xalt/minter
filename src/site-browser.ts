// ── Injected-provider simulation (opt-in fallback) ───────────────────────────
//
// site-auth.ts handles SIWE sites by reading text and replaying an HTTP login.
// A site that only exposes `window.ethereum` cannot be driven that way: its
// connect flow is JavaScript that must actually run. This module runs the page
// in a headless Chromium with an injected provider shim backed by our wallet,
// then reads the proof/eligibility responses the page makes after connecting.
//
// Uses playwright-core, which does NOT download a browser. An installed
// Chrome/Chromium is required; if none is found the caller gets install
// instructions instead of a silent failure or a surprise download.
//
// Only read-only network activity is observed. `eth_sendTransaction` is refused
// in the shim — broadcasting stays in the existing, on-chain-simulated path.

import fs from "fs";
import { getBytes, Wallet } from "ethers";
import { chromium, type Browser } from "playwright-core";
import { findProof, type SiteProof } from "./site-auth";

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

/** First installed Chrome/Chromium executable, or null. */
export function findBrowserExecutable(): string | null {
  for (const p of BROWSER_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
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
  /** API responses observed after connecting, for the report. */
  observed: string[];
  /** The page loaded and the injected shim was installed. */
  connected: boolean;
  /** A connect control was found and clicked (or attempted). */
  clickAttempted: boolean;
  /** Failure detail when the browser could not be driven. */
  error?: string;
}

function scanObject(value: any, source: string): BrowserProbeResult | null {
  const found: SiteProof = { source };
  findProof(value, found);
  if (!found.proof?.length && !found.signature) return null;
  return {
    proof: found.proof, signature: found.signature, source,
    note: `injected-provider connect produced proof data from ${source}`,
    observed: [], connected: true, clickAttempted: false,
  };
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
    timeoutMs?: number;
  } = {}
): Promise<BrowserProbeResult | null> {
  const exe = opts.executablePath ?? findBrowserExecutable();
  if (!exe) return null;
  const chainId = opts.chainId ?? 1;
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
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

    // Node-side signing callbacks. The page never sees the private key.
    await context.exposeFunction("__minterSignMessage", async (msg: string, isHex: boolean) => {
      return isHex ? wallet.signMessage(getBytes(msg)) : wallet.signMessage(msg);
    });
    await context.exposeFunction("__minterSignTypedData", async (json: string) => {
      const d = JSON.parse(json);
      return wallet.signTypedData(d.domain, d.types, d.message);
    });

    await context.addInitScript(
      ({ address, chainId: cid }) => {
        const listeners: Record<string, Function[]> = {};
        const hexChain = "0x" + cid.toString(16);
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
            switch (method) {
              case "eth_requestAccounts":
              case "eth_accounts":
                return [address];
              case "eth_chainId":
                return hexChain;
              case "net_version":
                return String(cid);
              case "personal_sign": {
                const raw = params?.[0];
                const isHex = typeof raw === "string" && /^0x[0-9a-fA-F]*$/.test(raw);
                return (globalThis as any).__minterSignMessage(String(raw ?? ""), isHex);
              }
              case "eth_sign":
                return (globalThis as any).__minterSignMessage(String(params?.[1] ?? ""), false);
              case "eth_signTypedData_v4":
              case "eth_signTypedData_v3": {
                const data = typeof params?.[1] === "string" ? params[1] : JSON.stringify(params?.[1]);
                return (globalThis as any).__minterSignTypedData(data);
              }
              case "wallet_switchEthereumChain":
              case "wallet_addEthereumChain":
                return null;
              case "eth_sendTransaction":
                throw new Error("minter: browser transaction broadcast is disabled");
              default:
                return null;
            }
          },
        };
        Object.defineProperty(globalThis, "ethereum", { value: shim, configurable: true });
        (globalThis as any).web3 = { currentProvider: shim };
        // Many dapps wait for a connect/chain event after eth_accounts.
        setTimeout(() => {
          (listeners["connect"] ?? []).forEach((fn) => fn({ chainId: cid }));
          (listeners["accountsChanged"] ?? []).forEach((fn) => fn([address]));
          (listeners["chainChanged"] ?? []).forEach((fn) => fn(hexChain));
        }, 50);
      },
      { address: wallet.address, chainId }
    );

    const page = await context.newPage();
    const bodyTasks: Promise<{ url: string; body: string }>[] = [];
    page.on("response", (res) => {
      const u = res.url();
      if (!/api|eligib|proof|allowlist|whitelist|merkle|claim|mint/i.test(u)) return;
      if (bodyTasks.length >= 60) return;
      bodyTasks.push(
        res.text().then((t) => ({ url: u, body: t.slice(0, 1_000_000) })).catch(() => ({ url: u, body: "" }))
      );
    });

    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: Math.max(1000, deadline - Date.now()),
    });

    // Auto-connect is common when eth_accounts already returns an address.
    // If the page still shows a connect control, click it.
    let clickAttempted = false;
    try {
      const control = page
        .locator('button, a, [role="button"]')
        .filter({ hasText: /connect|sign in|log in|login/i })
        .first();
      if (await control.count()) {
        clickAttempted = true;
        await control.click({ timeout: 3000 });
      }
    } catch {
      // No connect control, or it did not respond — the shim may already be
      // considered connected. Continue and read whatever the page requested.
    }
    await page.waitForTimeout(Math.min(4000, Math.max(0, deadline - Date.now())));

    const observed: string[] = [];
    const bodies = await Promise.all(bodyTasks);
    for (const { url: u, body } of bodies) {
      observed.push(u);
      if (!body) continue;
      let json: any;
      try {
        json = JSON.parse(body);
      } catch {
        continue;
      }
      const hit = scanObject(json, u);
      if (hit) {
        hit.observed = observed;
        hit.clickAttempted = clickAttempted;
        return hit;
      }
    }

    // Some apps stash the proof in page state or storage rather than a response.
    const state = await page.evaluate(() => {
      const g: any = globalThis;
      const out: any = { next: g.__NEXT_DATA__ ?? null, ls: {}, ss: {} };
      try {
        for (const k of Object.keys(g.localStorage ?? {})) out.ls[k] = g.localStorage.getItem(k);
        for (const k of Object.keys(g.sessionStorage ?? {})) out.ss[k] = g.sessionStorage.getItem(k);
      } catch {}
      return out;
    });
    const hit = scanObject(state, "page state");
    if (hit) {
      hit.observed = observed;
      hit.clickAttempted = clickAttempted;
      return hit;
    }

    return {
      source: "(browser)",
      note: observed.length
        ? `connected, observed ${observed.length} API response(s), no proof found`
        : "connected, but no proof-like API response was observed",
      observed, connected: true, clickAttempted,
    };
  } catch (e: any) {
    return {
      source: "(browser)",
      note: `headless browser failed: ${e?.message ?? e}`,
      observed: [], connected: false, clickAttempted: false,
      error: e?.message ?? String(e),
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}
