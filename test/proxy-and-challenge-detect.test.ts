// ── Proxies, and the two ways a site gates minting ──────────────────────────
//
// Two questions from a user, turned into tests:
//
//   1. "can a contract have a contract too?" Yes — a clone (EIP-1167) is 45 bytes
//      of stub that hard-codes its implementation, and without following it a
//      collection minted through a clone factory reads as an empty contract.
//   2. "can the mint path auto-detect a challenge?" It could not; now it can, and
//      the detector's whole value is in NOT crying wolf: only a live grid from
//      /api/challenge counts as confident.

import { describe, expect, it, vi } from "vitest";
import { minimalProxyTarget } from "../src/proxy-code";
import { challengeGateHint, detectChallengeGate } from "../src/challenge-detect";

/** The canonical EIP-1167 runtime, for an implementation of our choosing. */
function eip1167(implementation: string): string {
  return "0x363d3d373d3d3d363d73" + implementation.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3";
}

/** The PUSH0 flavour solady / 0age templates emit. */
function eip1167Push0(implementation: string): string {
  return "0x365f5f375f5f365f73" + implementation.slice(2).toLowerCase() + "5af43d5f5f3e5f3d91602a57fd5bf3";
}

const IMPL = "0x7d821f0eccadd5eaee4bcab6ddc5b51aa113601a";

describe("minimalProxyTarget", () => {
  it("reads the implementation out of a canonical clone", () => {
    const shape = minimalProxyTarget(eip1167(IMPL));
    expect(shape).toEqual({ kind: "eip1167", implementation: IMPL });
  });

  it("reads the PUSH0 flavour too", () => {
    expect(minimalProxyTarget(eip1167Push0(IMPL))?.implementation).toBe(IMPL);
  });

  it("is 45 bytes of code for a real clone", () => {
    expect((eip1167(IMPL).length - 2) / 2).toBe(45);
  });

  it("refuses a stub with no DELEGATECALL, because the address means nothing there", () => {
    const noCall = "0x363d3d373d3d3d363d73" + IMPL.slice(2) + "00000000000000000000000000000000";
    expect(minimalProxyTarget(noCall)).toBeNull();
  });

  it("refuses a long contract that happens to start with those opcodes", () => {
    const long = eip1167(IMPL) + "00".repeat(400);
    expect(minimalProxyTarget(long)).toBeNull();
  });

  it("does not call an ordinary contract a proxy", () => {
    expect(minimalProxyTarget("0x608060405234801561001057600080fd5b50")).toBeNull();
    expect(minimalProxyTarget("0x")).toBeNull();
    expect(minimalProxyTarget(null)).toBeNull();
  });
});

function stubFetch(routes: Record<string, { status: number; body: string }>) {
  return vi.fn(async (url: string | URL | Request) => {
    const href = String(url);
    for (const [needle, route] of Object.entries(routes)) {
      if (href.includes(needle)) {
        return new Response(route.body, { status: route.status, headers: { "content-type": "application/json" } });
      }
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

const gridBody = JSON.stringify({ challengeId: "c_1", grid: [[1, 2], [3, 0]], gridRows: ["30", "03"] });

describe("detectChallengeGate", () => {
  it("is confident only when a challenge endpoint hands back a grid", async () => {
    const gate = await detectChallengeGate("https://drop.example/how", {
      fetchImpl: stubFetch({ "/api/challenge": { status: 200, body: gridBody } }),
    });
    expect(gate.gated).toBe(true);
    expect(gate.confident).toBe(true);
    expect(gate.base).toBe("https://drop.example");
    expect(gate.evidence).toContain("challenge-endpoint");
    expect(challengeGateHint(gate)).toBe(
      "this drop hands out a challenge — the mint needs a voucher, so use: minter --challenge https://drop.example"
    );
  });

  it("only suggests when the shape is all it has", async () => {
    const gate = await detectChallengeGate("https://drop.example/", {
      fetchImpl: stubFetch({ "drop.example": { status: 200, body: '<script>fetch("/api/challenge")</script>' } }),
    });
    expect(gate.gated).toBe(true);
    expect(gate.confident).toBe(false);
    expect(challengeGateHint(gate)).toContain("looks challenge-gated");
  });

  it("says nothing about an ordinary mint site", async () => {
    const gate = await detectChallengeGate("https://plain.example/", {
      fetchImpl: stubFetch({ "plain.example": { status: 200, body: "<h1>public mint</h1>" } }),
    });
    expect(gate.gated).toBe(false);
    expect(challengeGateHint(gate)).toBeNull();
  });

  it("does not treat an unreachable site as gated", async () => {
    const gate = await detectChallengeGate("https://down.example/", {
      fetchImpl: stubFetch({}),
    });
    expect(gate.gated).toBe(false);
    expect(gate.notes.join(" ")).toMatch(/unreachable|answered HTTP 404/);
  });

  it("follows an absolute challenge host named by the page", async () => {
    const gate = await detectChallengeGate("https://docs.example/", {
      fetchImpl: stubFetch({
        "docs.example": {
          status: 200,
          body: '<a href="https://api.example/api/challenge">api</a><p>challengeId</p>',
        },
      }),
    });
    expect(gate.base).toBe("https://api.example");
    expect(challengeGateHint(gate)).toContain("--challenge https://api.example");
  });

  it("never throws on a garbage URL", async () => {
    const gate = await detectChallengeGate("not a url");
    expect(gate.gated).toBe(false);
  });
});

describe("the mint catalog knows voucher mints", () => {
  it("carries mint(uint256,uint256,bytes) as signature-gated", async () => {
    const { MINT_SIGNATURES } = await import("../src/mint-generic");
    const v = MINT_SIGNATURES.find((m) => m.sig === "mint(uint256,uint256,bytes)");
    expect(v, "a voucher mint must be nameable or the drop looks unmintable").toBeTruthy();
    expect(v!.needs).toBe("signature");
    // 0x08dc9f42 is what the selector derives to; typed here so a change to the
    // signature cannot drift silently.
    expect(v!.selector).toBe("0x08dc9f42");
  });
});
