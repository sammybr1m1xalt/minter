// ── What the chain calls, next to what the contract can dispatch ─────────────
//
// The tally is the part that decides what a report *claims* about the world, so
// the tests are about the honesty of the counting: a plain value transfer is not
// a selector, a contract creation is not a call to anybody, one bot is not a
// crowd, and a block that the RPC refused is not a block that was read.

import { describe, expect, it, vi } from "vitest";
import {
  printCallActivity,
  rankCalls,
  tallyBlock,
  traceCalls,
  type CallActivity,
} from "../src/call-trace";

const CONTRACT = "0x7d821f0eccadd5eaee4bcab6ddc5b51aa113601a";

function tx(over: Record<string, unknown> = {}) {
  return {
    to: CONTRACT,
    from: "0x1111111111111111111111111111111111111111",
    input: "0x08dc9f42" + "0".repeat(128),
    value: "0x0",
    hash: "0x" + "ab".repeat(32),
    ...over,
  };
}

describe("tallyBlock", () => {
  it("counts only transactions addressed to the contract", () => {
    const tally = new Map<string, any>();
    const matched = tallyBlock(
      {
        number: "0x10",
        transactions: [
          tx(),
          tx({ to: "0x9999999999999999999999999999999999999999" }),
          tx({ to: null }), // a deployment is not a call to anybody
        ],
      },
      CONTRACT,
      tally
    );
    expect(matched).toBe(1);
    expect(tally.get("0x08dc9f42").txs).toBe(1);
  });

  it("does not invent a selector for a plain value transfer", () => {
    const tally = new Map<string, any>();
    tallyBlock({ number: "0x1", transactions: [tx({ input: "0x" })] }, CONTRACT, tally);
    tallyBlock({ number: "0x2", transactions: [tx({ input: "0xabcd" })] }, CONTRACT, tally);
    expect([...tally.keys()]).toEqual([]);
  });

  it("counts distinct senders, so one bot cannot own the ranking", () => {
    const tally = new Map<string, any>();
    const oneBot = "0xbot";
    tallyBlock(
      {
        number: "0x5",
        transactions: [1, 2, 3, 4].map((n) => tx({ from: oneBot, hash: "0x" + String(n).padStart(64, "0") })),
      },
      CONTRACT,
      tally
    );
    tallyBlock({ number: "0x6", transactions: [tx({ from: "0xother", hash: "0x" + "1".repeat(64) })] }, CONTRACT, tally);
    const rec = tally.get("0x08dc9f42");
    expect(rec.txs).toBe(5);
    expect(rec.senders.size).toBe(2);
  });

  it("keeps the newest block it saw for a selector", () => {
    const tally = new Map<string, any>();
    tallyBlock({ number: "0x10", transactions: [tx()] }, CONTRACT, tally);
    tallyBlock({ number: "0x20", transactions: [tx()] }, CONTRACT, tally);
    tallyBlock({ number: "0x18", transactions: [tx()] }, CONTRACT, tally);
    expect(tally.get("0x08dc9f42").lastBlock).toBe(0x20);
  });

  it("counts value-bearing calls, which is the paid-mint shape", () => {
    const tally = new Map<string, any>();
    tallyBlock({ number: "0x1", transactions: [tx({ value: "0xde0b6b3a7640000" }), tx()] }, CONTRACT, tally);
    expect(tally.get("0x08dc9f42").valueBearing).toBe(1);
  });

  it("survives a block with no transactions at all", () => {
    const tally = new Map<string, any>();
    expect(tallyBlock({ number: "0x1" }, CONTRACT, tally)).toBe(0);
    expect(tallyBlock(null, CONTRACT, tally)).toBe(0);
  });
});

describe("rankCalls", () => {
  it("ranks by distinct senders, then volume, then selector", () => {
    const tally = new Map<string, any>([
      ["0xaaaa0001", { selector: "0xaaaa0001", txs: 9, senders: new Set(["a"]), valueBearing: 0, lastBlock: 1, txHashes: [] }],
      ["0xbbbb0002", { selector: "0xbbbb0002", txs: 2, senders: new Set(["a", "b", "c"]), valueBearing: 0, lastBlock: 1, txHashes: [] }],
      ["0xcccc0003", { selector: "0xcccc0003", txs: 5, senders: new Set(["a"]), valueBearing: 0, lastBlock: 1, txHashes: [] }],
    ]);
    expect(rankCalls(tally).map((r) => r.selector)).toEqual(["0xbbbb0002", "0xaaaa0001", "0xcccc0003"]);
  });
});

