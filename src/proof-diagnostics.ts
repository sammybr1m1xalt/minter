// ── Proof failure diagnostics ───────────────────────────────────────────────
//
// A missing merkle proof can mean several very different things: no site was
// attached, the site could not be read, no browser was installed, the wallet
// session could not be simulated, the site returned no proof (ineligibility or
// a phase-locked endpoint), or the operator simply never supplied --proof.
// Collapsing all of those into "needs a merkle proof" hides what actually
// happened. This module formats the recorded attempt trace at the point of
// failure.

export interface ProofTraceEntry {
  label: string;
  detail: string;
}

export interface ProofFailureContext {
  siteUrl?: string;
  wallet?: string;
  /** The Limits line from the selector report, when available. */
  limits?: string;
  /** True when a schedule was requested (fire-time re-probe is an option). */
  scheduled?: boolean;
}

/**
 * Compose the short failure reason with a numbered account of every step that
 * was tried, plus what the result does and does not prove.
 */
export function formatProofFailure(
  base: string,
  trace: ProofTraceEntry[],
  ctx: ProofFailureContext = {}
): string {
  const out: string[] = [base];

  if (trace.length) {
    out.push("", "What happened:");
    trace.forEach((e, i) => out.push(`  ${i + 1}. ${e.label}: ${e.detail}`));
  }

  if (ctx.wallet) out.push("", `Wallet: ${ctx.wallet}`);
  if (ctx.limits) out.push(`On-chain limits: ${ctx.limits}`);

  out.push(
    "",
    "What that means:",
    "  No merkle proof was obtained for this wallet. The site may not have published",
    "  one yet, this wallet may not be on its allowlist, or its proof endpoint may need",
    "  an auth flow the tool could not reproduce. The tool cannot tell these apart and",
    "  never fabricates a proof — nothing was signed or broadcast."
  );

  const next: string[] = ["", "Ways forward:"];
  next.push("  - Supply one you obtained from the site: --proof 0x…,0x…");
  if (ctx.siteUrl) {
    next.push(`  - Try again against ${ctx.siteUrl} with a different wallet.`);
  } else {
    next.push("  - Re-run with the site URL as the target (or --site <url>) so it can be probed.");
  }
  if (ctx.scheduled) {
    next.push("  - Keep the schedule and re-probe the site at fire time (offered interactively).");
  }
  next.push("  - Check the site's allowlist status with that wallet in a browser.");
  out.push(...next);

  return out.join("\n");
}
