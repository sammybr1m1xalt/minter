// ── Fire-time proof re-probe ────────────────────────────────────────────────
//
// Some sites only serve a wallet's allowlist proof once the phase is live, or
// only to wallets that are actually on the list. A proof fetched before a
// scheduled wait can therefore be unavailable or stale. This helper re-runs
// the same site-auth → browser fallback at the moment the mint fires.

import { Wallet } from "ethers";
import { probeSiteAuth, loginAndDiscover, type SiteAuthProfile } from "./site-auth";
import { probeInjectedSite, findBrowserExecutable, browserInstallHint } from "./site-browser";

export type ProofRetry = () => Promise<{ proof?: string[]; signature?: string; note: string }>;

export function makeSiteProofRetry(
  url: string,
  wallet: Wallet,
  chainId: number,
  profile?: SiteAuthProfile | null
): ProofRetry {
  return async () => {
    const p = profile ?? (await probeSiteAuth(url, 12_000));
    if (!p) return { note: "site could not be read at fire time" };
    if (p.kind === "siwe") {
      const r = await loginAndDiscover(url, wallet, p, { chainId });
      return { proof: r.proof, signature: r.signature, note: r.note };
    }
    if (!findBrowserExecutable()) return { note: browserInstallHint() };
    const r = await probeInjectedSite(url, wallet, { chainId });
    return {
      proof: r?.proof,
      signature: r?.signature,
      note: r?.note ?? "browser probe produced no proof at fire time",
    };
  };
}
