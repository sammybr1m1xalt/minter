// ── A run that can describe itself ──────────────────────────────────────────
//
// The window draws its fleet table from these objects and from nothing else, so
// the parser is the contract: strict on the way in (an unknown type is ignored,
// not half-rendered), and unable to take a run down on the way out (a closed pipe
// must not stop a wallet from minting).

import { describe, expect, it } from "vitest";
import {
  RUN_EVENT_TYPES,
  createEventSink,
  parseRunEvent,
  serializeRunEvent,
  type RunEvent,
} from "../src/run-events";

const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

describe("parseRunEvent", () => {
  it("round-trips every event type it claims to support", () => {
    const events: RunEvent[] = [
      { t: "run-start", at: 1, action: "challenge", wallets: [{ address: A, goal: 1 }], parallel: 3 },
      { t: "wallet", at: 2, wallet: A, state: "solving", minted: 0, goal: 1 },
      { t: "note", at: 3, wallet: A, line: "solve 1/5 failed: expired" },
      { t: "voucher-refused", at: 4, wallet: A, reason: "voucher spent" },
      { t: "mint", at: 5, wallet: A, tokenId: "42", block: 7, hash: "0xabc", minted: 1, goal: 1 },
      { t: "wallet-end", at: 6, wallet: A, state: "confirmed", minted: 1, goal: 1 },
      { t: "run-end", at: 7, minted: 1, sends: 1, refused: 0, stopped: "goal-met", elapsedMs: 900 },
    ];
    for (const event of events) {
      expect(parseRunEvent(serializeRunEvent(event))).toEqual(event);
    }
    // Every declared type appears above, so this test cannot fall behind the union.
    expect(new Set(events.map((e) => e.t))).toEqual(new Set(RUN_EVENT_TYPES));
  });

  it("ignores prose, junk, arrays and an unknown future type", () => {
    expect(parseRunEvent("  ↳ voucher: value 0 ETH · expiry 1798890467")).toBeNull();
    expect(parseRunEvent("{not json")).toBeNull();
    expect(parseRunEvent("[1,2,3]")).toBeNull();
    expect(parseRunEvent('{"t":"telemetry-from-the-future"}')).toBeNull();
    expect(parseRunEvent("")).toBeNull();
    expect(parseRunEvent("null")).toBeNull();
  });

  it("refuses an absurdly long line rather than parsing a megabyte of junk", () => {
    const huge = '{"t":"note","line":"' + "x".repeat(9000) + '"}';
    expect(parseRunEvent(huge)).toBeNull();
  });

  it("does not accept an event type from a nested object by accident", () => {
    expect(parseRunEvent('{"t":["mint"]}')).toBeNull();
  });
});

describe("createEventSink", () => {
  it("writes one line per event, with no colour or padding", () => {
    const written: string[] = [];
    const sink = createEventSink((line) => written.push(line), () => 1234);
    sink.emit({ t: "wallet", at: 5, wallet: A, state: "sending", minted: 0, goal: 1 });
    expect(written).toHaveLength(1);
    expect(written[0]).toBe('{"t":"wallet","at":5,"wallet":"' + A + '","state":"sending","minted":0,"goal":1}');
    expect(written[0]).not.toMatch(/\u001b\[/);
    expect(written[0]).not.toMatch(/\n/);
  });

  it("stamps `at` when the caller does not", () => {
    const written: string[] = [];
    const sink = createEventSink((line) => written.push(line), () => 999);
    sink.emitPartial({ t: "run-end", minted: 0, sends: 0, refused: 0, stopped: "all-failed", elapsedMs: 5 } as any);
    expect(JSON.parse(written[0])).toMatchObject({ t: "run-end", at: 999 });
  });

  it("never lets a broken sink stop a run", () => {
    const sink = createEventSink(() => {
      throw new Error("EPIPE: the window went away");
    });
    expect(() => sink.emit({ t: "run-end", at: 1, minted: 0, sends: 0, refused: 0, stopped: "goal-met", elapsedMs: 1 })).not.toThrow();
    expect(() => sink.emitPartial({ t: "note", wallet: A, line: "x" } as any)).not.toThrow();
  });
});
