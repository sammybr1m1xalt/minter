// ── Which getters can state a mint price ────────────────────────────────────
//
// Price detection used to be an eleven-name list (`mintPrice()`, `price()`,
// `cost()`, …). That list is a guess about OTHER people's naming, and it fails
// in exactly the case that matters: an unverified contract that calls its
// getter `pullPrice()`, `packPrice()`, `quoteOf(uint256,uint256)` or
// `entryFee()` has a real, readable price that the tool reported as unknown.
//
// Two things replace the guess:
//
//   1. When an ABI exists — supplied, discovered from the site manifest, or
//      fetched from the explorer — the price reader is DERIVED from the ABI
//      surface: view/pure, integer return, 0–2 integer inputs, and a name that
//      actually says price/cost/fee/quote/charge/payment. Nothing is
//      enumerated by hand.
//   2. When no ABI exists, the contract's own dispatch table is the surface
//      that is known to exist. A candidate whose selector is not dispatched is
//      skipped instead of being probed and reported as "no price", and the
//      name list below is only the seed — it is applied to names that the
//      dispatcher proved are installed.
//
// The scoring rule that matters most is the LIMIT guard. `MAX_MINT()` and
// `maxSupply` are integers returned by view getters, so a looser match reads a
// limit as a price (ScrapCage: MAX_MINT() = 50 got reported as
// 0.00000000000000005 ETH while the real price was priceOf(1) =
// 6470412003285672 wei). A "limit" word disqualifies a name UNLESS the name
// also contains a price word — which is what keeps `totalPrice(uint256)` (a
// genuine batch quote) while dropping `totalSupply()`.

import { id as keccakId } from "ethers";

export interface PriceReadCandidate {
  sig: string;
  selector: string;
  /** Readers that take the batch size: totalPrice(uint256), quoteOf(uint256,uint256). */
  takesAmount: boolean;
  /**
   * Readers that take the BUYER's address: priceOf(address), getPrice(address).
   *
   * These were probed with `1n` as the argument, which encodes 0x…0001 — an
   * address nobody controls, so a per-wallet price answered for the wrong wallet or
   * reverted. Mathglyphs on Ink prices by wallet (priceOf(address) = 0.00033 ETH)
   * and its report said "?" while the answer was one call away.
   */
  takesAddress: boolean;
  /** Lower is better. Used only for ordering; never as evidence. */
  score: number;
  /** `abi` = derived from a real ABI; `name-list` = seeded guess awaiting an answer. */
  source: "abi" | "name-list";
}

/** Words that mean "how much does it cost". */
const PRICE_WORD = /price|cost|fee|quote|charge|payment/i;

/** Words that mean "how many / how much is allowed" — never a price on their own. */
const LIMIT_WORD =
  /(max|min|limit|cap|count|total|supply|minted|remaining|left|paused|start|end|deadline|duration|interval|expiry|version|role|gas|balance|decimals|size|length|odds|weights|nonce)/i;

/** Rate/denominator getters are prices of a fee, not a mint price. */
const RATE_WORD = /bps|basis|percent|denominator|rate$/i;

/**
 * Rank a getter name as a price reader. Returns null when the name cannot be a
 * price at all, in which case the caller must not probe it.
 */
export function priceNameScore(name: string, inputs: number): number | null {
  const n = name.toLowerCase();
  if (RATE_WORD.test(n)) return null;
  if (!PRICE_WORD.test(n)) return null;
  // `totalPrice` survives this: a price word overrides a limit word.
  if (LIMIT_WORD.test(n) && !PRICE_WORD.test(n)) return null;
  // A (id, quantity) quote answers for the batch being priced, so it wins.
  if (inputs === 2) return 0;
  if (inputs === 1) return 1;
  if (/price/.test(n)) return 2;
  if (/cost/.test(n)) return 3;
  if (/fee/.test(n)) return 4;
  if (/quote/.test(n)) return 5;
  if (/charge|payment/.test(n)) return 6;
  return 7;
}

function candidate(sig: string, score: number, source: PriceReadCandidate["source"]): PriceReadCandidate {
  const args = sig.slice(sig.indexOf("(") + 1, sig.lastIndexOf(")")).trim();
  return {
    sig,
    selector: keccakId(sig).slice(0, 10),
    takesAmount: sig !== `${sig.split("(")[0]}()`,
    takesAddress: /^address(,|$)/i.test(args),
    score,
    source,
  };
}

/**
 * Seed names for the no-ABI path.
 *
 * Ordered, and every entry is individually plausible — a first-answer-wins probe
 * must never prefer `fee()` over `mintPrice()`. The list is deliberately longer
 * than the old eleven because a wrong name costs one reverted eth_call, while a
 * missing name costs a payable call planned at msg.value = 0.
 */