// ── traceCalls, with a stubbed chain ────────────────────────────────────────

function chain(opts: {
  blocks: Record<number, any>;
  headBlock: number;
  fail?: number[];
  receipts?: Record<string, "0x1" | "0x0">;
}) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const reply = (result: any) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (body.method === "eth_blockNumber") return reply("0x" + opts.headBlock.toString(16));
    if (body.method === "eth_getBlockByNumber") {
      const n = Number(body.params[0]);
      if (opts.fail?.includes(n)) return new Response("{}", { status: 429 });
      const block = opts.blocks[n];
      return reply(block ? { number: "0x" + n.toString(16), transactions: block } : null);
    }
    if (body.method === "eth_getTransactionReceipt") {
      const status = opts.receipts?.[body.params[0]] ?? "0x1";
      return reply({ status });
    }
    return reply(null);
  }) as unknown as typeof fetch;
}

describe("traceCalls", () => {
  const base = { contract: CONTRACT, chainKey: "ink", blocks: 3, receipts: false };

  it("tallies across the window and reports the blocks it actually read", async () => {
    const fetchImpl = chain({
      headBlock: 100,
      blocks: {
        100: [tx({ from: "0xa", hash: "0x" + "1".repeat(64) })],
        99: [tx({ from: "0xb", hash: "0x" + "2".repeat(64) })],
        98: [tx({ from: "0xc", hash: "0x" + "3".repeat(64) })],
      },
    });
    const a = await traceCalls({ ...base, fetchImpl, rpcUrls: ["https://rpc.example"] });
    expect(a.scanned).toBe(3);
    expect(a.newestBlock).toBe(100);
    expect(a.oldestBlock).toBe(98);
    expect(a.calls[0]).toMatchObject({ selector: "0x08dc9f42", txs: 3, senders: 3, reverted: null });
  });

  it("says how many blocks were dropped instead of pretending the window was read", async () => {
    const fetchImpl = chain({
      headBlock: 100,
      blocks: { 100: [tx()], 99: [tx()], 98: [tx()] },
      fail: [99],
    });
    const a = await traceCalls({ ...base, fetchImpl, rpcUrls: ["https://rpc.example"] });
    expect(a.scanned).toBe(2);
    expect(a.notes.join(" ")).toMatch(/1 of 3 block\(s\) were not served/);
  });

  it("reports an empty tally as empty, not as a failure", async () => {
    const fetchImpl = chain({ headBlock: 50, blocks: { 50: [tx({ to: "0xother" })] } });
    const a = await traceCalls({ ...base, blocks: 1, fetchImpl, rpcUrls: ["https://rpc.example"] });
    expect(a.calls).toEqual([]);
    expect(a.notes.join(" ")).toContain("nobody called this contract");
  });

  it("counts reverts from receipts, and says when it could not read them all", async () => {
    const blocks = { 10: [tx({ hash: "0x" + "a".repeat(64) }), tx({ hash: "0x" + "b".repeat(64) })] };
    const fetchImpl = chain({
      headBlock: 10,
      blocks,
      receipts: { ["0x" + "a".repeat(64)]: "0x0", ["0x" + "b".repeat(64)]: "0x1" },
    });
    const a = await traceCalls({ ...base, blocks: 1, receipts: true, fetchImpl, rpcUrls: ["https://rpc.example"] });
    expect(a.calls[0].receiptsRead).toBe(2);
    expect(a.calls[0].reverted).toBe(1);
  });

  it("falls over to the next endpoint when one rate-limits", async () => {
    // First URL 429s everything; the second serves. A 46%-missing window is what
    // a single endpoint produced against a real RPC.
    const good = chain({ headBlock: 20, blocks: { 20: [tx()], 19: [tx()] } });
    const flaky = vi.fn(async () => new Response("{}", { status: 429 })) as unknown as typeof fetch;
    let calls = 0;
    const fetchImpl = (async (url: any, init?: RequestInit) => {
      calls++;
      return url.includes("flaky") ? (flaky as any)(url, init) : (good as any)(url, init);
    }) as typeof fetch;
    const a = await traceCalls({ ...base, blocks: 2, fetchImpl, rpcUrls: ["https://flaky.example", "https://good.example"] });
    expect(a.scanned).toBe(2);
    expect(calls).toBeGreaterThan(2);
  });

  it("anchors the window at --activity-from instead of the chain head", async () => {
    // A closed drop is silent in the last N blocks and busy in the blocks it ran
    // in, so the anchor is the only way to ask "what did people call" after the
    // fact. Blocks 40–42 here, with the head at 100.
    const fetchImpl = chain({
      headBlock: 100,
      blocks: {
        42: [tx({ from: "0xa", hash: "0x" + "4".repeat(64) })],
        41: [tx({ from: "0xb", hash: "0x" + "5".repeat(64) })],
        40: [tx({ from: "0xc", hash: "0x" + "6".repeat(64) })],
        100: [tx({ from: "0xd", hash: "0x" + "7".repeat(64) })],
      },
    });
    const a = await traceCalls({ ...base, toBlock: 42, fetchImpl, rpcUrls: ["https://rpc.example"] });
    expect(a.scanned).toBe(3);
    expect(a.newestBlock).toBe(42);
    expect(a.oldestBlock).toBe(40);
    expect(a.txsScanned).toBe(3);
  });

  it("clamps an anchor above the head and says the window ended at the head", async () => {
    const fetchImpl = chain({ headBlock: 100, blocks: { 100: [tx()] } });
    const a = await traceCalls({ ...base, blocks: 1, toBlock: 500, fetchImpl, rpcUrls: ["https://rpc.example"] });
    expect(a.newestBlock).toBe(100);
    expect(a.notes.join(" ")).toMatch(/above the head/i);
  });

  it("returns a note instead of throwing when no chain resolves", async () => {
    const a = await traceCalls({ contract: CONTRACT, chainKey: "no-such-chain", blocks: 5 });
    expect(a.calls).toEqual([]);
    expect(a.notes.join(" ")).toMatch(/no chain resolved/);
  });
});

