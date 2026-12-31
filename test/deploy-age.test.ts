import { describe, it, expect } from "vitest";
import {
  blockAtTimestamp,
  resolveDeployAges,
  describeAges,
  type RpcFn,
} from "../src/deploy-age";

// ── A synthetic chain: block n mined at 1_700_000_000 + 2n (2s blocks) ────────
const T0 = 1_700_000_000;
const BLOCK_S = 2;
const timeOf = (block: number) => T0 + block * BLOCK_S;
const blockOf = (ts: number) => Math.max(0, Math.floor((ts - T0) / BLOCK_S));

interface FakeChain {
  head: number;
  /** Addresses present from a block onward, i.e. deployed at that block. */
  deployedAt: Record<string, number>;
  /** Endpoints that refuse historical state, like robinhood's node. */
  noHistory?: string[];
  codeError?: Record<string, string>;
}

function fakeRpc(chain: FakeChain, calls: string[] = []): RpcFn {
  return async (url, method, params) => {
    calls.push(`${method} ${url}`);
    if (method === "eth_blockNumber") return `0x${chain.head.toString(16)}`;
    if (method === "eth_getBlockByNumber") {
      const block = Number(BigInt(String(params[0])));
      if (block > chain.head) throw new Error("header not found");
      return { number: `0x${block.toString(16)}`, timestamp: `0x${timeOf(block).toString(16)}` };
    }
    if (method === "eth_getCode") {
      const [addr, tag] = params as [string, string];
      if (chain.codeError?.[url]) throw new Error(chain.codeError[url]);
      if (chain.noHistory?.includes(url)) throw new Error("historical state is not available");
      const block = Number(BigInt(tag));
      const at = chain.deployedAt[addr.toLowerCase()];
      if (at === undefined) return "0x";
      return block >= at ? "0x6080604052" : "0x";
    }
    throw new Error(`unexpected ${method}`);
  };
}

describe("finding the block for a cutoff time", () => {
  it("bisects a chain whose block time is not the one it assumed", async () => {
    const chain: FakeChain = { head: 10_000, deployedAt: {} };
    const block = await blockAtTimestamp(fakeRpc(chain), "https://a", T0 + 5000 * BLOCK_S);
    expect(block).toBe(5000);
  });

  it("returns the head when the cutoff is now or later", async () => {
    const chain: FakeChain = { head: 100, deployedAt: {} };
    expect(await blockAtTimestamp(fakeRpc(chain), "https://a", timeOf(100))).toBe(100);
    expect(await blockAtTimestamp(fakeRpc(chain), "https://a", timeOf(100) + 999)).toBe(100);
  });

  it("says nothing rather than something wrong when headers are refused", async () => {
    const rpc: RpcFn = async (_url, method) => {
      if (method === "eth_blockNumber") return "0x10";
      throw new Error("header not found");
    };
    expect(await blockAtTimestamp(rpc, "https://a", T0)).toBeNull();
  });
});

