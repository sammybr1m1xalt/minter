import { describe, expect, it } from "vitest";
import { AbiCoder, Interface, id as keccakId } from "ethers";
import {
  MINT_SIGNATURES,
  annotateSimulationError,
  buildArgs,
  decodeMintRevert,
  decodeRevertData,
  detectMintFunction,
  isPlanBroadcastable,
  screenMintContract,
  selectorFor,
  type GenericMintPlan,
  type MintSelector,
} from "../src/mint-generic";

const TO = "0x2291D812Ed5C2bc1120add9174d0BBE42Ae8E833";
const ctx = (over: Partial<Parameters<typeof buildArgs>[1]> = {}) => ({
  to: TO,
  amount: 1n,
  tokenId: 0n,
  ...over,
});

const sig = (s: string): MintSelector => ({
  sig: s,
  selector: selectorFor(s),
  args: [],
  needs: undefined,
  weight: 0,
} as MintSelector);

describe("selectorFor", () => {
  it("matches the known ScrapCage buy() selector", () => {
    expect(selectorFor("buy(uint64,uint8,uint256,uint32,uint64,uint40,bytes)")).toBe("0x49c26d34");
  });
});

describe("buildArgs", () => {
  it("fills to/amount/id/data from the context", () => {
    const sel = { ...sig("mint(address,uint256,uint256,bytes)"), args: ["to", "amount", "id", "data"] } as MintSelector;
    expect(buildArgs(sel, ctx({ amount: 3n }))).toEqual([TO, 3n, 0n, "0x"]);
  });

  it("refuses a zero address rather than minting to it", () => {
    const sel = { ...sig("mint(address,uint256)"), args: ["to", "amount"] } as MintSelector;
    expect(buildArgs(sel, ctx({ to: "0x0000000000000000000000000000000000000000" }))).toBeNull();
  });

  it("refuses a zero amount instead of rewriting it to 1", () => {
    const sel = { ...sig("mint(uint256)"), args: ["amount"] } as MintSelector;
    expect(buildArgs(sel, ctx({ amount: 0n }))).toBeNull();
  });

  it("refuses to fabricate a merkle proof or a server signature", () => {
    const proofSel = { ...sig("mint(uint256,bytes32[])"), args: ["amount", "proof"] } as MintSelector;
    expect(buildArgs(proofSel, ctx())).toBeNull();
    expect(buildArgs(proofSel, ctx({ proof: ["0x" + "11".repeat(32)] }))).toEqual([
      1n,
      ["0x" + "11".repeat(32)],
    ]);

    const sigSel = { ...sig("mint(uint256,bytes)"), args: ["amount", "signature"] } as MintSelector;
    expect(buildArgs(sigSel, ctx())).toBeNull();
    expect(buildArgs(sigSel, ctx({ signature: "0xdead" }))).toEqual([1n, "0xdead"]);
  });

  it("treats recipient like to", () => {
    const sel = { ...sig("claim(address,uint256)"), args: ["recipient", "amount"] } as MintSelector;
    expect(buildArgs(sel, ctx())).toEqual([TO, 1n]);
  });
});

describe("decodeRevertData", () => {
  it("names an Error(string) revert", () => {
    const data = new Interface(["error Error(string)"]).encodeErrorResult("Error", ["sale not active"]);
    expect(decodeRevertData(data)).toBe("Error(sale not active)");
  });

  it("names a Panic(uint256) revert", () => {
    const data = new Interface(["error Panic(uint256)"]).encodeErrorResult("Panic", [0x11]);
    expect(decodeRevertData(data)).toBe("Panic(17)");
  });

  it("returns undefined for an unknown custom error and for junk", () => {
    expect(decodeRevertData("0xdeadbeef" + "00".repeat(32))).toBeUndefined();
    expect(decodeRevertData("not-hex")).toBeUndefined();
    expect(decodeRevertData(null)).toBeUndefined();
  });

  it("falls back to the selector when the error is custom and unnamed", () => {
    const raw = "0x12345678" + "00".repeat(32);
    expect(decodeMintRevert({ data: raw })).toContain("custom error 0x12345678");
    expect(decodeMintRevert({ shortMessage: "insufficient funds" })).toBe("insufficient funds");
  });
});

describe("isPlanBroadcastable", () => {
  const base: GenericMintPlan = {
    to: TO,
    data: "0x1234",
    value: 0n,
    selector: "mint(uint256)",
    price: 0n,
    gas: { gasLimit: 200_000n },
    simulationReverted: false,
    screenRefused: false,
    screen: { address: TO, isContract: true, delegatedEoa: false, verdict: "pass", findings: [] } as any,
  };

  it("allows a clean plan", () => {
    expect(isPlanBroadcastable(base)).toBe(true);
  });

  it("blocks a refused screen and a reverted simulation", () => {
    expect(isPlanBroadcastable({ ...base, screenRefused: true })).toBe(false);
    expect(isPlanBroadcastable({ ...base, simulationReverted: true })).toBe(false);
  });
});

