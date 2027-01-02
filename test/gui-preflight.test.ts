// ── "Will these wallets be able to pay?" ────────────────────────────────────
//
// The card exists because the expensive mistake is not strategy, it is firing a
// fleet where some wallets cannot pay: on a per-wallet drop an unfunded wallet is
// not a retry, it is a token you never had.
//
// Every rule below is about not lying: an unknown price is stated as unknown, an
// unknown balance is a warning rather than a pass, and a stop is printed before
// the arithmetic it invalidates.

import { describe, expect, it } from "vitest";
import { PLANNING_GAS_PER_MINT, buildPreflight, toWire, type PreflightInput } from "../src/gui/preflight";

const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ETHER = 10n ** 18n;

function input(over: Partial<PreflightInput> = {}): PreflightInput {
  return {
    wallets: [{ address: A, balanceWei: ETHER }],
    mintsPerWallet: 1,
    priceWei: null,
    gasPerMint: PLANNING_GAS_PER_MINT,
    gasPriceWei: 1_000_000n, // 0.001 gwei — Ink's order of magnitude
    supplyLeft: 100,
    nativeSymbol: "ETH",
    chainName: "Ink",
    ...over,
  };
}

const text = (report: ReturnType<typeof buildPreflight>) => report.lines.map((l) => `${l.level}: ${l.text}`).join("\n");

describe("funding", () => {
  it("passes when every wallet can pay for its own mint", () => {
    const report = buildPreflight(input({ priceWei: 10n ** 12n }));
    expect(report.ready).toBe(true);
    expect(report.funded).toBe(1);
    expect(text(report)).toMatch(/All 1 wallet\(s\) can pay/);
  });

  it("stops when nobody can pay, and says so first", () => {
    const report = buildPreflight(
      input({ wallets: [{ address: A, balanceWei: 0n }, { address: B, balanceWei: 1n }], priceWei: 10n ** 12n })
    );
    expect(report.ready).toBe(false);
    expect(report.lines[0].level).toBe("stop");
    expect(report.underfunded).toEqual([A, B]);
    expect(text(report)).toMatch(/None of the 2 selected wallet\(s\)/);
  });

  it("warns — but still runs — when only some wallets are funded", () => {
    const report = buildPreflight(
      input({ wallets: [{ address: A, balanceWei: ETHER }, { address: B, balanceWei: 0n }], priceWei: 10n ** 12n })
    );
    expect(report.ready).toBe(true);
    expect(report.funded).toBe(1);
    expect(report.underfunded).toEqual([B]);
    expect(text(report)).toMatch(/1 of 2 wallet\(s\) are funded/);
    expect(text(report)).toMatch(/Underfunded: 0xbbbb…bbbb/);
  });

  it("treats an unreadable balance as unknown, never as funded", () => {
    const report = buildPreflight(input({ wallets: [{ address: A, balanceWei: null }], priceWei: 10n ** 12n }));
    expect(report.unknown).toEqual([A]);
    expect(text(report)).toMatch(/unknown is not a pass/i);
  });

  it("makes no funding claim at all when it cannot price the run", () => {
    // The card must not say "all wallets can pay" about a cost it just admitted it
    // does not know.
    const report = buildPreflight(input({ wallets: [{ address: A, balanceWei: ETHER }] }));
    expect(report.funded).toBe(0);
    expect(text(report)).toMatch(/no cost to compare/i);
    expect(text(report)).not.toMatch(/All 1 wallet/);
  });

  it("stops when there is no wallet at all", () => {
    const report = buildPreflight(input({ wallets: [] }));
    expect(report.ready).toBe(false);
    expect(report.lines[0].text).toMatch(/No wallet is loaded/);
  });
});

describe("price and gas", () => {
  it("says the price is unknown rather than inventing one", () => {
    // A challenge voucher carries the price and does not exist until the puzzle is
    // answered, so the card must price gas only and admit it.
    const report = buildPreflight(input());
    expect(text(report)).toMatch(/mint price is not known yet/i);
    expect(report.perWalletWei).toBeNull();
    expect(report.worstCaseWei).toBeNull();
  });

  it("prices the whole fleet when the price is known", () => {
    const report = buildPreflight(input({ priceWei: 220_000_000_000_000n }));
    // gas 200k × 0.001 gwei = 2e11, plus price 2.2e14
    expect(report.perWalletWei).toBe(220_200_000_000_000n);
    expect(report.worstCaseWei).toBe(report.perWalletWei);
    expect(text(report)).toMatch(/Worst case for the whole fleet/);
  });

  it("multiplies by the per-wallet goal", () => {
    const report = buildPreflight(input({ mintsPerWallet: 3, priceWei: 10n ** 15n }));
    expect(report.perWalletWei).toBe((200_000n * 1_000_000n + 10n ** 15n) * 3n);
  });

  it("warns when fee data could not be read, instead of pricing at zero", () => {
    const report = buildPreflight(input({ gasPriceWei: null }));
    expect(text(report)).toMatch(/cannot be priced/i);
    expect(report.perWalletWei).toBeNull();
  });

  it("notes that a per-wallet-capped drop will refuse a quantity above one", () => {
    const report = buildPreflight(input({ mintsPerWallet: 2 }));
    expect(text(report)).toMatch(/per-wallet-capped/);
  });
});

describe("supply", () => {
  it("stops before anything else when supply is gone", () => {
    const report = buildPreflight(input({ supplyLeft: 0 }));
    expect(report.ready).toBe(false);
    expect(report.lines.some((l) => l.level === "stop" && /supply is gone/.test(l.text))).toBe(true);
  });

  it("does not call an unknown supply a problem", () => {
    const report = buildPreflight(input({ supplyLeft: null }));
    expect(report.ready).toBe(true);
  });
});

describe("the wire shape", () => {
  it("carries wei as strings, so no transport has to understand BigInt", () => {
    const wire = toWire(buildPreflight(input({ priceWei: 5n * 10n ** 15n })));
    expect(typeof wire.perWalletWei).toBe("string");
    expect(typeof wire.worstCaseWei).toBe("string");
    expect(wire.ready).toBe(true);
    expect(JSON.parse(JSON.stringify(wire))).toEqual(wire);
  });

  it("keeps null when a number was never known", () => {
    const wire = toWire(buildPreflight(input()));
    expect(wire.perWalletWei).toBeNull();
    expect(wire.worstCaseWei).toBeNull();
  });
});
