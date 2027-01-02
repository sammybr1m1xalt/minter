// ── The fleet policies, tested against fakes ─────────────────────────────────
//
// Every rule here is one the NULL drop taught, and each one costs a token when
// it is wrong:
//
//   concurrency  — solving is an off-chain round trip; serialising it makes the
//                  fleet as slow as its slowest wallet.
//   simulate     — a voucher-bound mint that reverts takes the wallet's single
//                  allowed mint with it. Five wallets lost exactly that way.
//   keep firing  — one unlucky wallet must not end the run.
//
// The engine takes every effect as a dependency, so these run without a network.

import { describe, expect, it } from "vitest";
import {
  fleetSummaryLines,
  newLedger,
  runFleet,
  walletTag,
  type FleetDeps,
  type FleetSimulation,
  type FleetVoucher,
} from "../src/challenge-fleet";

const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C = "0xcccccccccccccccccccccccccccccccccccccccc";

const voucher = (tag = "v"): FleetVoucher => ({ value: 0n, data: "0x08dc9f42" + "0".repeat(128), note: tag });

/** A deps object whose behaviour each test overrides one piece at a time. */
function deps(over: Partial<FleetDeps> = {}): FleetDeps & { lines: Array<[string, string]> } {
  const lines: Array<[string, string]> = [];
  const base: FleetDeps = {
    solve: async () => voucher(),
    simulate: async () => ({ ok: true, reverted: false }),
    send: async (address) => ({ hash: `0x${address.slice(2, 10)}`, status: 1, blockNumber: 100, tokenId: "1" }),
    log: (tag, line) => lines.push([tag, line]),
    ...over,
  };
  // `lines` is a side channel for assertions; it must not shadow `log`, which the
  // engine calls as a function.
  return Object.assign(base, { lines }) as any;
}

describe("concurrency", () => {
  it("runs wallets in parallel, and never more than the cap", async () => {
    let inFlight = 0;
    let peak = 0;
    const d = deps({
      solve: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return voucher();
      },
    });
    const ledgers = [A, B, C].map((a) => newLedger(a));
    const summary = await runFleet(ledgers, d, { concurrency: 2 });
    expect(summary.minted).toBe(3);
    expect(peak).toBe(2);
  });

  it("serialises at concurrency 1", async () => {
    let inFlight = 0;
    let peak = 0;
    const d = deps({
      solve: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return voucher();
      },
    });
    await runFleet([A, B, C].map((a) => newLedger(a)), d, { concurrency: 1 });
    expect(peak).toBe(1);
  });
});

describe("simulate before signing", () => {
  it("does not spend a wallet on a voucher that would revert", async () => {
    // The exact five-wallet loss: a real voucher that reverts on-chain.
    let solves = 0;
    let sends = 0;
    const d = deps({
      solve: async () => {
        solves++;
        return voucher(`v${solves}`);
      },
      simulate: async () => (solves === 1 ? { ok: false, reverted: true, reason: "voucher spent" } : { ok: true, reverted: false }),
      send: async () => {
        sends++;
        return { hash: "0x1", status: 1, blockNumber: 7, tokenId: "42" };
      },
    });
    const [ledger] = [newLedger(A)];
    const summary = await runFleet([ledger], d, { concurrency: 1 });
    expect(sends).toBe(1); // the bad voucher was never sent
    expect(summary.minted).toBe(1);
    expect(ledger.rejectedVouchers).toBe(1);
    expect(ledger.tokens).toEqual(["42"]);
  });

  it("gives up after the voucher retry budget instead of looping forever", async () => {
    let solves = 0;
    let sends = 0;
    const d = deps({
      solve: async () => voucher(`v${++solves}`),
      simulate: async () => ({ ok: false, reverted: true, reason: "capped" }),
      send: async () => {
        sends++;
        return { hash: "0x1", status: 1 };
      },
    });
    const [ledger] = [newLedger(A)];
    const summary = await runFleet([ledger], d, { concurrency: 1, maxVoucherRetries: 2 });
    expect(sends).toBe(0);
    expect(summary.stopped).toBe("all-failed");
    expect(ledger.state).toBe("failed");
    expect(ledger.reason).toMatch(/every voucher reverts/i);
    expect(solves).toBe(3); // first + 2 retries
  });

  it("sends anyway when the simulation could not answer", async () => {
    // A dead endpoint is "we could not tell", and a voucher expires in minutes.
    let sends = 0;
    const d = deps({
      simulate: async (): Promise<FleetSimulation> => ({ ok: false, reverted: false, indeterminate: true, reason: "timeout" }),
      send: async () => {
        sends++;
        return { hash: "0x1", status: 1, blockNumber: 9, tokenId: "3" };
      },
    });
    const summary = await runFleet([newLedger(A)], d, { concurrency: 1 });
    expect(sends).toBe(1);
    expect(summary.minted).toBe(1);
    expect(d.lines.some(([, line]) => /simulation unavailable/i.test(line))).toBe(true);
  });

  it("treats a thrown simulation as indeterminate, not as a revert", async () => {
    let sends = 0;
    const d = deps({
      simulate: async () => {
        throw new Error("socket hang up");
      },
      send: async () => {
        sends++;
        return { hash: "0x1", status: 1, blockNumber: 9 };
      },
    });
    await runFleet([newLedger(A)], d, { concurrency: 1 });
    expect(sends).toBe(1);
  });
});

