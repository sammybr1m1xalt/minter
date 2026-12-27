// Historical eth_call cannot be trusted just because it succeeded.
//
// The Ink RPC accepted a block tag and answered from LATEST state: pullCount()
// read 34,689 at a block where it was 0. Two conclusions drawn from those reads
// in this repo's own investigation were wrong (a price ratio, and the revert
// reason for 29 transactions). These tests pin the canary that catches it.
import { describe, expect, it, vi } from "vitest";
import { callAt, historyIsReliable } from "../src/historical";

const TX = { to: "0x" + "22".repeat(20), data: "0x1b22883a" };

describe("callAt", () => {
  it("sends a hex block tag in a raw eth_call and returns the payload", async () => {
    const provider = { send: vi.fn(async () => "0x01") } as any;
    const got = await callAt(provider, TX, 1234);
    expect(got).toEqual({ ok: true, data: "0x01" });
    const [method, params] = provider.send.mock.calls[0];
    expect(method).toBe("eth_call");
    expect(params[1]).toBe("0x4d2");
  });

  it("reports a failed read instead of pretending it succeeded", async () => {
    const provider = { send: vi.fn(async () => { throw new Error("boom"); }) } as any;
    const got = await callAt(provider, TX, 10);
    expect(got.ok).toBe(false);
    expect(got.reason).toMatch(/boom/);
  });
});

describe("historyIsReliable", () => {
  it("passes when the two blocks differ", async () => {
    const provider = {
      send: vi.fn(async (_m: string, params: any[]) =>
        params[1] === "0x64" ? "0x00" : "0x01"),
      getBlockNumber: async () => 100,
    } as any;
    const got = await historyIsReliable(provider, TX, 50, { latestBlock: 100 });
    expect(got.reliable).toBe(true);
  });

  it("fails when the node answers past and present identically", async () => {
    const provider = { send: vi.fn(async () => "0x8781"), getBlockNumber: async () => 999 } as any;
    const got = await historyIsReliable(provider, TX, 5);
    expect(got.reliable).toBe(false);
    expect(got.detail).toMatch(/answers historical eth_call from latest state/);
  });
});
