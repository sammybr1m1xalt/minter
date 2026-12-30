import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { SIGNED_GAS_FLOOR } from "../src/auto-gas";
import {
  buildFcfsMintPlan,
  classifyMintMode,
  mintResponseToPayload,
  stageMismatchReason,
  type FcfsSignedPayload,
} from "../src/fcfs-mint";

describe("stageMismatchReason", () => {
  const payload = (stage: any): FcfsSignedPayload =>
    ({
      seaDropAddress: "0x00005EA00Ac477B1030CE78506496e8C2dE24bf5",
      nftContract: "0x2291D812Ed5C2bc1120add9174d0BBE42Ae8E833",
      feeRecipient: "0x0000000000000000000000000000000000000000",
      mintData: "0xdead",
      mintSignature: "0xbeef",
      value: 0n,
      drop: {} as any,
      source: "rest",
      stage,
    }) as FcfsSignedPayload;

  it("says nothing when no stage was selected", () => {
    expect(stageMismatchReason(payload({ uuid: "a" }), null)).toBeNull();
    expect(stageMismatchReason(payload({ uuid: "a" }), undefined)).toBeNull();
  });

  it("refuses a payload signed for a different stage uuid", () => {
    const got = stageMismatchReason(
      payload({ uuid: "11111111-1111-1111-1111-111111111111" }),
      { uuid: "22222222-2222-2222-2222-222222222222" }
    );
    expect(got).toContain("payload is for stage");
  });

  it("refuses a presale payload when a public stage was selected", () => {
    const got = stageMismatchReason(payload({ type: "signed_presale" }), { type: "public" });
    expect(got).toContain("signed presale");
    expect(got).toContain("public sale");
  });

  it("does not refuse on a vocabulary it does not recognise", () => {
    expect(stageMismatchReason(payload({ type: "mystery" }), { type: "public" })).toBeNull();
    // "presale" alone is not in OpenSea's vocabulary: unknown, so not refused.
    expect(stageMismatchReason(payload({ type: "presale" }), { type: "public" })).toBeNull();
  });

  it("refuses when the signed window differs from the selected one", () => {
    const got = stageMismatchReason(
      payload({ startTime: 1_700_000_000, endTime: 1_700_003_600 }),
      { startTime: 1_700_100_000, endTime: 1_700_103_600 }
    );
    expect(got).toContain("opens");
  });

  it("compares stage index only when the window cannot arbitrate", () => {
    expect(stageMismatchReason(payload({ index: 1 }), { index: 2 })).toContain("stage index 1");
    // With a complete window on both sides, the index must not decide.
    expect(
      stageMismatchReason(
        payload({ index: 1, startTime: 10, endTime: 20 }),
        { index: 2, startTime: 10, endTime: 20 }
      )
    ).toBeNull();
  });
});

describe("classifyMintMode", () => {
  const drop = (over: Record<string, unknown>) =>
    ({
      isPublicStage: false,
      mintData: null,
      allowlistHash: null,
      allowlistedAddresses: [],
      type: null,
      mintPrice: 0n,
      ...over,
    }) as any;

  it("classifies a public stage as fireable locally, even when free", () => {
    expect(classifyMintMode(drop({ isPublicStage: true, mintPrice: 0n }))).toEqual({
      mode: "public",
      fireableLocally: true,
      preFetchNeeded: false,
    });
  });

  it("classifies a payload that already carries calldata as signed", () => {
    expect(classifyMintMode(drop({ mintData: "0xdead" })).mode).toBe("signed");
  });

  it("ignores an all-zero allowlist hash — the stub is not an allowlist", () => {
    expect(classifyMintMode(drop({ allowlistHash: "0x" + "0".repeat(64) })).mode).toBe("unknown");
  });

  it("treats a real allowlist hash as an allowlist needing a pre-fetch", () => {
    expect(classifyMintMode(drop({ allowlistHash: "0x" + "ab".repeat(32) }))).toEqual({
      mode: "allowlist",
      fireableLocally: false,
      preFetchNeeded: true,
    });
  });

  it("normalises the type label across GQL and REST casing", () => {
    expect(classifyMintMode(drop({ type: "OVR" })).mode).toBe("allowlist");
    expect(classifyMintMode(drop({ type: "token_gated" })).mode).toBe("token-gated");
    expect(classifyMintMode(drop({ type: "allowlist" })).mode).toBe("allowlist");
  });
});

