// ── The fleet panel reads an event stream, not prose ────────────────────────
//
// The rules that matter here are all about not lying to the operator: a
// duplicated event must not double-count a mint, a stale state must not un-mint a
// wallet, an unknown line must be ignored rather than half-rendered, and the
// headline must answer "did this run work?" without the reader scrolling.

import { describe, expect, it } from "vitest";
import Fleet from "../src/gui/app/renderer/fleet.js";

const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const line = (obj: unknown) => JSON.stringify(obj);

function started() {
  const state = Fleet.createState();
  Fleet.apply(state, {
    t: "run-start",
    at: 1,
    action: "challenge",
    wallets: [
      { address: A, goal: 1 },
      { address: B, goal: 1 },
    ],
    parallel: 3,
  });
  return state;
}

describe("parsing", () => {
  it("accepts a known event and rejects prose, junk and unknown types", () => {
    expect(Fleet.parseEvent(line({ t: "wallet", wallet: A, state: "solving" }))).toMatchObject({ t: "wallet" });
    expect(Fleet.parseEvent("  ↳ voucher: value 0 ETH")).toBeNull();
    expect(Fleet.parseEvent("{not json")).toBeNull();
    expect(Fleet.parseEvent(line({ t: "future-event", wallet: A }))).toBeNull();
    expect(Fleet.parseEvent(line([1, 2, 3]))).toBeNull();
    expect(Fleet.parseEvent("")).toBeNull();
  });

  it("ignores a JSON line that is not an event, so a printed table cannot fake one", () => {
    const state = Fleet.createState();
    Fleet.applyLines(state, [line({ some: "object" }), "plain text", line({ t: "run-end", stopped: "goal-met" })]);
    expect(state.started).toBe(false);
    expect(state.stopped).toBe("goal-met");
  });
});

describe("a wallet's life", () => {
  it("follows solve → simulate → send → confirm, and keeps the token", () => {
    const state = started();
    Fleet.applyLines(state, [
      line({ t: "wallet", at: 2, wallet: A, state: "solving", minted: 0, goal: 1 }),
      line({ t: "wallet", at: 3, wallet: A, state: "simulating", minted: 0, goal: 1 }),
      line({ t: "wallet", at: 4, wallet: A, state: "sending", minted: 0, goal: 1 }),
      line({ t: "mint", at: 5, wallet: A, tokenId: "42", block: 65391764, hash: "0xabc", minted: 1, goal: 1 }),
      line({ t: "wallet-end", at: 6, wallet: A, state: "confirmed", minted: 1, goal: 1 }),
    ]);
    const [row] = Fleet.rows(state);
    expect(row.state).toBe("confirmed");
    expect(row.minted).toBe(1);
    expect(Fleet.tokenLabel(row)).toBe("42");
    expect(Fleet.blockLabel(row)).toBe("65391764");
    expect(state.minted).toBe(1);
  });

  it("does not double-count a resent mint event", () => {
    const state = started();
    const mint = { t: "mint", at: 5, wallet: A, tokenId: "7", block: 10, hash: "0xdead", minted: 1, goal: 1 };
    Fleet.applyLines(state, [line(mint), line(mint)]);
    expect(state.minted).toBe(1);
    expect(Fleet.tokenLabel(Fleet.rows(state)[0])).toBe("7");
  });

  it("takes the higher mint count, so a stale event cannot un-mint a wallet", () => {
    const state = started();
    Fleet.applyLines(state, [
      line({ t: "wallet", at: 1, wallet: A, state: "sending", minted: 2, goal: 2 }),
      line({ t: "wallet", at: 2, wallet: A, state: "solving", minted: 0, goal: 2 }),
    ]);
    expect(Fleet.rows(state)[0].minted).toBe(2);
  });

  it("records a refused voucher as a note, not as a failure", () => {
    const state = started();
    Fleet.applyLines(state, [
      line({ t: "voucher-refused", at: 1, wallet: B, reason: "voucher already spent" }),
      line({ t: "wallet-end", at: 2, wallet: B, state: "confirmed", minted: 1, goal: 1 }),
    ]);
    const row = Fleet.rows(state)[1];
    expect(row.refused).toBe(1);
    expect(row.notes.join(" ")).toMatch(/already spent/);
    expect(row.state).toBe("confirmed");
    expect(state.refused).toBe(1);
  });

  it("treats a wallet event as proof of a run, if run-start was never seen", () => {
    // A window that attached late must not print "no fleet run yet" over a table of
    // live rows.
    const state = Fleet.createState();
    Fleet.apply(state, { t: "wallet", at: 1, wallet: A, state: "sending", minted: 0, goal: 1 });
    expect(state.started).toBe(true);
    expect(Fleet.rows(state)).toHaveLength(1);
    expect(Fleet.headline(state)).toMatch(/0 mint\(s\) from 0\/1 wallet/);
  });

  it("keeps notes bounded, so a stuck wallet cannot flood the panel", () => {
    const state = started();
    for (let i = 0; i < 20; i++) Fleet.apply(state, { t: "note", at: i, wallet: A, line: `attempt ${i}` });
    const notes = Fleet.rows(state)[0].notes;
    expect(notes.length).toBeLessThanOrEqual(6);
    expect(notes[notes.length - 1]).toBe("attempt 19");
  });
});

describe("the headline", () => {
  it("says nothing has run before anything has run", () => {
    expect(Fleet.headline(Fleet.createState())).toBe("no fleet run yet");
  });

  it("answers the only question that matters, while the run is live", () => {
    const state = started();
    Fleet.applyLines(state, [
      line({ t: "mint", at: 1, wallet: A, tokenId: "1", block: 5, hash: "0x1", minted: 1, goal: 1 }),
    ]);
    expect(Fleet.headline(state)).toBe("1 mint(s) from 1/2 wallet(s) · running");
  });

  it("names the stop reason once the run ends", () => {
    const state = started();
    Fleet.applyLines(state, [
      line({ t: "mint", at: 1, wallet: A, tokenId: "1", block: 5, hash: "0x1", minted: 1, goal: 1 }),
      line({ t: "wallet-end", at: 2, wallet: B, state: "given-up", minted: 0, goal: 1, reason: "sold out" }),
      line({ t: "run-end", at: 3, minted: 1, sends: 1, refused: 0, stopped: "sold-out", elapsedMs: 4210 }),
    ]);
    expect(Fleet.headline(state)).toBe("1 mint(s) from 1/2 wallet(s) · stopped: sold-out");
    expect(Fleet.totals(state)).toMatchObject({ wallets: 2, withToken: 1, failed: 1, done: true });
    expect(state.elapsedMs).toBe(4210);
  });
});

describe("row presentation", () => {
  it("gives every state a level, so the panel can colour a glance", () => {
    expect(Fleet.stateLevel("confirmed")).toBe("ok");
    expect(Fleet.stateLevel("failed")).toBe("bad");
    expect(Fleet.stateLevel("given-up")).toBe("bad");
    expect(Fleet.stateLevel("sending")).toBe("busy");
    expect(Fleet.stateLevel("queued")).toBe("idle");
  });

  it("shortens an address enough to fit a column but stays recognisable", () => {
    expect(Fleet.shortAddress(A)).toBe("0xaaaa…aaaa");
    expect(Fleet.shortAddress("0x1234")).toBe("0x1234");
  });
});
