// Per-wallet mint-limit probing for the contracts `--hot` finds.
//
// The scanner ranks by activity, not by mintability: a contract with hundreds
// of minters can still be closed to the wallet that is about to send. Read the
// limit getters the contract actually exposes, then show the result in the
// ranking table and re-check it immediately before each broadcast.
//
// Nothing is inferred from a failed read. A getter that reverts, times out or
// is absent yields `unknown`, never `0` and never "unlimited" — an over-limit
// verdict is only returned when both the cap and the wallet's minted count
// were read successfully.

import { Interface, type JsonRpcProvider } from "ethers";
import { withRpcTimeout } from "./rpc-timeout";
import { swallow } from "./swallow";

export interface HotLimit {
  /** Compact form for the ranking table and the ready-to-send summary. */
  text: string;
  /** Full form with figures and the wallet address, used in warnings. */
  detail: string;
  /** Per-wallet cap, or null when no getter could be read. `0` means unlimited. */
  limit: number | null;
  unlimited: boolean;
  /** How many NFTs this wallet has already minted, or null when unreadable. */
  minted: number | null;
  /** `limit - minted`, floored at 0; null unless both sides were read. */
  remaining: number | null;
  /** True only when a real remaining allowance of 0 was read. */
  exhausted: boolean;
  /** Which getter supplied the cap: walletLimit | allowlistLimit | seadrop | unknown. */
  source: string;
}

export const UNKNOWN_HOT_LIMIT: HotLimit = {
  text: "unknown",
  detail: "no per-wallet limit could be read",
  limit: null,
  unlimited: false,
  minted: null,
  remaining: null,
  exhausted: false,
  source: "unknown",
};

// One interface for every getter we understand. Unsigned ints of any width are
// encoded in the same 32-byte word, so decoding a uint8/uint16/uint96 return as
// uint256 yields the same value — no ABI fetch (and no Etherscan call) is
// needed just to read a limit. `mintedBy` may return one or two words; decoding
// as one word gives the total either way.
const GETTERS = new Interface([
  "function walletLimit() view returns (uint256)",
  "function allowlistLimit() view returns (uint256)",
  "function maxPerWallet() view returns (uint256)",
  "function mintedBy(address) view returns (uint256)",
  "function numberMinted(address) view returns (uint256)",
]);

function asCount(value: any): number | null {
  if (value == null) return null;
  try {
    const raw = Array.isArray(value) ? value[0] : value;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch (e) {
    swallow(e, "hot-limits.ts:asCount");
    return null;
  }
}

export interface ProbeHotLimitOptions {
  /** SeaDrop's authoritative per-wallet cap, already read from the singleton. */
  seadropCap?: number | null;
  /** Per-read ceiling; each getter is bounded so one dead probe cannot stall a scan. */
  timeoutMs?: number;
}

/**
 * Read whatever per-wallet limit the contract exposes for `from`.
 *
 * The SeaDrop cap wins over a name-matched getter because it is authoritative;
 * `mintedBy` wins over ERC-721A's `numberMinted` for the same reason. A cap of
 * zero is treated as unlimited, which is how both SeaDrop and the common
 * `walletLimit()` convention express "no per-wallet cap".
 */
export async function probeHotLimit(
  address: string,
  provider: JsonRpcProvider,
  from: string | null,
  opts: ProbeHotLimitOptions = {}
): Promise<HotLimit> {
  const timeoutMs = opts.timeoutMs ?? 3000;
  const read = async (name: string, args: any[] = []): Promise<any | null> => {
    try {
      const data = GETTERS.encodeFunctionData(name, args);
      const raw = await withRpcTimeout(
        provider.call({ to: address, data }),
        timeoutMs,
        `${name}()`
      );
      return GETTERS.decodeFunctionResult(name, raw);
    } catch (e) {
      swallow(e, "hot-limits.ts:read");
      return null;
    }
  };

  const cap = opts.seadropCap ?? null;
  // Stop as soon as one cap and one minted count are in hand. Each extra
  // eth_call on a public node is a chance to hit a rate limit — which would
  // starve later rows' name() reads and turn their names into `unknown`.
  const reads: HotLimitReads = {};
  for (const name of ["walletLimit", "maxPerWallet", "allowlistLimit"] as const) {
    if (reads.walletLimit != null || reads.maxPerWallet != null || reads.allowlistLimit != null) break;
    reads[name] = asCount(await read(name));
  }
  if (from) {
    reads.mintedBy = asCount(await read("mintedBy", [from]));
    if (reads.mintedBy == null) reads.numberMinted = asCount(await read("numberMinted", [from]));
  }
  return deriveHotLimit(address, from, cap, reads);
}

/** Raw getter values shared by the direct probe and the batched hot-row read. */
export interface HotLimitReads {
  walletLimit?: number | null;
  maxPerWallet?: number | null;
  allowlistLimit?: number | null;
  mintedBy?: number | null;
  numberMinted?: number | null;
}

/** Turn already-read getter values into a limit verdict. Reads nothing. */
export function deriveHotLimit(
  address: string,
  from: string | null,
  cap: number | null,
  reads: HotLimitReads
): HotLimit {
  let limit: number | null = cap;
  let source = cap != null ? "seadrop" : "unknown";
  // SeaDrop's public-drop cap is authoritative. Only fall back to a
  // name-matched getter when there is no SeaDrop drop to read.
  if (cap == null) {
    for (const name of ["walletLimit", "maxPerWallet", "allowlistLimit"] as const) {
      const value = reads[name];
      if (value != null) {
        limit = value;
        source = name;
        break;
      }
    }
  }
  const minted = reads.mintedBy ?? reads.numberMinted ?? null;
  const unlimited = limit === 0;
  const remaining =
    limit != null && !unlimited && minted != null ? Math.max(0, limit - minted) : null;
  const exhausted = remaining != null && remaining < 1;

  let text: string;
  if (limit == null) text = from ? "limit unknown" : "cap ? · no wallet";
  else if (unlimited) text = "unlimited";
  else if (minted == null) text = `cap ${limit} · minted ?`;
  else text = exhausted ? `0/${limit} EXHAUSTED` : `${remaining}/${limit} left`;

  const who = from ? `${from.slice(0, 8)}…` : "no wallet loaded";
  const detail =
    limit == null
      ? `no per-wallet limit getter could be read for ${address}`
      : unlimited
        ? `unlimited per-wallet cap (${source}) on ${address}`
        : `${limit} max (${source}) on ${address}, ${minted ?? "unknown"} minted by ${who}, ` +
          `${remaining ?? "unknown"} left`;

  return { text, detail, limit, unlimited, minted, remaining, exhausted, source };
}
