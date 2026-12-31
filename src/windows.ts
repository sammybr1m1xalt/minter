// ── The one list of `--window` values ───────────────────────────────────────
//
// This table was copied into five modules — hot-cli, token-hot, token-ape,
// volume-sweep and lp-inspect — and by the time anyone asked for `45m` the copies
// had already drifted: the four scanners had `30m`, lp-inspect did not, and the
// window's dropdown (`f.window()` in gui/actions.ts) had neither `30m` nor `45m`.
// A user typing `--window 45m` got "Use 5m, 15m, 30m, 1h, …" from one feature and a
// refusal from another.
//
// So: one table, imported everywhere, and one parser whose refusal lists exactly
// what it accepts. Adding a window is now a one-line edit that reaches every
// feature, both menus and the GUI's select at once.
//
// What is NOT this table: `ACTIVITY_WINDOWS` below. Those are OpenSea's own
// activity buckets, which come back in its token payloads — they are the API's
// vocabulary, not ours, and inventing `45m` there would ask for a bucket that does
// not exist (OpenSea documents a missing one as zero trades, which would be a lie
// rather than a gap).

/** Every window a `--window` flag accepts, in seconds. */
export const WINDOW_SECONDS: Record<string, number> = {
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "45m": 2700,
  "1h": 3600,
  "4h": 14400,
  "6h": 21600,
  "12h": 43200,
  "24h": 86400,
};

/** The same list, spelled the way a refusal lists it. */
export const WINDOW_LIST = Object.keys(WINDOW_SECONDS).join(", ");

/** Seconds for a window the caller already validated. */
export function windowSeconds(window: string): number {
  return WINDOW_SECONDS[window];
}

export function isWindow(value: string): boolean {
  return Object.prototype.hasOwnProperty.call(WINDOW_SECONDS, value);
}

/**
 * Validate a `--window` value, or throw the message that says what would work.
 *
 * `flag` exists so a caller that reads the value from somewhere else — the sweep's
 * repeated windows, a select in the window — can still name the thing the operator
 * typed rather than a flag they never used.
 */
export function parseWindow(raw: string, flag = "--window"): string {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!isWindow(value)) throw new Error(`Unknown ${flag} "${raw}". Use ${WINDOW_LIST}.`);
  return value;
}

/**
 * OpenSea's activity buckets — its vocabulary, not ours. Never extended here.
 *
 * Kept beside the table above on purpose: two lists that look alike and must not
 * converge, so the difference is stated once instead of being rediscovered by
 * whoever next adds a window.
 */
export const ACTIVITY_WINDOWS = ["5m", "1h", "4h", "24h"] as const;
export type ActivityWindow = (typeof ACTIVITY_WINDOWS)[number];
