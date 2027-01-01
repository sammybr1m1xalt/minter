// ── Fungible-token profit and risk gate (phase 3) ────────────────────────────
//
// Market data from OpenSea's token endpoints is used as a FILTER, never as an
// execution price. P&L comes from the swap quote's own same-instant USD figures
// (`total_cost_usd` = value of tokens RECEIVED, `total_price_usd` = value of
// tokens SENT), while OHLCV / liquidity / activity stats provide trend, depth
// and volatility screens. Any required datum that cannot be read stays `null`
// (`unknown`) and refuses the trade — never fabricated.

import { openseaChainSlug } from "./chains";
import { swallow } from "./swallow";
const OPENSEA_BASE = "https://api.opensea.io";

export interface TokenProfitOptions {
  minProfitUsd?: number | null;
  /** Minimum expected net profit as a percentage of the amount sent. */
  minRoiPct?: number | null;
  /** Maximum absolute price impact percentage reported by the quote. */
  maxPriceImpactPct?: number | null;
  minLiquidityUsd?: number | null;
  /** Minimum 1h USD volume; an omitted window means zero trades. */
  minVolumeUsd?: number | null;
  requireVerified?: boolean;
  /** Refuse tokens OpenSea classifies as WARNING / SPAM / LOW_LIQUIDITY. */
  rejectRiskStatus?: boolean;
  /** Refuse when the latest 1m candle dropped more than this percentage. */
  maxCandleDropPct?: number | null;
}

export interface TokenMarketData {
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  usdPrice: number | null;
  isVerified: boolean | null;
  status: string | null;
  holdersCount: number | null;
  /** `details.stats.market_cap_usd` — never fabricated when absent. */
  marketCapUsd: number | null;
  fdvUsd: number | null;
  volume24hUsd: number | null;
  priceChange1h: number | null;
  liquidityUsd: number | null;
  /** Omitted activity window means zero trades. */
  volume1hUsd: number;
  lastCandleDropPct: number | null;
}

export interface QuoteUsdTotals {
  /** `quote.total_cost_usd` — USD value of tokens RECEIVED. */
  receivedUsd: number | null;
  /** `quote.total_price_usd` — USD value of tokens SENT. */
  sentUsd: number | null;
  /** `quote.price_impact.percent` — e.g. "-0.08" for a 0.08% loss. */
  priceImpactPct: number | null;
}

export interface TokenProfitVerdict {
  ok: boolean;
  reasons: string[];
  expectedProfitUsd: number | null;
  roiPct: number | null;
}

const num = (v: unknown): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

