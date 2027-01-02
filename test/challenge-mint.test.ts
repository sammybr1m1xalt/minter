// Challenge-gated (voucher) mints.
//
// The fixtures are real: the grid rows below came back from a live drop's
// /api/challenge, and the answer field was determined the hard way — POSTing the
// decoded code with the field named "answer" returns 400 "code must be 4 digits",
// while the same code in a field named "code" passes validation and fails later
// for a different reason. That is why the spec carries `answerField` instead of
// hard-coding the name the docs use.

import { describe, expect, it, vi } from "vitest";
import { AbiCoder, Interface } from "ethers";
import {
  ChallengeError,
  DEFAULT_CHALLENGE_SPEC,
  challengeBase,
  decodeChallenge,
  encodeMintCalldata,
  mintSelector,
  solveChallenge,
  supplyVerdict,
  parseDuration,
  tokenIdFromReceipt,
  type ChallengeSpec,
} from "../src/challenge-mint";

/** A real 32x32 grid, row 31 verbatim from the live endpoint. */
function gridWithBottomRow(row: string): number[][] {
  const noise = Array.from({ length: 31 }, () =>
    Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 4)
  );
  return [...noise, row.split("").map(Number)];
}

const REAL_BOTTOM = "00030030033303300322011123333100";

describe("decodeChallenge", () => {
  it("reads four nibbles, MSB first, off the bottom row", () => {
    const d = decodeChallenge(gridWithBottomRow(REAL_BOTTOM));
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.bits).toBe("0001001001110110");
    expect(d.code).toBe("1276");
    expect(d.rowIndex).toBe(31);
  });

  it("decodes a row whose digits are all large", () => {
    // 1001 1001 1001 1001 → 9,9,9,9
    const d = decodeChallenge(gridWithBottomRow("3003300330033003" + "0".repeat(16)));
    expect(d.ok && d.code).toBe("9999");
  });

  it("refuses a cell that is neither bright nor dark rather than guessing", () => {
    // A wrong answer burns the challenge, so an unreadable grid is not submitted.
    const d = decodeChallenge(gridWithBottomRow("0003003003330332" + "0".repeat(16)));
    expect(d.ok).toBe(false);
    if (d.ok) return;
    expect(d.reason).toContain("neither a 1");
  });

  it("refuses a nibble that is not a decimal digit", () => {
    const d = decodeChallenge(gridWithBottomRow("3333" + "0".repeat(28)));
    expect(d.ok).toBe(false);
    if (d.ok) return;
    expect(d.reason).toContain("not a decimal digit");
  });

  it("refuses a grid whose bottom row is too short", () => {
    const d = decodeChallenge(gridWithBottomRow("0003"));
    expect(d.ok).toBe(false);
    if (d.ok) return;
    expect(d.reason).toContain("needs 16");
  });

  it("refuses an empty grid instead of inventing a code", () => {
    const d = decodeChallenge([]);
    expect(d.ok).toBe(false);
  });

  it("honours a spec that moves the region (another drop, same idea)", () => {
    const spec: ChallengeSpec = { ...DEFAULT_CHALLENGE_SPEC, row: 0, startCol: 4, digits: 2 };
    const grid = gridWithBottomRow(REAL_BOTTOM);
    grid[0] = Array.from({ length: 32 }, (_, i) => (i < 4 ? 2 : i < 8 ? 3 : i < 12 ? 0 : 1));
    const d = decodeChallenge(grid, spec);
    // cells 4..11 are 3,3,3,3,0,0,0,0 → 15, 0 → 15 is not a digit
    expect(d.ok).toBe(false);
  });
});

