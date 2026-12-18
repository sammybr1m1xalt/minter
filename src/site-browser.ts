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
  observed: string[];
  connected: boolean;
  clickAttempted: boolean;
  /** Button patterns actually clicked after connect. */
  clicks: string[];
  /** POST bodies seen on proof-like endpoints (address correlation only). */
  requests: string[];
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
  } = {}
): Promise<BrowserProbeResult | null> {
  const exe = opts.executablePath ?? findBrowserExecutable();
  if (!exe) return null;
  const chainId = opts.chainId ?? 1;
  const key = chainKeyFromId(chainId) ?? "ethereum";
  const rpcUrl =
    opts.rpcUrl ?? resolveRpcsForChain(key, []).urls[0] ?? "https://cloudflare-eth.com";
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  const provider = new JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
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
      } catch {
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
      ({ address, chainId: cid }) => {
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
              case "wallet_addEthereumChain":
                return null;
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
      { address: wallet.address, chainId }
    );

    const page = await context.newPage();
    const observed: string[] = [];
    const requests: string[] = [];
    const bodyTasks: Promise<{ url: string; body: string }>[] = [];
    const interesting = /api|eligib|proof|allowlist|whitelist|merkle|claim|mint/i;

    page.on("request", (req) => {
      if (req.method() !== "POST" || !interesting.test(req.url())) return;
      try {
        const p = req.postData() ?? "";
        requests.push(`POST ${req.url()}${p.includes(wallet.address) ? " (address)" : ""}`);
      } catch {}
    });
    page.on("response", (res) => {
      const u = res.url();
      if (!interesting.test(u) || bodyTasks.length >= 80) return;
      bodyTasks.push(
        res.text().then((t) => ({ url: u, body: t.slice(0, 1_000_000) })).catch(() => ({ url: u, body: "" }))
      );
    });

    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: Math.max(1000, deadline - Date.now()),
    });

    // Connect is often only the first step. Click a bounded sequence of the
    // controls that lead to an eligibility/allowlist check. We deliberately do
    // NOT click "Mint": harvest proof, never initiate a browser-side mint.
    const clicks: string[] = [];
    for (const pattern of [
      /connect|sign in|log in|login/i,
      /verify|check eligibility|check allowlist|eligibility|allowlist|whitelist|check access/i,
    ]) {
      try {
        const control = page
          .locator('button, a, [role="button"]')
          .filter({ hasText: pattern })
          .first();
        if (await control.count()) {
          await control.click({ timeout: 2500 });
          clicks.push(String(pattern));
          await page.waitForTimeout(1200);
        }
      } catch {
        // A control that does not respond says nothing; continue the sequence.
      }
    }
    await page.waitForTimeout(Math.min(4000, Math.max(0, deadline - Date.now())));

    // Collect EVERY candidate and rank them, rather than returning the first
    // hex-looking JSON. A longer bytes32 array is better evidence than a lone
    // signature; both are still verified on-chain by the caller.
    const hits: { source: string; proof?: string[]; signature?: string }[] = [];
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
      const found: SiteProof = { source: u };
      findProof(json, found);
      if (found.proof?.length || found.signature) hits.push(found);
    }

    const state = await page.evaluate(() => {
      const g: any = globalThis;
      const out: any = { next: g.__NEXT_DATA__ ?? null, ls: {}, ss: {} };
      try {
        for (const k of Object.keys(g.localStorage ?? {})) out.ls[k] = g.localStorage.getItem(k);
        for (const k of Object.keys(g.sessionStorage ?? {})) out.ss[k] = g.sessionStorage.getItem(k);
      } catch {}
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
    const best = hits[0];
    if (best) {
      return {
        proof: best.proof,
        signature: best.signature,
        source: best.source,
        note: `injected-provider connect produced proof data from ${best.source}`,
        observed, connected: true, clickAttempted: clicks.length > 0, clicks, requests,
      };
    }

    return {
      source: "(browser)",
      note: observed.length
        ? `connected, observed ${observed.length} API response(s), no proof found`
        : "connected, but no proof-like API response was observed",
      observed, connected: true, clickAttempted: clicks.length > 0, clicks, requests,
    };
  } catch (e: any) {
    return {
      source: "(browser)",
      note: `headless browser failed: ${e?.message ?? e}`,
      observed: [], connected: false, clickAttempted: false, clicks: [], requests: [],
      error: e?.message ?? String(e),
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
    provider.destroy();
  }
}
