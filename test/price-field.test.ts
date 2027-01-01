import { describe, expect, it } from "vitest";
import { parseGqlPriceToWei, parsePriceField, parsePriceToWei } from "../src/opensea-gql.js";

// parsePriceField had no coverage at all. The nested branch read every scalar
// through the wei parser, so a whole-ETH `{ token: { unit: 1 } }` came back as
// 1 wei — the exact "silent 1 wei" failure parseGqlPriceToWei was written for,
// still alive one call away from where it was fixed.

describe("parsePriceField — nested unit", () => {
  it("reads a whole-number nested unit as ETH, not wei", () => {
    expect(parsePriceField({ token: { unit: 1 } })).toBe(10n ** 18n);
    expect(parsePriceField({ unit: 2 })).toBe(2n * 10n ** 18n);
  });

  it("still reads a fractional nested unit as ETH", () => {
    expect(parsePriceField({ token: { unit: 0.0056 } })).toBe(5_600_000_000_000_000n);
    expect(parsePriceField({ unit: 0.5 })).toBe(5n * 10n ** 17n);
  });

  it("agrees with the GQL parser on the same value", () => {
    for (const unit of [1, 0.5, 0.0056, 3]) {
      expect(parsePriceField({ token: { unit } })).toBe(parseGqlPriceToWei(unit));
    }
  });

  it("keeps the wei reading for integer strings in a nested object", () => {
    expect(parsePriceField({ value: "5600000000000000" })).toBe(5_600_000_000_000_000n);
  });

  it("passes scalars through unchanged", () => {
    expect(parsePriceField(0.0056)).toBe(5_600_000_000_000_000n);
    expect(parsePriceField("5600000000000000")).toBe(5_600_000_000_000_000n);
    expect(parsePriceField(null)).toBe(0n);
    expect(parsePriceField(undefined)).toBe(0n);
  });

  it("a paid price never collapses to something a 0-wei guard would accept", () => {
    // The failure this guards: a 1 ETH drop reading as 1 wei passes "price <= max".
    const wei = parsePriceField({ token: { unit: 1 } });
    expect(wei > 1_000_000_000_000_000n).toBe(true);
    expect(wei).toBe(parsePriceToWei("1.0")); // decimal string → the ETH reading
    expect(wei).not.toBe(parsePriceToWei("1")); // bare integer string → wei, 1 wei
  });
});

describe("parseGqlPriceToWei", () => {
  it("scales numbers and integer strings as ETH", () => {
    expect(parseGqlPriceToWei(1)).toBe(10n ** 18n);
    expect(parseGqlPriceToWei("1")).toBe(10n ** 18n);
    expect(parseGqlPriceToWei("0.0056")).toBe(5_600_000_000_000_000n);
    expect(parseGqlPriceToWei(0)).toBe(0n);
    expect(parseGqlPriceToWei(null)).toBe(0n);
  });
});
