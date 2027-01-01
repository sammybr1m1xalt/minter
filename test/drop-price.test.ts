import { describe, expect, it } from "vitest";
import { dropPriceWei } from "../src/fcfs-drops.js";

// Two surfaces state a drop price in two units: GQL `price.token.unit` is ETH,
// REST `price`/`mintPrice` is a wei decimal string. Both went through the wei
// parser, so unit: 1 (one ETH) came back as 1 wei and passed every guard.

describe("dropPriceWei", () => {
  it("reads a whole-ETH GQL unit as ETH", () => {
    expect(dropPriceWei({ price: { token: { unit: 1 } } })).toEqual({ known: true, wei: 10n ** 18n });
  });

  it("reads a fractional GQL unit as ETH", () => {
    expect(dropPriceWei({ price: { token: { unit: 0.0056 } } })).toEqual({
      known: true,
      wei: 5_600_000_000_000_000n,
    });
  });

  it("reads a REST decimal string as wei", () => {
    expect(dropPriceWei({ price: "5600000000000000" })).toEqual({
      known: true,
      wei: 5_600_000_000_000_000n,
    });
    expect(dropPriceWei({ mintPrice: "1000000000000000000" })).toEqual({
      known: true,
      wei: 10n ** 18n,
    });
  });

  it("reports a genuine free stage as 0, not unknown", () => {
    expect(dropPriceWei({ price: "0" })).toEqual({ known: true, wei: 0n });
    expect(dropPriceWei({ price: { token: { unit: 0 } } })).toEqual({ known: true, wei: 0n });
  });

  it("reports an absent price as unknown", () => {
    expect(dropPriceWei({})).toEqual({ known: false, wei: 0n });
    expect(dropPriceWei({ price: null })).toEqual({ known: false, wei: 0n });
    expect(dropPriceWei({ price: { token: {} } })).toEqual({ known: false, wei: 0n });
  });
});
