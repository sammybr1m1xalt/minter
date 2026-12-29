import { afterEach, describe, expect, it } from "vitest";
import { privateRpcsFromEnv, rpcEnvOrigin } from "../src/rpc-resolver";

// Reported: doctor said `✗ soneium-mainnet.g.alchemy.com  wrong chain — got 1868,
// expected 668800` under Longyu. True, and useless on its own: the endpoint was in the
// *generic* RPC_URL, which applies to whichever chain is selected — so one Soneium URL
// appears under every chain, and the report never said which line of .env to edit.

const saved = { ...process.env };
afterEach(() => {
  for (const key of ["RPC_URL", "EXTRA_RPC_URLS", "RPC_URL_LONGYU", "RPC_URL_SONEIUM"]) delete process.env[key];
  Object.assign(process.env, saved);
});

describe("which .env line an endpoint came from", () => {
  it("names the per-chain variable when that is what supplied it", () => {
    process.env.RPC_URL_LONGYU = "https://rpc.longyu.network";
    expect(rpcEnvOrigin("longyu")).toBe("RPC_URL_LONGYU");
  });

  it("says a generic RPC_URL applies to every chain", () => {
    process.env.RPC_URL = "https://soneium-mainnet.g.alchemy.com/v2/key";
    // The same variable answers for a chain it has nothing to do with — which is the
    // whole failure: nothing about the URL says it was meant for Soneium.
    expect(rpcEnvOrigin("longyu")).toBe("RPC_URL");
    expect(rpcEnvOrigin("soneium")).toBe("RPC_URL");
    expect(privateRpcsFromEnv("longyu")).toEqual(["https://soneium-mainnet.g.alchemy.com/v2/key"]);
  });

  it("names both when both generic variables are set", () => {
    process.env.RPC_URL = "https://a.example";
    process.env.EXTRA_RPC_URLS = "https://b.example";
    expect(rpcEnvOrigin("base")).toBe("RPC_URL + EXTRA_RPC_URLS");
  });

  it("says nothing when every endpoint is public", () => {
    expect(rpcEnvOrigin("base")).toBeNull();
    expect(privateRpcsFromEnv("base")).toEqual([]);
  });

  it("says nothing for a chain it does not know", () => {
    process.env.RPC_URL = "https://a.example";
    expect(rpcEnvOrigin("not-a-chain")).toBeNull();
  });
});