describe("the mint call", () => {
  it("encodes mint(price, expiry, signature) exactly as the ABI says", () => {
    const voucher = { price: "0", expiry: "1767225960", signature: "0xdeadbeef" };
    const data = encodeMintCalldata(voucher);
    const expected =
      mintSelector() +
      AbiCoder.defaultAbiCoder()
        .encode(["uint256", "uint256", "bytes"], [0n, 1767225960n, "0xdeadbeef"])
        .slice(2);
    expect(data).toBe(expected);
  });

  it("uses the selector for that exact signature", () => {
    expect(mintSelector()).toBe(new Interface([
      "function mint(uint256 price, uint256 expiry, bytes signature) payable",
    ]).getFunction("mint")!.selector);
    expect(mintSelector()).toMatch(/^0x[0-9a-f]{8}$/);
  });

  it("pulls the token id out of a Transfer log", () => {
    const receipt: any = {
      logs: [
        { topics: ["0xsomethingelse"], data: "0x" },
        {
          topics: [
            "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
            "0x0000000000000000000000000000000000000000000000000000000000000000",
            "0x0000000000000000000000001111111111111111111111111111111111111111",
            "0x00000000000000000000000000000000000000000000000000000000000000ff",
          ],
          data: "0x",
        },
      ],
    };
    expect(tokenIdFromReceipt(receipt)).toBe("255");
    expect(tokenIdFromReceipt(null)).toBeNull();
  });
});

describe("challengeBase", () => {
  it("takes the origin from a page URL", () => {
    expect(challengeBase("https://nullsector.online/how")).toBe("https://nullsector.online");
    expect(challengeBase("https://nullsector.online")).toBe("https://nullsector.online");
  });
});