describe("keep firing", () => {
  it("one wallet's failure does not end the run", async () => {
    const d = deps({
      send: async (address) => {
        if (address === A) throw new Error("nonce too low");
        return { hash: "0xabc", status: 1, blockNumber: 5, tokenId: "9" };
      },
    });
    const ledgers = [A, B, C].map((a) => newLedger(a));
    const summary = await runFleet(ledgers, d, { concurrency: 1 });
    expect(summary.minted).toBe(2);
    expect(ledgers[0].state).toBe("failed");
    expect(ledgers[0].reason).toMatch(/nonce too low/);
  });

  it("retries a retryable solve failure on the same wallet", async () => {
    let attempts = 0;
    const d = deps({
      solve: async () => {
        attempts++;
        if (attempts < 3) throw new Error("expired challenge");
        return voucher();
      },
    });
    const summary = await runFleet([newLedger(A)], d, { concurrency: 1 });
    expect(summary.minted).toBe(1);
    expect(attempts).toBe(3);
  });

  it("stops the whole fleet when a solve says the drop is sold out", async () => {
    const err: any = new Error("sold out");
    err.kind = "sold-out";
    let sends = 0;
    const d = deps({
      solve: async () => {
        throw err;
      },
      send: async () => {
        sends++;
        return { hash: "0x1", status: 1 };
      },
    });
    const ledgers = [A, B, C].map((a) => newLedger(a));
    const summary = await runFleet(ledgers, d, { concurrency: 2 });
    expect(sends).toBe(0);
    expect(summary.stopped).toBe("sold-out");
    expect(summary.minted).toBe(0);
    expect(ledgers.every((l) => l.reason)).toBe(true);
  });

  it("stops when the contract reports no supply left", async () => {
    let sends = 0;
    const d = deps({
      supplyLeft: async () => 0,
      send: async () => {
        sends++;
        return { hash: "0x1", status: 1 };
      },
    });
    const summary = await runFleet([A, B].map((a) => newLedger(a)), d, { concurrency: 1 });
    expect(sends).toBe(0);
    expect(summary.stopped).toBe("supply-empty");
  });

  it("keeps going while supply remains", async () => {
    let left = 5; // enough for the whole set: the point is that supply is checked, not that it runs out
    const d = deps({ supplyLeft: async () => left-- });
    const summary = await runFleet([A, B, C].map((a) => newLedger(a)), d, { concurrency: 1 });
    expect(summary.minted).toBe(3);
  });

  it("honours a deadline instead of running until something dies", async () => {
    let clock = 1_000;
    let sends = 0;
    const d = deps({
      supplyLeft: async () => 100,
      solve: async () => {
        clock += 400; // every solve burns the budget
        return voucher();
      },
      send: async () => {
        sends++;
        return { hash: "0x1", status: 1, blockNumber: 1 };
      },
    });
    const summary = await runFleet([A, B, C, "0xdddddddddddddddddddddddddddddddddddddddd"].map((a) => newLedger(a)), d, {
      concurrency: 1,
      deadline: 1_600,
      now: () => clock,
    });
    expect(sends).toBeLessThan(4);
    expect(["deadline", "goal-met"]).toContain(summary.stopped);
  });

  it("lands --count mints per wallet when the drop allows it", async () => {
    let n = 0;
    const d = deps({
      send: async () => ({ hash: `0x${++n}`, status: 1, blockNumber: 200 + n, tokenId: String(n) }),
    });
    const [ledger] = [newLedger(A, 3)];
    const summary = await runFleet([ledger], d, { concurrency: 1 });
    expect(summary.minted).toBe(3);
    expect(ledger.minted).toBe(3);
    expect(ledger.tokens).toEqual(["1", "2", "3"]);
    expect(ledger.state).toBe("confirmed");
  });
});