describe("the --new filter, source by source", () => {
  const now = T0 + 10_000 * BLOCK_S; // head time
  const chain: FakeChain = {
    head: 10_000,
    deployedAt: {
      "0xfresh": 9_900, // 200s old at the head below
      "0xnewer": 9_995, // 10s old
      "0xold": 100, // ancient
    },
  };

  it("keeps a contract the chain had no code for at the cutoff", async () => {
    const ages = await resolveDeployAges(["0xfresh", "0xnewer", "0xold"], {
      chainId: 8453,
      rpcs: ["https://a"],
      nowSec: now,
      // One minute: the cutoff block is 30 blocks back, so the 200s-old contract
      // has code there (out) and the 10s-old one does not (in).
      newHours: 1 / 60,
      rpc: fakeRpc(chain),
      fetchImpl: (async () => new Response("", { status: 404 })) as unknown as typeof fetch,
    });
    expect(ages.get("0xfresh")).toMatchObject({ keep: false, how: "chain-state", rpc: "https://a" });
    expect(ages.get("0xnewer")).toMatchObject({ keep: true, how: "chain-state" });
    expect(ages.get("0xold")).toMatchObject({ keep: false, how: "chain-state" });
  });

  it("prefers an exact time from Sourcify, and keeps on that", async () => {
    const fetchImpl = (async (url: string) => {
      const body = String(url).includes("/1/") && String(url).includes("0xexact")
        ? JSON.stringify({ deployment: { blockNumber: "9950" }, verifiedAt: "2030-01-01T00:00:00Z" })
        : "";
      return new Response(body, { status: body ? 200 : 404 });
    }) as unknown as typeof fetch;
    const ages = await resolveDeployAges(["0xexact"], {
      chainId: 1,
      rpcs: ["https://a"],
      nowSec: now,
      newHours: 1,
      rpc: fakeRpc(chain),
      fetchImpl,
    });
    const age = ages.get("0xexact")!;
    expect(age.how).toBe("sourcify");
    expect(age.ts).toBe(timeOf(9950));
    expect(age.keep).toBe(true);
    // verifiedAt is a trap: it is 2030, and would have made anything "new".
    expect(age.ts).not.toBe(Date.parse("2030-01-01T00:00:00Z") / 1000);
  });

  it("uses Etherscan where it answers and still filters what it does not", async () => {
    const ages = await resolveDeployAges(["0xfresh", "0xold"], {
      chainId: 1,
      rpcs: ["https://a"],
      nowSec: now,
      newHours: 1,
      etherscanCreated: async () => new Map([["0xold", timeOf(50)]]),
      rpc: fakeRpc(chain),
      fetchImpl: (async () => new Response("", { status: 404 })) as unknown as typeof fetch,
    });
    expect(ages.get("0xold")).toMatchObject({ how: "etherscan", keep: false });
    // Unanswered by Etherscan, so the chain answered instead — no row is stranded
    // just because the index was silent.
    expect(ages.get("0xfresh")).toMatchObject({ how: "chain-state", keep: true });
  });

  it("fails over to another endpoint when one refuses historical state", async () => {
    const multi: FakeChain = { ...chain, noHistory: ["https://robinhood"] };
    const ages = await resolveDeployAges(["0xfresh"], {
      chainId: 4663,
      rpcs: ["https://robinhood", "https://second"],
      nowSec: now,
      newHours: 1,
      rpc: fakeRpc(multi),
      fetchImpl: (async () => new Response("", { status: 404 })) as unknown as typeof fetch,
    });
    expect(ages.get("0xfresh")).toMatchObject({ how: "chain-state", rpc: "https://second", keep: true });
  });

  it("excludes what nothing could answer, and keeps the node's own words", async () => {
    const dead: FakeChain = { ...chain, noHistory: ["https://robinhood"] };
    const ages = await resolveDeployAges(["0xfresh"], {
      chainId: 4663,
      rpcs: ["https://robinhood"],
      nowSec: now,
      newHours: 1,
      rpc: fakeRpc(dead),
      fetchImpl: (async () => new Response("", { status: 404 })) as unknown as typeof fetch,
    });
    const age = ages.get("0xfresh")!;
    expect(age.keep).toBe(false);
    expect(age.how).toBeNull();
    expect(age.why.join(" ")).toMatch(/historical state is not available/);
    expect(describeAges(ages)).toMatchObject({ kept: 0, unknown: 1 });
  });

  it("never treats an error as an empty answer", async () => {
    const broken: FakeChain = { head: 10_000, deployedAt: {}, codeError: { "https://a": "pruned" } };
    const ages = await resolveDeployAges(["0xfresh"], {
      chainId: 8453,
      rpcs: ["https://a"],
      nowSec: now,
      newHours: 1,
      rpc: fakeRpc(broken),
      fetchImpl: (async () => new Response("", { status: 404 })) as unknown as typeof fetch,
    });
    expect(ages.get("0xfresh")!.keep).toBe(false);
    expect(ages.get("0xfresh")!.how).toBeNull();
  });

  it("counts the sources, for the line the run prints", async () => {
    const ages = await resolveDeployAges(["0xfresh", "0xold"], {
      chainId: 8453,
      rpcs: ["https://a"],
      nowSec: now,
      newHours: 1,
      rpc: fakeRpc(chain),
      fetchImpl: (async () => new Response("", { status: 404 })) as unknown as typeof fetch,
    });
    // Both answered by the chain; one is inside the hour (fresh, 200s old).
    expect(describeAges(ages)).toEqual({ kept: 1, total: 2, unknown: 0, counts: { "chain-state": 2 } });
  });
});