/** A fetch stub that answers /api/challenge and /api/answer in turn. */
function stubFetch(opts: {
  grid?: number[][];
  challenge?: Record<string, unknown>;
  answerStatus?: number;
  answerBody?: unknown;
  answerRaw?: string;
}) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.includes("/api/challenge")) {
      return new Response(
        JSON.stringify(
          opts.challenge ?? {
            challengeId: "c_1",
            expiry: 1767225960,
            nonce: "n1",
            token: "t1",
            grid: opts.grid ?? gridWithBottomRow(REAL_BOTTOM),
          }
        ),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (href.includes("/api/answer")) {
      const body = opts.answerRaw ?? JSON.stringify(opts.answerBody ?? {
        voucher: { price: "0", expiry: "1767225960", signature: "0xabcd" },
        contract: "0x7D821f0eccaDD5EAee4BCab6ddC5B51Aa113601a",
        chain: "Ink",
      });
      void init;
      return new Response(body, {
        status: opts.answerStatus ?? 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("solveChallenge", () => {
  const base = { baseUrl: "https://drop.example/how", wallet: "0x1111111111111111111111111111111111111111" };

  it("answers with the decoded code, in the field the server actually reads", async () => {
    const fetchImpl = stubFetch({});
    const solved = await solveChallenge({ ...base, fetchImpl });
    expect(solved.code).toBe("1276");
    expect(solved.voucher.price).toBe("0");
    expect(solved.contract).toBe("0x7D821f0eccaDD5EAee4BCab6ddC5B51Aa113601a");

    const answerCall = (fetchImpl as any).mock.calls.find((c: any[]) => String(c[0]).includes("/api/answer"));
    const payload = JSON.parse(String(answerCall[1].body));
    expect(payload.code).toBe("1276");
    expect(payload.answer).toBeUndefined();
    // Everything the server issued is echoed back, so a protocol that grows a
    // field keeps working without a code change here.
    expect(payload.challengeId).toBe("c_1");
    expect(payload.nonce).toBe("n1");
    expect(payload.token).toBe("t1");
  });

  it("reports a wrong code as retryable — a fresh challenge can be answered", async () => {
    const err = await solveChallenge({ ...base, fetchImpl: stubFetch({ answerStatus: 403, answerRaw: '{"error":"wrong code"}' }) })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ChallengeError);
    expect(err.kind).toBe("wrong-code");
    expect(err.retryable).toBe(true);
  });

  it("reports sold out as final, because retrying cannot create supply", async () => {
    const err = await solveChallenge({ ...base, fetchImpl: stubFetch({ answerStatus: 403, answerRaw: '{"error":"sold out"}' }) })
      .catch((e) => e);
    expect(err.kind).toBe("sold-out");
    expect(err.retryable).toBe(false);
  });

  it("treats an expired challenge as retryable and a cap as final", async () => {
    const expired = await solveChallenge({ ...base, fetchImpl: stubFetch({ answerStatus: 410, answerRaw: '{"error":"expired"}' }) }).catch((e) => e);
    expect(expired.kind).toBe("expired");
    expect(expired.retryable).toBe(true);
    const capped = await solveChallenge({ ...base, fetchImpl: stubFetch({ answerStatus: 409, answerRaw: '{"error":"wallet cap"}' }) }).catch((e) => e);
    expect(capped.kind).toBe("capped");
    expect(capped.retryable).toBe(false);
  });

  it("refuses an unreadable grid without posting an answer", async () => {
    const fetchImpl = stubFetch({ grid: gridWithBottomRow("0003003003330332" + "0".repeat(16)) });
    const err = await solveChallenge({ ...base, fetchImpl }).catch((e) => e);
    expect(err.kind).toBe("bad-request");
    expect((fetchImpl as any).mock.calls.some((c: any[]) => String(c[0]).includes("/api/answer"))).toBe(false);
  });

  it("refuses an accepted answer that carries no voucher", async () => {
    const err = await solveChallenge({ ...base, fetchImpl: stubFetch({ answerBody: { ok: true } }) }).catch((e) => e);
    expect(err.kind).toBe("network");
    expect(err.message).toContain("no voucher signature");
  });

  it("surfaces a non-JSON answer body rather than pretending it worked", async () => {
    const err = await solveChallenge({ ...base, fetchImpl: stubFetch({ answerRaw: "<html>maintenance</html>" }) }).catch((e) => e);
    expect(err.kind).toBe("network");
    expect(err.message).toContain("non-JSON");
  });

  it("rejects a voucher whose price is not a wei amount", async () => {
    const err = await solveChallenge({
      ...base,
      fetchImpl: stubFetch({ answerBody: { voucher: { price: "free", expiry: "1", signature: "0xab" } } }),
    }).catch((e) => e);
    expect(err.kind).toBe("network");
    expect(err.message).toContain("not a wei amount");
  });
});

describe("supplyVerdict", () => {
  const status = (supply: string | null, maxSupply: string | null, open = true) => ({
    open,
    supply,
    maxSupply,
    mintedByWallet: null,
    nextPriceWei: null,
  });

  it("believes the chain over a stale open flag", () => {
    // The live NULL drop: /api/status said open + 10000/10000, totalSupply() was 10000.
    const v = supplyVerdict(status("10000", "10000"), { onchainTotal: "10000", onchainMax: "10000" });
    expect(v.exhausted).toBe(true);
    expect(v.line).toContain("totalSupply 10000 of 10000");
  });

  it("stops on the site's own counters when the contract has no cap getter", () => {
    const v = supplyVerdict(status("10000", "10000"), { onchainTotal: "10000", onchainMax: null });
    expect(v.exhausted).toBe(true);
    expect(v.line).toContain("the site reports");
  });

  it("says how much is left when there is something to mint", () => {
    const v = supplyVerdict(status("12", "100"), { onchainTotal: "12", onchainMax: "100" });
    expect(v.exhausted).toBe(false);
    expect(v.line).toContain("on-chain 12/100");
    expect(v.line).toContain("open");
  });

  it("does not call an unknown supply exhausted", () => {
    const v = supplyVerdict(null, { onchainTotal: null, onchainMax: null });
    expect(v.exhausted).toBe(false);
    expect(v.line).toBe("supply unknown");
  });
});

describe("--for budgets", () => {
  it("reads the units a user would actually type", () => {
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("5m")).toBe(300_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(parseDuration("900")).toBe(900_000); // bare number = seconds
    expect(parseDuration("1500ms")).toBe(1_500);
    expect(parseDuration(" 2 m ")).toBe(120_000);
  });

  it("refuses a duration it cannot read instead of guessing one", () => {
    expect(() => parseDuration("soon")).toThrow(/duration/);
    expect(() => parseDuration("")).toThrow(/duration/);
    expect(() => parseDuration("0")).toThrow(/positive/);
    expect(() => parseDuration("-5m")).toThrow(/duration/);
  });
});
