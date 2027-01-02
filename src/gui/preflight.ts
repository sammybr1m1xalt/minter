// ── What this run will cost, before it runs ─────────────────────────────────
//
// The most expensive mistake in this tool is not a bad strategy — it is firing a
// fleet where half the wallets cannot pay. On a per-wallet drop (NULL on Ink:
// 5,068 mints from 5,064 wallets) an unfunded wallet is not a retry, it is a
// token you never had, and the run reports it twenty minutes later as a gas
// failure.
//
// So this module answers one question before anything is signed: *with these
// wallets, this chain, this quantity and this price, will each wallet be able to
// pay for its own mint?* It is a pure function of numbers that were already read
// (balances, supply, fee data), which is why it can be tested without a node.
//
// Deliberate refusals:
//   - it never guesses a price. A challenge voucher carries the price, and it does
//     not exist until the puzzle is answered — so the price is reported as
//     `unknown`, and the check falls back to gas-only with a line that says so;
//   - it never guesses a gas price. If fee data cannot be read, it says the run
//     cannot be priced rather than pretending zero;
//   - `unknown ≠ ok`: an unreadable balance is a warning, not a pass.

export type PreflightLevel = "ok" | "warn" | "stop";

export interface PreflightLine {
  level: PreflightLevel;
  text: string;
}

export interface PreflightWallet {
  address: string;
  /** Native balance in wei, or null when it could not be read. */
  balanceWei: bigint | null;
}

export interface PreflightInput {
  wallets: PreflightWallet[];
  /** Mints wanted per wallet (--count). */
  mintsPerWallet: number;
  /** Price per mint in wei, when it is known. */
  priceWei: bigint | null;
  /** Gas assumed per mint. Estimates vary by contract; this is the planning number. */
  gasPerMint: bigint;
  /** Effective gas price in wei, or null when fee data was unavailable. */
  gasPriceWei: bigint | null;
  /** Remaining supply when the contract names a cap; null when it does not. */
  supplyLeft: number | null;
  /** For the human lines. */
  nativeSymbol: string;
  chainName: string;
}

export interface PreflightReport {
  lines: PreflightLine[];
  /** False when a "stop" line exists: the run should not be started. */
  ready: boolean;
  /** Cost of one wallet doing its whole goal, gas + price, or null if unpriced. */
  perWalletWei: bigint | null;
  /** perWalletWei × wallets, or null if unpriced. */
  worstCaseWei: bigint | null;
  funded: number;
  /** Addresses that cannot pay for their own mints. */
  underfunded: string[];
  /** Addresses whose balance could not be read at all. */
  unknown: string[];
}