const SEED_SIGNATURES: Array<[string, number]> = [
  ["quoteOf(uint256,uint256)", 0],
  ["totalPrice(uint256)", 0],
  ["priceFor(uint256)", 0],
  ["quoteFor(uint256,uint256)", 0],
  ["mintPrice()", 2],
  ["mintPriceFor(uint256)", 2],
  ["pricePerToken()", 2],
  ["tokenPrice()", 2],
  ["unitPrice()", 2],
  ["publicSalePrice()", 2],
  ["publicPrice()", 2],
  ["salePrice()", 2],
  ["packPrice()", 2],
  ["pullPrice()", 2],
  ["entryPrice()", 2],
  ["currentPrice()", 2],
  ["getPrice()", 2],
  ["getMintPrice()", 2],
  ["price()", 2],
  ["priceOf(uint256)", 2],
  // Per-wallet pricing: the answer depends on who is asking.
  ["priceOf(address)", 2],
  ["getPrice(address)", 2],
  ["mintPriceFor(address)", 2],
  ["priceFor(address)", 2],
  ["quoteFor(address)", 1],
  ["mintCost()", 3],
  ["costToMint()", 3],
  ["costOf(uint256)", 3],
  ["cost()", 3],
  ["PRICE()", 2],
  ["mintFee()", 4],
  ["entryFee()", 4],
  ["fee()", 4],
  ["allowlistPrice()", 2],
  ["mintPricePerToken()", 2],
];

/** The seed list, as probe candidates. Exported for reports and tests. */
export const SEED_PRICE_READERS: PriceReadCandidate[] = SEED_SIGNATURES.map(([sig, score]) =>
  candidate(sig, score, "name-list")
);

/**
 * Derive price readers from a real ABI.
 *
 * Requires: function, view/pure, integer return type, at most two integer
 * inputs, and a name that says price. ABI order is preserved within a score so
 * the answer is stable across runs.
 */
export function priceReadersFromAbi(abi: any[]): PriceReadCandidate[] {
  if (!Array.isArray(abi) || !abi.length) return [];
  const out: Array<PriceReadCandidate & { order: number }> = [];
  let order = 0;
  for (const f of abi) {
    order++;
    if (!f || f.type !== "function" || typeof f.name !== "string") continue;
    const mut = f.stateMutability ?? (f.constant ? "view" : f.payable ? "payable" : "nonpayable");
    if (mut !== "view" && mut !== "pure") continue;
    const inputs = Array.isArray(f.inputs) ? f.inputs : [];
    if (inputs.length > 2) continue;
    // A price that depends on the buyer is a real reader; requiring integer inputs
    // dropped priceOf(address) from every ABI-derived list.
    if (!inputs.every((i: any) => /^u?int/.test(i?.type ?? "") || (i?.type === "address" && inputs.length === 1))) continue;
    const outputs = Array.isArray(f.outputs) ? f.outputs : [];
    if (outputs.length !== 1 || !/^u?int/.test(outputs[0]?.type ?? "")) continue;
    const score = priceNameScore(f.name, inputs.length);
    if (score === null) continue;
    const sig = `${f.name}(${inputs.map((i: any) => i.type).join(",")})`;
    out.push({ ...candidate(sig, score, "abi"), order });
  }
  out.sort((a, b) => a.score - b.score || a.order - b.order);
  return out.map(({ order: _o, ...c }) => c);
}

/**
 * The probe order for a contract.
 *
 * ABI-derived readers come first — they are the contract's own published
 * surface — then the seed list, de-duplicated by selector. When the dispatch
 * table is known, every candidate outside it is dropped: probing a selector the
 * implementation never installed can only produce a phantom answer or a
 * confusing revert.
 */
export function priceReadCandidates(opts: {
  abi?: any[] | null;
  dispatched?: Set<string> | null;
} = {}): PriceReadCandidate[] {
  const derived = priceReadersFromAbi(opts.abi ?? []);
  const seen = new Set<string>();
  const ordered: PriceReadCandidate[] = [];
  for (const c of [...derived, ...SEED_PRICE_READERS]) {
    const key = c.selector.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(c);
  }
  const dispatched = opts.dispatched && opts.dispatched.size ? opts.dispatched : null;
  if (!dispatched) return ordered;
  const gated = ordered.filter((c) => dispatched.has(c.selector.toLowerCase()));
  // An empty intersection is not evidence that no reader exists: the dispatch
  // table may be partial (a selector report that failed half way). Fall back to
  // the full order rather than declaring the price unknowable.
  return gated.length ? gated : ordered;
}
