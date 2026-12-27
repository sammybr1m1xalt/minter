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
import { probeAbiCandidate } from "../src/abi-mint";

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
