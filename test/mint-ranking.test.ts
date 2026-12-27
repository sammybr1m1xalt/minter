// Ranking + payable-probe tests.
//
// Two failures measured on PressINK (0x37c3F265… on Ink mainnet):
//   * `mint(uint256)` — a payable call that succeeds at 0.00063 ETH — was reported
//     UNKNOWN because the probe spent from an empty wallet (OutOfFunds carries no
//     revert data), and
//   * it ranked #4, below `claim(uint256[])`, purely because GATED sorted above
//     UNKNOWN regardless of whether the selector exists.
import { describe, expect, it, vi } from "vitest";
import { rankMintReports, decodeRevertWithAbi, type SelectorReport } from "../src/mint-inspect";
import { probeAbiCandidate, readPaymentFromRevert, synthFromAbi } from "../src/abi-mint";

const report = (over: Partial<SelectorReport>): SelectorReport => ({
  rank: 0,
  selector: "0x00000000",
  signature: "fn()",
  cls: "public-shaped",
  status: "ACTIVE",
  stage: "LIVE",
  opens: "",
  detail: "",
  price: "0.00063",
  priceWei: 630000000000000n,
  limits: "",
  limitExceeded: false,
  walletLimit: null,
  allowlistLimit: null,
  mintedTotal: null,
  mintedAllowlist: null,
  exists: true,
  buildable: true,
  fromAbi: true,
  inRuntime: true,
  candidate: {
    name: "mint", signature: "mint(uint256)", selector: "0xa0712d68",
    inputs: [{ name: "quantity", type: "uint256" }], stateMutability: "payable", payable: true,
  },
  mintSelector: null,
  ...over,
});

describe("rankMintReports", () => {
  it("puts a live runtime selector above a gated one, and renumbers from 1", () => {
    const live = report({ selector: "0xa0712d68", status: "ACTIVE" });
    const gated = report({
      selector: "0x6ba4c138", status: "GATED",
      candidate: {
        name: "claim", signature: "claim(uint256[])", selector: "0x6ba4c138",
        inputs: [{ name: "ids", type: "uint256[]" }], stateMutability: "nonpayable", payable: false,
      },
    });
    const list = [gated, live];
    rankMintReports(list);
    expect(list.map((r) => r.selector)).toEqual(["0xa0712d68", "0x6ba4c138"]);
    expect(list.map((r) => r.rank)).toEqual([1, 2]);
  });

  it("prefers selectors that exist in the runtime over catalog guesses with a better label", () => {
    const catalogActive = report({
      selector: "0x11111111", status: "ACTIVE", fromAbi: false, inRuntime: false,
    });
    const abiGated = report({ selector: "0xb2f55557", status: "GATED", fromAbi: true, inRuntime: true });
    const list = [catalogActive, abiGated];
    rankMintReports(list);
    // Provenance outranks status: the runtime selector is ranked first.
    expect(list[0].selector).toBe("0xb2f55557");
  });

  it("breaks ties toward payable, then the shorter signature", () => {
    const paid2 = report({ selector: "0xb2f55557", candidate: { ...report({}).candidate, payable: true, inputs: [{ name: "a", type: "uint256" }, { name: "b", type: "uint256" }] } });
    const free1 = report({ selector: "0x6ba4c138", candidate: { ...report({}).candidate, payable: false, inputs: [{ name: "a", type: "uint256" }] } });
    const list = [free1, paid2];
    rankMintReports(list);
    expect(list[0].selector).toBe("0xb2f55557");
  });
});

describe("probeAbiCandidate balance override", () => {
  const candidate = report({}).candidate;

  it("simulates a payable call from a wallet that would fail OutOfFunds", async () => {
    // Plain call behaves like an empty-wallet node: no revert data at all.
    const provider = {
      call: vi.fn(async () => { throw Object.assign(new Error("EVM error: OutOfFunds"), { shortMessage: "EVM error: OutOfFunds" }); }),
      send: vi.fn(async () => "0x" + "00".repeat(32)),
    };
    const res = await probeAbiCandidate(
      "0x37c3F265AF800D9459D5659d8ff0d0c7C4784A53",
      provider as any, candidate, [1n], "0x" + "cd".repeat(20), 630000000000000n
    );
    expect(provider.send).toHaveBeenCalled();
    expect(res.wouldSucceed).toBe(true);
    expect(provider.call).not.toHaveBeenCalled();
  });

  it("falls back to the plain call when the node rejects state overrides", async () => {
    const provider = {
      call: vi.fn(async () => "0x"),
      send: vi.fn(async () => { throw new Error("state override not supported"); }),
    };
    const res = await probeAbiCandidate(
      "0x37c3F265AF800D9459D5659d8ff0d0c7C4784A53",
      provider as any, candidate, [1n], "0x" + "cd".repeat(20), 630000000000000n
    );
    expect(res.wouldSucceed).toBe(true);
    expect(provider.call).toHaveBeenCalled();
  });

  it("does not use an override for a free call", async () => {
    const provider = { call: vi.fn(async () => "0x"), send: vi.fn(async () => "0x") };
    await probeAbiCandidate(
      "0x37c3F265AF800D9459D5659d8ff0d0c7C4784A53",
      provider as any,
      { ...candidate, payable: false, stateMutability: "nonpayable" }, [1n], "0x" + "cd".repeat(20), 0n
    );
    expect(provider.send).not.toHaveBeenCalled();
  });
});