async function getJson(path: string, apiKey: string, timeoutMs = 8_000): Promise<any | null> {
  try {
    const res = await fetch(`${OPENSEA_BASE}${path}`, {
      headers: { accept: "application/json", "x-api-key": apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    swallow(e, "token-profit.ts:getJson");
    return null; // missing data is unknown, never a fabricated zero
  }
}

/** OpenSea's reported USD spot price for one ERC-20, or null when unavailable. */
export async function fetchTokenUsdPrice(
  chainKey: string, token: string, apiKey: string, timeoutMs = 8_000
): Promise<number | null> {
  const data = await getJson(
    `/api/v2/chain/${encodeURIComponent(openseaChainSlug(chainKey))}/token/${encodeURIComponent(token)}`,
    apiKey, timeoutMs
  );
  return num(data?.usd_price);
}

export async function fetchTokenMarketData(
  chainKey: string, token: string, apiKey: string,
  timeoutMs = 8_000
): Promise<TokenMarketData> {
  // OpenSea calls BNB "bsc": without the slug every read here 400s on that chain.
  const base = `/api/v2/chain/${encodeURIComponent(openseaChainSlug(chainKey))}/token/${encodeURIComponent(token)}`;
  const start = new Date(Date.now() - 15 * 60_000).toISOString();
  const [details, pools, stats, ohlcv] = await Promise.all([
    getJson(base, apiKey, timeoutMs),
    getJson(`${base}/liquidity-pools`, apiKey, timeoutMs),
    getJson(`${base}/activity/stats?windows=1h`, apiKey, timeoutMs),
    getJson(`${base}/ohlcv?start_time=${encodeURIComponent(start)}&bucket_size=1m`, apiKey, timeoutMs),
  ]);
  const poolList = Array.isArray(pools?.pools) ? pools.pools : [];
  const reserves = poolList.map((p: any) => num(p?.total_reserve_usd)).filter((n: number | null) => n != null);
  const candles = Array.isArray(ohlcv?.candles) ? ohlcv.candles : [];
  const last = candles[candles.length - 1];
  const open = num(last?.open);
  const close = num(last?.close);
  const lastCandleDropPct = open && open > 0 && close != null ? (close - open) / open * 100 : null;
  const w1h = stats?.windows?.["1h"];
  return {
    symbol: typeof details?.symbol === "string" ? details.symbol : null,
    name: typeof details?.name === "string" ? details.name : null,
    decimals: details?.decimals != null ? Number(details.decimals) : null,
    usdPrice: num(details?.usd_price),
    isVerified: typeof details?.is_verified === "boolean" ? details.is_verified : null,
    status: typeof details?.status === "string" ? details.status : null,
    holdersCount: details?.holders_count != null ? Number(details.holders_count) : null,
    marketCapUsd: num(details?.stats?.market_cap_usd),
    fdvUsd: num(details?.stats?.fdv_usd),
    volume24hUsd: num(details?.stats?.volume_24h),
    priceChange1h: num(details?.stats?.price_change_1h),
    liquidityUsd: reserves.length ? Math.max(...reserves) : null,
    // Docs: an omitted requested window means zero trades in that window.
    volume1hUsd: num(w1h?.volume_usd) ?? 0,
    lastCandleDropPct,
  };
}

export interface OhlcvCandle {
  time: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
}

/** Recent 1m OHLCV candles from OpenSea, or [] when unavailable. */
export async function fetchTokenOhlcv(
  chainKey: string, token: string, apiKey: string, minutes = 30, timeoutMs = 8_000
): Promise<OhlcvCandle[]> {
  const start = new Date(Date.now() - minutes * 60_000).toISOString();
  const data = await getJson(
    `/api/v2/chain/${encodeURIComponent(openseaChainSlug(chainKey))}/token/${encodeURIComponent(token)}` +
    `/ohlcv?start_time=${encodeURIComponent(start)}&bucket_size=1m`,
    apiKey, timeoutMs
  );
  const candles = Array.isArray(data?.candles) ? data.candles : [];
  return candles.map((c: any) => ({
    time: num(c?.time) ?? num(c?.timestamp),
    open: num(c?.open), high: num(c?.high), low: num(c?.low),
    close: num(c?.close), volume: num(c?.volume),
  }));
}

/** Pure profit + risk decision. Reads nothing. */
export function assertTokenProfit(
  totals: QuoteUsdTotals,
  market: TokenMarketData,
  opts: TokenProfitOptions = {}
): TokenProfitVerdict {
  const reasons: string[] = [];
  const expectedProfitUsd =
    totals.receivedUsd != null && totals.sentUsd != null
      ? totals.receivedUsd - totals.sentUsd : null;
  const roiPct =
    expectedProfitUsd != null && totals.sentUsd != null && totals.sentUsd > 0
      ? expectedProfitUsd / totals.sentUsd * 100 : null;

  if (opts.rejectRiskStatus !== false && market.status &&
      ["WARNING", "SPAM", "LOW_LIQUIDITY"].includes(market.status.toUpperCase())) {
    reasons.push(`OpenSea token status is ${market.status}`);
  }
  if (opts.requireVerified && market.isVerified !== true) {
    reasons.push("token is not OpenSea-verified (or verification could not be read)");
  }
  if (opts.maxPriceImpactPct != null) {
    if (totals.priceImpactPct == null) reasons.push("quote price impact is unknown");
    else if (Math.abs(totals.priceImpactPct) > opts.maxPriceImpactPct) {
      reasons.push(`price impact ${totals.priceImpactPct}% exceeds cap ${opts.maxPriceImpactPct}%`);
    }
  }
  if (opts.minLiquidityUsd != null) {
    if (market.liquidityUsd == null) reasons.push("liquidity is unknown");
    else if (market.liquidityUsd < opts.minLiquidityUsd) {
      reasons.push(`liquidity $${market.liquidityUsd} is below $${opts.minLiquidityUsd}`);
    }
  }
  if (opts.minVolumeUsd != null && market.volume1hUsd < opts.minVolumeUsd) {
    reasons.push(`1h volume $${market.volume1hUsd} is below $${opts.minVolumeUsd}`);
  }
  if (opts.maxCandleDropPct != null && market.lastCandleDropPct != null &&
      market.lastCandleDropPct < -Math.abs(opts.maxCandleDropPct)) {
    reasons.push(`last 1m candle dropped ${market.lastCandleDropPct.toFixed(2)}%`);
  }
  if (opts.minProfitUsd != null) {
    if (expectedProfitUsd == null) reasons.push("expected profit is unknown (quote USD totals missing)");
    else if (expectedProfitUsd < opts.minProfitUsd) {
      reasons.push(`expected profit $${expectedProfitUsd.toFixed(2)} is below $${opts.minProfitUsd}`);
    }
  }
  if (opts.minRoiPct != null) {
    if (roiPct == null) reasons.push("expected ROI is unknown (quote USD totals missing)");
    else if (roiPct < opts.minRoiPct) {
      reasons.push(`expected ROI ${roiPct.toFixed(2)}% is below ${opts.minRoiPct}%`);
    }
  }
  return { ok: reasons.length === 0, reasons, expectedProfitUsd, roiPct };
}
