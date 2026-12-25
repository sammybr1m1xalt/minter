// ── Pure liquidity-provision math and risk screen ─────────────────────────────
//
// Read-only, no RPC, no signing. Every return value is `null` / `unknown` when
// an input is missing — never a fabricated price, TVL, volume or APR.
//
// For a constant-product (Uniswap v2-style) full-range position, value of
// the LP position relative to simply holding the same initial assets is
//   V_LP / V_HODL = 2√r / (1 + r),   r = P_new / P_old
// so divergence ("impermanent") loss = 2√r/(1+r) − 1 ≤ 0.
// Fee income on a passive full-range position over a window is
//   positionUsd × (windowVolumeUsd / tvlUsd) × feeRate
// (assuming volume is spread across TVL and the pool composition holds).
// Break-even pool turnover for a price move is therefore independent of
// position size:
//   volumeNeeded = |IL| × tvlUsd / feeRate.
// Concentrated (v3) positions earn a larger share of fees IN range but suffer
// larger IL and stop earning entirely once price leaves their tick bounds;
// the figures here are explicitly a FULL-RANGE baseline, never a v3 promise.

const STABLE_SYMBOLS = new Set([
  "USDC", "USDT", "DAI", "USDS", "FDUSD", "TUSD", "USDE", "BUSD", "CRVUSD", "GHO", "PYUSD",
]);

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/** Divergence loss vs HODL as a negative percentage, e.g. -5.72 for a 2× move. */
export function impermanentLossPct(priceRatio: number): number | null {
  if (!Number.isFinite(priceRatio) || priceRatio <= 0) return null;
  return (2 * Math.sqrt(priceRatio) / (1 + priceRatio) - 1) * 100;
}

/** Both directions of a `--price-move <pct>` scenario; down uses the inverse ratio. */
export function ilScenarios(priceMovePct: number): {
  upRatio: number; downRatio: number;
  ilUpPct: number | null; ilDownPct: number | null;
  worstIlPct: number | null;
} {
  if (!Number.isFinite(priceMovePct) || priceMovePct < 0 || priceMovePct >= 100) {
    return { upRatio: 0, downRatio: 0, ilUpPct: null, ilDownPct: null, worstIlPct: null };
  }
  const upRatio = 1 + priceMovePct / 100;
  const downRatio = 1 / upRatio;
  const ilUpPct = impermanentLossPct(upRatio);
  const ilDownPct = impermanentLossPct(downRatio);
  const worstIlPct =
    ilUpPct == null || ilDownPct == null ? null : Math.min(ilUpPct, ilDownPct);
  return { upRatio, downRatio, ilUpPct, ilDownPct, worstIlPct };
}

/** Annualised trailing fee APR from observed window volume, or null if unknown. */
export function feeAprPct(
  volumeUsd: number | null, tvlUsd: number | null, feePct: number | null, windowDays: number
): number | null {
  if (volumeUsd == null || tvlUsd == null || feePct == null) return null;
  if (volumeUsd < 0 || tvlUsd <= 0 || feePct <= 0 || windowDays <= 0) return null;
  return (volumeUsd * (feePct / 100) / tvlUsd) * (365 / windowDays) * 100;
}

/** Expected USD fee income for a position over the observed window. */
export function positionFeeUsd(
  positionUsd: number, volumeUsd: number | null, tvlUsd: number | null, feePct: number | null
): number | null {
  if (volumeUsd == null || tvlUsd == null || feePct == null) return null;
  if (tvlUsd <= 0 || feePct <= 0 || volumeUsd < 0) return null;
  return positionUsd * (volumeUsd / tvlUsd) * (feePct / 100);
}

/** Pool-level volume over the price move needed for fees to cover IL (full range). */
export function breakEvenTurnoverUsd(
  tvlUsd: number | null, feePct: number | null, worstIlPct: number | null
): number | null {
  if (tvlUsd == null || feePct == null || worstIlPct == null) return null;
  if (tvlUsd <= 0 || feePct <= 0 || worstIlPct >= 0) return null;
  return Math.abs(worstIlPct) / 100 * tvlUsd / (feePct / 100);
}

export interface LpTokenInfo {
  address: string;
  symbol: string | null;
  usdPrice: number | null;
}