describe("an on-chain revert is not a spent wallet", () => {
  it("re-solves after a reverted receipt, because the mint was not consumed", async () => {
    let attempt = 0;
    const d = deps({
      send: async () => {
        attempt++;
        return attempt === 1
          ? { hash: "0xdead", status: 0, blockNumber: 400 }
          : { hash: "0xbeef", status: 1, blockNumber: 401, tokenId: "77" };
      },
    });
    const [ledger] = [newLedger(A)];
    const summary = await runFleet([ledger], d, { concurrency: 1 });
    expect(summary.minted).toBe(1);
    expect(ledger.sendsAttempted).toBe(2);
    expect(ledger.tokens).toEqual(["77"]);
  });
});

describe("dry run", () => {
  it("solves and reports without signing anything", async () => {
    let sends = 0;
    let sims = 0;
    const d = deps({
      simulate: async () => {
        sims++;
        return { ok: true, reverted: false };
      },
      send: async () => {
        sends++;
        return { hash: "0x1", status: 1 };
      },
    });
    const [ledger] = [newLedger(A, 2)];
    const summary = await runFleet([ledger], d, { concurrency: 1, dryRun: true });
    expect(sends).toBe(0);
    expect(sims).toBe(0);
    expect(summary.minted).toBe(0);
    expect(ledger.reason).toMatch(/dry run/i);
  });
});

describe("the run ends with a ledger, not a scroll", () => {
  it("summarises every wallet, including the ones that did nothing", async () => {
    const d = deps({
      send: async (address) =>
        address === B ? { hash: "0x0", status: 0, blockNumber: 3 } : { hash: "0x1", status: 1, blockNumber: 4, tokenId: "5" },
    });
    const summary = await runFleet([A, B].map((a) => newLedger(a)), { ...d, solve: async () => voucher() }, { concurrency: 1, maxVoucherRetries: 0 });
    const lines = fleetSummaryLines(summary);
    expect(lines[0]).toMatch(/1 mint\(s\) from 1\/2 wallet\(s\)/);
    expect(lines[0]).toMatch(/stopped:/);
    expect(lines.some((l) => l.includes("0/1"))).toBe(true);
  });

  it("labels wallets short enough to read in an interleaved log", () => {
    expect(walletTag(A)).toBe("0xaaaa…aaaa");
    expect(walletTag("0x1234")).toBe("0x1234");
  });
});

// ── The stream the window actually draws ────────────────────────────────────
//
// The engine emits events, the renderer reduces them. Both halves are tested
// above and below, but a run is only legible if they agree — so this test feeds
// real engine events through the real renderer reducer, with no network and no
// hand-written fixture in between.

describe("engine events feed the window's fleet table", () => {
  it("produces one row per wallet, with tokens and reasons in the right places", async () => {
    const Fleet = (await import("../src/gui/app/renderer/fleet.js")).default;
    const state = Fleet.createState();
    const d = deps({
      send: async (address) =>
        address === B
          ? { hash: "0xbad", status: 0, blockNumber: 3 }
          : { hash: "0xgood", status: 1, blockNumber: 42, tokenId: "7" },
    });
    const ledgers = [A, B].map((a) => newLedger(a));
    const summary = await runFleet(ledgers, d, {
      concurrency: 1,
      maxVoucherRetries: 0,
      onEvent: (event) => Fleet.apply(state, event),
    });
    expect(summary.minted).toBe(1);
    expect(Fleet.rows(state)).toHaveLength(2);
    expect(Fleet.headline(state)).toMatch(/1 mint\(s\) from 1\/2 wallet\(s\)/);
    const minted = Fleet.rows(state).find((r: any) => r.minted > 0);
    expect(Fleet.tokenLabel(minted)).toBe("7");
    expect(Fleet.blockLabel(minted)).toBe("42");
    const failed = Fleet.rows(state).find((r: any) => r.minted === 0);
    expect(failed.state).toBe("failed");
    expect(Fleet.stateLevel(failed.state)).toBe("bad");
  });

  it("survives the window going away mid-run", async () => {
    // The renderer is not the run: an event sink that throws must not stop a mint.
    let calls = 0;
    const summary = await runFleet([newLedger(A)], deps(), {
      concurrency: 1,
      onEvent: () => {
        calls++;
        throw new Error("window closed");
      },
    });
    expect(summary.minted).toBe(1);
    expect(calls).toBeGreaterThan(0);
  });
});