describe("mintResponseToPayload", () => {
  const NFT = "0x2291D812Ed5C2bc1120add9174d0BBE42Ae8E833";
  const SEADROP = "0x00005EA00Ac477B1030CE78506496e8C2dE24bf5";

  it("returns null — and says why — when the response carries no calldata", () => {
    expect(mintResponseToPayload({ something: 1 }, NFT, 1)).toBeNull();
    expect(mintResponseToPayload(null, NFT, 1)).toBeNull();
  });

  it("defaults the tx target to the SeaDrop singleton, never the collection", () => {
    const got = mintResponseToPayload({ data: "0xdead" }, NFT, 1)!;
    expect(got.seaDropAddress).toBe(SEADROP);
    expect(got.nftContract).toBe(NFT);
  });

  it("splits the total value into a unit price", () => {
    const got = mintResponseToPayload({ data: "0xdead", value: "1000" }, NFT, 4)!;
    expect(got.value).toBe(1000n);
    expect(got.drop.mintPrice).toBe(250n);
  });

  it("keeps an unknown wallet cap at 0 rather than inventing the quantity", () => {
    expect(mintResponseToPayload({ data: "0xdead" }, NFT, 5)!.drop.maxTotalMintableByWallet).toBe(0);
  });

  it("records the stage the REST body signed for", () => {
    const got = mintResponseToPayload(
      {
        data: "0xdead",
        stage_uuid: "11111111-1111-1111-1111-111111111111",
        stage_type: "presale",
        stage_start_time: "2026-12-23T10:00:00Z",
        stage_end_time: "2026-12-23T11:00:00Z",
      },
      NFT,
      1
    )!;
    expect(got.stage?.type).toBe("presale");
    expect(got.stage?.uuid).toBe("11111111-1111-1111-1111-111111111111");
    expect(got.stage?.startTime).toBe(Math.floor(Date.parse("2026-12-23T10:00:00Z") / 1000));
  });
});

describe("buildFcfsMintPlan", () => {
  it("applies the signed gas floor when no estimate was supplied", () => {
    const plan = buildFcfsMintPlan({} as FcfsSignedPayload, 0, 1n, 1n, 1);
    expect(plan.gasLimit).toBe(SIGNED_GAS_FLOOR);
  });

  it("keeps a real estimate", () => {
    expect(buildFcfsMintPlan({} as FcfsSignedPayload, 512_345, 1n, 1n, 2).gasLimit).toBe(512_345);
  });
});

describe("live-phase API key threading", () => {
  const src = (rel: string) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

  /** The argument object of the executeFcfsSnipe({...}) call in a wizard. */
  const snipeCallArgs = (rel: string): string => {
    const text = src(rel);
    const at = text.indexOf("executeFcfsSnipe({");
    expect(at, `${rel}: executeFcfsSnipe call`).toBeGreaterThan(-1);
    const end = text.indexOf("\n  });", at);
    expect(end, `${rel}: end of snipe args`).toBeGreaterThan(at);
    return text.slice(at, end);
  };

  it.each(["src/wizard.ts", "src/wizard-fcfs-new.ts"])(
    "%s passes the resolved OpenSea key into the T-0 snipe",
    (rel) => {
      expect(snipeCallArgs(rel)).toMatch(/openSeaApiKey:\s*apiKey\s*\|\|\s*undefined/);
    }
  );

  it("falls back to the env key when a caller omits openSeaApiKey", () => {
    expect(src("src/fcfs-mint.ts")).toMatch(
      /const openSeaApiKey\s*=\s*explicitApiKey\s*\|\|\s*process\.env\.OPENSEA_API_KEY\?\.trim\(\)\s*\|\|\s*null/
    );
  });
});