export interface LpRiskInput {
  tvlUsd: number | null;
  volumeUsd: number | null;
  feePct: number | null;
  windowDays: number;
  token0: LpTokenInfo;
  token1: LpTokenInfo;
  /** `warn:*` bytecode / owner-privilege flags on either token or the pool. */
  flags: string[];
}

export interface LpRiskVerdict {
  /** A SCREEN, not a yield promise; `unknown` refuses to claim low/medium risk. */
  tier: "low" | "medium" | "high" | "unknown";
  reasons: string[];
  /** Daily turnover = (window volume / window days) / TVL, window-independent. */
  turnoverRatio: number | null;
}

const isStableish = (t: LpTokenInfo): boolean =>
  !!t.symbol && STABLE_SYMBOLS.has(t.symbol.toUpperCase()) &&
  t.usdPrice != null && t.usdPrice >= 0.9 && t.usdPrice <= 1.1;

/**
 * Conservative tier screen. Missing required data => `unknown` (never "low").
 * Dangerous token capabilities => `high` regardless of TVL or volume.
 */
export function classifyLpRisk(input: LpRiskInput): LpRiskVerdict {
  const reasons: string[] = [];
  const warns = input.flags.filter((f) => f.startsWith("warn:"));
  if (warns.length) reasons.push(`token/pool capability warnings: ${warns.join(", ")}`);

  const missing: string[] = [];
  if (input.tvlUsd == null) missing.push("pool TVL in USD");
  if (input.volumeUsd == null) missing.push(`window volume in USD (needs OPENSEA_API_KEY or price data)`);
  if (input.feePct == null) missing.push("pool fee tier");
  if (input.token0.usdPrice == null) missing.push(`USD price for ${input.token0.symbol ?? input.token0.address}`);
  if (input.token1.usdPrice == null) missing.push(`USD price for ${input.token1.symbol ?? input.token1.address}`);
  if (missing.length) {
    reasons.push(`unknown: ${missing.join("; ")}`);
    return { tier: "unknown", reasons, turnoverRatio: null };
  }
  if (warns.length) return { tier: "high", reasons, turnoverRatio: null };

  const tvl = input.tvlUsd!;
  const volume = input.volumeUsd!;
  // Normalise to daily turnover so --window (15m vs 24h) cannot change the
  // tier verdict for the same underlying pool activity.
  const turnoverRatio = tvl > 0 && input.windowDays > 0
    ? (volume / input.windowDays) / tvl : null;
  if (turnoverRatio == null) {
    reasons.push("TVL is not positive");
    return { tier: "high", reasons, turnoverRatio: null };
  }

  // Low = stable-to-stable, deep, active. Still carries depeg + range risk.
  if (isStableish(input.token0) && isStableish(input.token1) &&
      tvl >= 250_000 && turnoverRatio >= 1.0) {
    reasons.push(
      `deep stable pair (TVL $${Math.round(tvl).toLocaleString()}, ` +
      `${(turnoverRatio * 100).toFixed(1)}% daily turnover); residual depeg and smart-contract risk`
    );
    return { tier: "low", reasons, turnoverRatio };
  }
  // Medium = established, priced pair with real depth and activity.
  if (tvl >= 100_000 && turnoverRatio >= 0.25) {
    reasons.push(
      `established depth (TVL $${Math.round(tvl).toLocaleString()}) with ` +
      `${(turnoverRatio * 100).toFixed(1)}% daily turnover; directional IL applies`
    );
    return { tier: "medium", reasons, turnoverRatio };
  }
  reasons.push(
    `thin liquidity (TVL $${Math.round(tvl).toLocaleString()}) or low daily turnover ` +
    `(${(turnoverRatio * 100).toFixed(1)}%); high slippage and LP-return risk`
  );
  return { tier: "high", reasons, turnoverRatio };
}

export const LP_TIER_POLICY = {
  low: "deep stable/stable only — capital preservation, still not risk-free",
  medium: "established pairs with real depth — fee income vs moderate IL",
  high: "speculative / thin / privileged contracts — capped upside, full downside",
  unknown: "required data missing — refuse to rank, do not provide liquidity on this basis",
} as const;
