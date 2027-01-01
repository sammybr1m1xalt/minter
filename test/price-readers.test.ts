import { describe, expect, it } from "vitest";
import { Interface, id as keccakId } from "ethers";
import {
  SEED_PRICE_READERS,
  priceNameScore,
  priceReadCandidates,
  priceReadersFromAbi,
} from "../src/price-readers";
import { detectPrice } from "../src/mint-generic";

const sel = (sig: string) => keccakId(sig).slice(0, 10);

const fn = (name: string, inputs: number[] = [], outputs = ["uint256"], stateMutability = "view") => ({
  type: "function",
  name,
  stateMutability,
  inputs: inputs.map((_, i) => ({ name: `a${i}`, type: "uint256" })),
  outputs: outputs.map((type) => ({ name: "", type })),
});

describe("priceNameScore", () => {
  it("rejects limit getters unless the name also says price", () => {
    expect(priceNameScore("maxSupply", 0)).toBeNull();
    expect(priceNameScore("MAX_MINT", 0)).toBeNull();
    expect(priceNameScore("totalSupply", 0)).toBeNull();
    // The bug this guards: the old LIMIT regex threw away the batch quote.
    expect(priceNameScore("totalPrice", 1)).not.toBeNull();
  });

  it("rejects rate getters and names with no price word", () => {
    expect(priceNameScore("feeBps", 0)).toBeNull();
    expect(priceNameScore("owner", 0)).toBeNull();
    expect(priceNameScore("balanceOf", 1)).toBeNull();
  });

  it("ranks a batch quote above a per-unit reader", () => {
    const batch = priceNameScore("quoteOf", 2)!;
    const unit = priceNameScore("price", 0)!;
    expect(batch).toBeLessThan(unit);
  });
});

describe("priceReadersFromAbi", () => {
  it("derives a reader the hand-maintained list never had", () => {
    const abi = [fn("grabCost"), fn("maxSupply"), fn("feeBps")];
    const got = priceReadersFromAbi(abi).map((c) => c.sig);
    expect(got).toContain("grabCost()");
    expect(got).not.toContain("maxSupply()");
    expect(got).not.toContain("feeBps()");
    expect(SEED_PRICE_READERS.map((c) => c.sig)).not.toContain("grabCost()");
  });

  it("ignores non-view functions and non-integer returns", () => {
    const abi = [
      fn("setPrice", [0], [], "nonpayable"),
      fn("priceName", [], ["string"]),
      fn("quoteOf", [0, 0]),
    ];
    const got = priceReadersFromAbi(abi).map((c) => c.sig);
    expect(got).toEqual(["quoteOf(uint256,uint256)"]);
  });

  it("drops getters with more than two inputs, and address args beyond a single one", () => {
    const abi = [
      fn("quoteFor", [0, 0, 0]),
      // priceOf(address) is a real mint price that depends on the buyer: Mathglyphs
      // on Ink answers 0.00033 ETH for this wallet and the report said "?" while the
      // answer was one call away. A single address argument is kept, and marked so it
      // is called with the buyer rather than with 0x…0001.
      { type: "function", name: "priceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
      fn("priceOf", [0]),
      // An address mixed into a multi-argument quote is still not a reader we can
      // fill: nothing tells us which argument is the buyer.
      { type: "function", name: "priceOf", stateMutability: "view", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "uint256" }] },
    ];
    const readers = priceReadersFromAbi(abi);
    expect(readers.map((c) => c.sig)).toEqual(["priceOf(address)", "priceOf(uint256)"]);
    expect(readers.find((c) => c.sig === "priceOf(address)")?.takesAddress).toBe(true);
    expect(readers.find((c) => c.sig === "priceOf(uint256)")?.takesAddress).toBe(false);
  });
});

describe("priceReadCandidates", () => {
  it("puts ABI-derived readers first and de-duplicates by selector", () => {
    const ordered = priceReadCandidates({ abi: [fn("pullPrice")] });
    expect(ordered[0].sig).toBe("pullPrice()");
    const selectors = ordered.map((c) => c.selector);
    expect(new Set(selectors).size).toBe(selectors.length);
    // mintPrice() is in the seed list AND absent from the ABI, so it still probes.
    expect(ordered.map((c) => c.sig)).toContain("mintPrice()");
  });

  it("filters to the dispatch table when one is known", () => {
    const dispatched = new Set([sel("pullPrice()")]);
    const ordered = priceReadCandidates({ dispatched });
    expect(ordered.map((c) => c.sig)).toEqual(["pullPrice()"]);
  });

  it("falls back to the full order when the dispatch table intersects nothing", () => {
    const dispatched = new Set([sel("setApprovalForAll(address,bool)")]);
    const ordered = priceReadCandidates({ dispatched });
    expect(ordered.length).toBe(SEED_PRICE_READERS.length);
  });
});

const fakeProvider = (
  answers: Record<string, bigint>,
  log?: string[]
): { call: (tx: { to: string; data: string }) => Promise<string> } => ({
  call: async ({ data }) => {
    log?.push(data.slice(0, 10));
    const sig = Object.keys(answers).find((k) => sel(k) === data.slice(0, 10));
    if (!sig) throw new Error("execution reverted");
    const name = sig.split("(")[0];
    const iface = new Interface([`function ${sig} view returns (uint256)`]);
    return iface.encodeFunctionResult(name, [answers[sig]]);
  },
});

const TX = "0x2291D812Ed5C2bc1120add9174d0BBE42Ae8E833";

describe("detectPrice", () => {
  it("reads a price from an ABI-only getter that the seed list does not know", async () => {
    const provider = fakeProvider({ "grabCost()": 7n });
    const got = await detectPrice(TX, provider as any, 3n, { abi: [fn("grabCost")] });
    expect(got).toEqual({ price: 21n, reader: "grabCost()", source: "abi" });
  });

  it("scales a zero-arg reader by the quantity but not a two-arg quote", async () => {
    const unit = await detectPrice(TX, fakeProvider({ "price()": 5n }) as any, 4n);
    expect(unit?.price).toBe(20n);

    const quote = await detectPrice(
      TX,
      fakeProvider({ "quoteOf(uint256,uint256)": 33n }) as any,
      4n
    );
    expect(quote?.price).toBe(33n);
  });

  it("never probes a selector outside the dispatch table", async () => {
    const probed: string[] = [];
    const provider = fakeProvider({ "pullPrice()": 9n }, probed);
    const got = await detectPrice(TX, provider as any, 1n, {
      dispatched: new Set([sel("pullPrice()")]),
    });
    expect(got?.price).toBe(9n);
    expect(probed).toEqual([sel("pullPrice()")]);
  });

  it("returns null — not zero — when nothing answers", async () => {
    const got = await detectPrice(TX, fakeProvider({}) as any, 1n);
    expect(got).toBeNull();
  });

  it("skips a reader that reverts and keeps going", async () => {
    const provider = fakeProvider({ "mintCost()": 4n });
    const got = await detectPrice(TX, provider as any, 1n);
    expect(got?.reader).toBe("mintCost()");
  });
});