/** Minimal provider that answers only the reads a screen/detect needs. */
function fakeProvider(opts: {
  code?: string;
  /** Raw return data, or `{ revert: "0x…" }` to throw a revert WITH data. */
  answers?: Record<string, string | Error | { revert: string }>;
  log?: string[];
}) {
  const coder = AbiCoder.defaultAbiCoder();
  return {
    getCode: async () => opts.code ?? "0x" + "6".repeat(64),
    getStorage: async () => "0x" + "0".repeat(64),
    call: async ({ data }: { data: string }) => {
      const sel = data.slice(0, 10);
      opts.log?.push(sel);
      const answer = opts.answers?.[sel];
      if (answer === undefined) throw new Error("execution reverted");
      if (answer instanceof Error) throw answer;
      if (typeof answer === "object") {
        const e: any = new Error("execution reverted");
        e.data = answer.revert;
        throw e;
      }
      return answer;
    },
    estimateGas: async () => 21000n,
    getFeeData: async () => ({ maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 1_000n, gasPrice: null }),
  } as any;
}

describe("screenMintContract", () => {
  it("refuses an address with no code — nothing to mint", async () => {
    const screen = await screenMintContract(TO, fakeProvider({ code: "0x" }), { timeoutMs: 3000 });
    expect(screen.isContract).toBe(false);
    expect(screen.verdict).toBe("refuse");
  });

  it("reports unknown — never pass — when eth_getCode does not answer", async () => {
    const provider = {
      ...fakeProvider({}),
      getCode: async () => {
        throw new Error("transport closed");
      },
    } as any;
    const screen = await screenMintContract(TO, provider, { timeoutMs: 3000 });
    expect(screen.verdict).toBe("unknown");
    expect(screen.findings.some((f) => f.level === "refuse")).toBe(false);
  });

  it("reads a paused contract as a warning, not as a clean pass", async () => {
    // 0x5c975abb = paused(), 0x06fdde03 = name(), 0x95d89b41 = symbol()
    const provider = fakeProvider({
      answers: {
        "0x5c975abb": "0x" + "0".repeat(63) + "1",
        "0x8da5cb5b": "0x" + "1".repeat(40).padStart(64, "0"), // owner()
      },
    });
    const screen = await screenMintContract(TO, provider, { timeoutMs: 3000 });
    expect(screen.paused).toBe(true);
    expect(screen.findings.some((f) => f.code === "paused" && f.level === "warn")).toBe(true);
  });
});

describe("detectMintFunction", () => {
  const gated = MINT_SIGNATURES.find((s) => s.sig === "mintPublic(uint256)")!;
  const free = MINT_SIGNATURES.find((s) => s.sig === "mint(uint256)")!;

  it("prefers a candidate that succeeds over a higher-weighted one that only exists", async () => {
    // mintPublic(uint256) reverts with data (exists, gated); mint(uint256)
    // answers cleanly. The clean answer is the better one even though
    // mintPublic carries the higher weight.
    const provider = fakeProvider({
      answers: {
        [gated.selector]: { revert: "0x08c379a0" + "00".repeat(32) },
        [free.selector]: "0x",
      },
    });
    const got = await detectMintFunction(TO, provider, TO, 1n, {});
    expect(got?.selector.selector).toBe(free.selector);
    expect(got?.revertedWithData).toBe(false);
  });

  it("reports an existing-but-reverted selector when nothing succeeds", async () => {
    const provider = fakeProvider({
      answers: { [free.selector]: { revert: "0x08c379a0" + "00".repeat(32) } },
    });
    const got = await detectMintFunction(TO, provider, TO, 1n, { forceSelector: free.selector });
    expect(got?.selector.selector).toBe(free.selector);
    expect(got?.revertedWithData).toBe(true);
  });

  it("returns null when nothing answers", async () => {
    expect(await detectMintFunction(TO, fakeProvider({}), TO, 1n, {})).toBeNull();
  });

  it("skips a proof-gated candidate when no proof was supplied", async () => {
    const proofed = MINT_SIGNATURES.find((s) => s.needs === "proof")!;
    const probed: string[] = [];
    await detectMintFunction(TO, fakeProvider({ log: probed }), TO, 1n, {});
    expect(probed).not.toContain(proofed.selector);
  });
});

describe("useful constants", () => {
  it("keeps the mint catalog free of duplicate selectors", () => {
    const sels = MINT_SIGNATURES.map((s) => s.selector);
    expect(new Set(sels).size).toBe(sels.length);
  });

  it("derives every catalog selector from its own signature", () => {
    for (const s of MINT_SIGNATURES) {
      expect(keccakId(s.sig).slice(0, 10)).toBe(s.selector);
    }
  });
});

describe("annotateSimulationError", () => {
  it("names an unreadable price on a revert", () => {
    const out = annotateSimulationError("execution reverted (custom error 0x788a686f)", true);
    expect(out).toContain("0x788a686f");
    expect(out).toContain("price unreadable");
    expect(out).toContain("msg.value was planned as 0");
  });

  it("leaves a revert alone when the price was known", () => {
    expect(annotateSimulationError("NotOpen()", false)).toBe("NotOpen()");
  });

  it("invents nothing when there was no error", () => {
    expect(annotateSimulationError(undefined, true)).toBeUndefined();
  });
});