describe("decodeRevertWithAbi", () => {
  const ABI = [
    { type: "error", name: "AccessControlUnauthorizedAccount", inputs: [{ name: "account", type: "address" }, { name: "neededRole", type: "bytes32" }] },
  ];
  const DATA = "0xe2517d3f" + "0".repeat(24) + "1111111111111111111111111111111111111111" +
    "dfbefbf47cfe66b701d8cfdbce1de81c821590819cb07e71cb01b6602fb0ee27";

  it("names a role error the generic decoder does not know", () => {
    const got = decodeRevertWithAbi(ABI, DATA);
    expect(got?.name).toBe("AccessControlUnauthorizedAccount");
    expect(got?.args).toContain("0x1111111111111111111111111111111111111111");
  });

  it("returns null when there is no revert data or no ABI", () => {
    expect(decodeRevertWithAbi(ABI, undefined)).toBeNull();
    expect(decodeRevertWithAbi([], DATA)).toBeNull();
    expect(decodeRevertWithAbi(ABI, "0xdeadbeef")).toBeNull();
  });
});

describe("readPaymentFromRevert", () => {
  // A contract that states its price through a payment error. The probe must
  // read it from the contract rather than trusting one shared getter.
  const PAYMENT_ERROR = "0x0dd32d1c"; // WrongPayment(uint256,uint256)
  const word = (v: bigint) => v.toString(16).padStart(64, "0");
  const reverting = (expected: bigint) => ({
    send: vi.fn(async (_m: string, params: any[]) => {
      const sent = BigInt(params[0].value ?? "0x0");
      throw { data: PAYMENT_ERROR + word(expected) + word(sent) };
    }),
    call: vi.fn(async () => "0x"),
  });

  it("extracts the required amount from the contract's own payment error", async () => {
    const provider = reverting(630_000_000_000_000n);
    const got = await readPaymentFromRevert(
      "0x" + "22".repeat(20), provider as any, "0xa0712d68" + word(1n), "0x" + "cd".repeat(20)
    );
    expect(got?.price).toBe(630_000_000_000_000n);
    expect(provider.send).toHaveBeenCalledTimes(2);
  });

  it("ignores a two-word revert that is not about payment", async () => {
    // AccessControlUnauthorizedAccount(address,bytes32): the second word is a
    // role hash, so it does not track the value sent.
    const roleError = "0xe2517d3f" + word(BigInt("0x1111111111111111111111111111111111111111")) +
      "dfbefbf47cfe66b701d8cfdbce1de81c821590819cb07e71cb01b6602fb0ee27";
    const provider = { send: vi.fn(async () => { throw { data: roleError }; }), call: vi.fn(async () => "0x") };
    const got = await readPaymentFromRevert(
      "0x" + "22".repeat(20), provider as any, "0x40c10f19" + word(1n), "0x" + "cd".repeat(20)
    );
    expect(got).toBeNull();
  });

  it("returns null when the call succeeds at 1 wei (a free mint)", async () => {
    const provider = { send: vi.fn(async () => "0x"), call: vi.fn(async () => "0x") };
    const got = await readPaymentFromRevert(
      "0x" + "22".repeat(20), provider as any, "0xa0712d68" + word(1n), "0x" + "cd".repeat(20)
    );
    expect(got).toBeNull();
  });
});

describe("synthFromAbi with operator-supplied arguments", () => {
  // buy(uint64 termsId, uint8 count, uint256 maxTotal, uint32 oddsVersion,
  //     uint64 permit, uint40 expiry, bytes signature)
  // termsId/permit/expiry carry values that exist only off-chain. Without a way
  // to supply them the call was permanently "unclassifiable parameter", so the
  // tool could describe it but never build or simulate it.
  const BUY = {
    name: "buy", signature: "buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes)",
    selector: "0x49c26d34", stateMutability: "payable", payable: true,
    inputs: [
      { name: "termsId", type: "uint64" }, { name: "count", type: "uint8" },
      { name: "maxTotal", type: "uint256" }, { name: "oddsVersion", type: "uint32" },
      { name: "permit", type: "uint64" }, { name: "expiry", type: "uint40" },
      { name: "signature", type: "bytes" },
    ],
  };
  const SIG = "0x" + "ab".repeat(65);

  it("refuses when the off-chain values are missing", () => {
    const got = synthFromAbi(BUY, { to: "0x" + "cd".repeat(20), amount: 1n, tokenId: 0n });
    expect(got.ok).toBe(false);
    // It refuses at the first thing it cannot supply — here the signature, and
    // the permit/terms id are equally underivable.
    expect(got.reason).toMatch(/needs a signature|unclassifiable parameter/);
  });

  it("builds the exact call once they are supplied", () => {
    const got = synthFromAbi(BUY, {
      to: "0x" + "cd".repeat(20), amount: 1n, tokenId: 0n, signature: SIG,
      explicitArgs: { termsId: "1", maxTotal: "10000000000000000", oddsVersion: "3", permit: "42", expiry: "1798403956" },
    });
    expect(got.ok).toBe(true);
    expect(got.args).toEqual([1n, 1n, 10_000_000_000_000_000n, 3n, 42n, 1_798_403_956n, SIG]);
  });

  it("refuses a value that does not fit the parameter type", () => {
    const got = synthFromAbi(BUY, {
      to: "0x" + "cd".repeat(20), amount: 1n, tokenId: 0n, signature: SIG,
      explicitArgs: { termsId: "not-a-number", maxTotal: "1", oddsVersion: "3", permit: "1", expiry: "1" },
    });
    expect(got.ok).toBe(false);
    expect(got.reason).toMatch(/not a uint64/);
  });
});