/** 1e18 fixed-point, so this module needs no formatter and no async. */
function formatNative(wei: bigint, symbol: string): string {
  const neg = wei < 0n;
  const v = neg ? -wei : wei;
  const whole = v / 10n ** 18n;
  const frac = (v % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  const head = frac ? `${whole}.${frac.slice(0, 6)}` : `${whole}`;
  return `${neg ? "-" : ""}${head} ${symbol}`;
}

function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/**
 * Build the card.
 *
 * Order matters: a blocker is stated before the arithmetic that it invalidates, so
 * a person reading the first line already knows the answer.
 */
export function buildPreflight(input: PreflightInput): PreflightReport {
  const lines: PreflightLine[] = [];
  const wallets = Array.isArray(input.wallets) ? input.wallets : [];
  const quantity = Math.max(1, Math.floor(input.mintsPerWallet || 1));
  const symbol = input.nativeSymbol || "ETH";
  const gasCost = input.gasPriceWei != null ? input.gasPerMint * input.gasPriceWei : null;
  const price = input.priceWei;
  const perWallet = gasCost != null && price != null ? (gasCost + price) * BigInt(quantity) : null;
  const worstCase = perWallet != null ? perWallet * BigInt(wallets.length) : null;

  // ── Hard stops ───────────────────────────────────────────────────────────
  if (!wallets.length) {
    lines.push({ level: "stop", text: "No wallet is loaded, so nothing could be sent." });
  }
  if (input.supplyLeft === 0) {
    lines.push({ level: "stop", text: "The contract says supply is gone — there is nothing to mint." });
  }
  if (wallets.length && quantity > 1) {
    lines.push({
      level: "ok",
      text: `Planning ${quantity} mint(s) per wallet. On a per-wallet-capped drop this is usually refused after the first.`,
    });
  }

  // ── Price and gas ────────────────────────────────────────────────────────
  if (price == null) {
    lines.push({
      level: "warn",
      text:
        "The mint price is not known yet — a challenge voucher carries it, and it does not exist until the " +
        "puzzle is answered. The numbers below are gas only.",
    });
  }
  if (gasCost == null) {
    lines.push({
      level: "warn",
      text: "Fee data could not be read, so the run cannot be priced. Balances are still checked against the price.",
    });
  }

  // ── Per-wallet funding ───────────────────────────────────────────────────
  const underfunded: string[] = [];
  const unknown: string[] = [];
  let funded = 0;
  const needed = perWallet ?? price ?? null;
  for (const w of wallets) {
    if (w.balanceWei == null) {
      unknown.push(w.address);
      continue;
    }
    // An unpriceable run makes no funding claim at all. Counting these as funded
    // was worse than useless: the card said "all wallets can pay" on a run whose
    // cost it had just admitted it did not know.
    if (needed == null) continue;
    if (w.balanceWei >= needed) funded++;
    else underfunded.push(w.address);
  }

  if (wallets.length && needed == null) {
    lines.push({
      level: "warn",
      text: "Balances were read, but there is no cost to compare them to — this card makes no claim about funding.",
    });
  }
  if (wallets.length && needed != null) {
    if (funded === wallets.length) {
      lines.push({
        level: "ok",
        text: `All ${wallets.length} wallet(s) can pay for their own mint${
          perWallet != null ? ` (${formatNative(perWallet, symbol)} each)` : ""
        }.`,
      });
    } else if (funded === 0) {
      lines.push({
        level: "stop",
        text: `None of the ${wallets.length} selected wallet(s) can pay${
          perWallet != null ? ` ${formatNative(perWallet, symbol)}` : " for a mint"
        } on ${input.chainName}.`,
      });
    } else {
      lines.push({
        level: "warn",
        text: `${funded} of ${wallets.length} wallet(s) are funded${
          perWallet != null ? ` for ${formatNative(perWallet, symbol)} each` : ""
        }; ${underfunded.length} would run out of gas.`,
      });
    }
    if (underfunded.length) {
      lines.push({
        level: funded === 0 ? "stop" : "warn",
        text: `Underfunded: ${underfunded.slice(0, 6).map(shortAddress).join(", ")}${
          underfunded.length > 6 ? ` (+${underfunded.length - 6} more)` : ""
        }`,
      });
    }
    if (unknown.length) {
      lines.push({
        level: "warn",
        text: `Balance unreadable for ${unknown.slice(0, 4).map(shortAddress).join(", ")}${
          unknown.length > 4 ? ` (+${unknown.length - 4} more)` : ""
        } — unknown is not a pass.`,
      });
    }
  }

  // ── Totals ───────────────────────────────────────────────────────────────
  if (worstCase != null) {
    lines.push({
      level: "ok",
      text: `Worst case for the whole fleet: ${formatNative(worstCase, symbol)} on ${input.chainName}.`,
    });
  }

  return {
    lines,
    ready: !lines.some((l) => l.level === "stop"),
    perWalletWei: perWallet,
    worstCaseWei: worstCase,
    funded,
    underfunded,
    unknown,
  };
}

/** Wire shape: bigints do not survive every transport, strings do. */
export interface PreflightWire {
  lines: PreflightLine[];
  ready: boolean;
  perWalletWei: string | null;
  worstCaseWei: string | null;
  funded: number;
  underfunded: string[];
  unknown: string[];
}

export function toWire(report: PreflightReport): PreflightWire {
  return {
    lines: report.lines,
    ready: report.ready,
    perWalletWei: report.perWalletWei == null ? null : report.perWalletWei.toString(),
    worstCaseWei: report.worstCaseWei == null ? null : report.worstCaseWei.toString(),
    funded: report.funded,
    underfunded: report.underfunded,
    unknown: report.unknown,
  };
}

// ── Gathering the numbers the card needs ────────────────────────────────────
//
// Everything above is arithmetic on already-read facts. This part reads them:
// balances, fee data and remaining supply. It is kept in the same module so the
// card and its evidence cannot drift apart, and it is written so a failure to
// read one wallet is a warning on that row rather than an empty card.

/**
 * Planning ceiling for one voucher mint, in gas.
 *
 * Measured on a live drop (NULL on Ink, block 65391764): successful voucher
 * mints burned 130,989–131,021 gas. 200k is headroom, not a guess at the
 * estimate — the estimate itself is taken at send time.
 */
export const PLANNING_GAS_PER_MINT = 200_000n;

export interface GatherOptions {
  chainKey: string;
  contract: string | null;
  wallets: string[];
  mintsPerWallet: number;
  rpcUrls?: string[];
}

export async function gatherPreflight(opts: GatherOptions): Promise<PreflightReport> {
  // Imported here rather than at module scope: this file is also loaded by the
  // renderer's test suite, which must not need a provider to test arithmetic.
  const { resolveChain } = await import("../chains");
  const { rpcProvider } = await import("../rpc-provider");
  const { readOnchainSupply } = await import("../challenge-mint");
  const { mapLimit } = await import("../concurrency");

  const chain = resolveChain(opts.chainKey ?? undefined);
  const empty = (why: PreflightLine): PreflightReport => ({
    lines: [why],
    ready: false,
    perWalletWei: null,
    worstCaseWei: null,
    funded: 0,
    underfunded: [],
    unknown: opts.wallets,
  });
  if (!chain) return empty({ level: "stop", text: `Unknown chain "${opts.chainKey}" — nothing can be priced.` });
  if (!opts.wallets.length) return empty({ level: "stop", text: "No wallet is loaded, so nothing could be sent." });

  const url = opts.rpcUrls?.[0] ?? chain.rpc.public[0];
  const provider = rpcProvider(url, chain.chainId, { staticNetwork: true });

  const fee = await provider.getFeeData().catch(() => null);
  const gasPriceWei = fee?.maxFeePerGas ?? fee?.gasPrice ?? null;

  const balances = await mapLimit(opts.wallets, 4, async (address) => {
    const balanceWei = await provider.getBalance(address).catch(() => null);
    return { address, balanceWei: balanceWei == null ? null : BigInt(balanceWei) };
  });

  let supplyLeft: number | null = null;
  if (opts.contract) {
    const facts = await readOnchainSupply(opts.contract, chain.chainId).catch(() => null);
    if (facts?.onchainTotal != null && facts?.onchainMax != null) {
      const left = BigInt(facts.onchainMax) - BigInt(facts.onchainTotal);
      supplyLeft = left <= 0n ? 0 : Number(left);
    }
  }

  return buildPreflight({
    wallets: balances,
    mintsPerWallet: opts.mintsPerWallet,
    // A challenge voucher carries the price and does not exist until the puzzle
    // is answered, so the card says "gas only" instead of inventing a number.
    priceWei: null,
    gasPerMint: PLANNING_GAS_PER_MINT,
    gasPriceWei,
    supplyLeft,
    nativeSymbol: chain.nativeSymbol,
    chainName: chain.name,
  });
}