describe("printCallActivity", () => {
  const activity = (over: Partial<CallActivity> = {}): CallActivity => ({
    contract: CONTRACT,
    chainKey: "ink",
    requested: 150,
    scanned: 149,
    newestBlock: 65403037,
    oldestBlock: 65402888,
    txsScanned: 12000,
    bytes: 9_400_000,
    elapsedMs: 8100,
    calls: [
      { selector: "0x08dc9f42", txs: 14, senders: 12, valueBearing: 2, lastBlock: 65403000, receiptsRead: 12, reverted: 12 },
    ],
    notes: ["top-level transactions only: calls routed through a router, paymaster or multicall are invisible here"],
    ...over,
  });

  function rendered(a: CallActivity): string {
    const out: string[] = [];
    printCallActivity(a, (l) => out.push(l), () => "mint(uint256,uint256,bytes)");
    return out.join("\n");
  }

  it("states the window, the cost and the coverage in one line", () => {
    const text = rendered(activity());
    expect(text).toContain("blocks 65402888–65403037");
    expect(text).toContain("149/150 block(s)");
    expect(text).toContain("9.4 MB");
  });

  it("shows a reverted count as read/total, which is the interesting number", () => {
    expect(rendered(activity())).toContain("12/12");
  });

  it("always prints the top-level caveat, because a tally invites over-trust", () => {
    expect(rendered(activity())).toMatch(/top-level transactions only/);
  });

  it("says nothing was called rather than printing an empty table", () => {
    const text = rendered(activity({ calls: [], scanned: 150 }));
    expect(text).toContain("nobody called this contract");
    expect(text).not.toContain("| selector");
  });

  it("does not repeat the empty-tally sentence when the tally also carries it as a note", () => {
    // `traceCalls` records the sentence in `notes`, and the printer says it on
    // its own account. Live output printed it twice before this test existed.
    const note = "nobody called this contract in the window — an empty tally is not a broken probe";
    const text = rendered(activity({ calls: [], scanned: 60, notes: [note, "top-level transactions only: …"] }));
    expect(text.split(note).length - 1, text).toBe(1);
    expect(text).toMatch(/top-level transactions only/);
  });
});
