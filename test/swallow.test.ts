import { beforeEach, describe, expect, it } from "vitest";
import {
  droppedSwallows,
  formatSwallowed,
  recentSwallows,
  resetSwallows,
  setSwallowCapacity,
  swallow,
  swallowWith,
  swallowedCount,
} from "../src/swallow";

beforeEach(() => {
  setSwallowCapacity(200);
  resetSwallows();
});

describe("swallow", () => {
  it("returns null so it can be the whole body of a catch", () => {
    expect(swallow(new Error("boom"), "x.ts:y")).toBeNull();
  });

  it("records the context, message and code", () => {
    const e: any = new Error("rate limited");
    e.code = 429;
    swallow(e, "rpc.ts:probe");
    const [got] = recentSwallows();
    expect(got.ctx).toBe("rpc.ts:probe");
    expect(got.message).toBe("rate limited");
    expect(got.code).toBe("429");
    expect(got.where).toMatch(/swallow\.test/);
  });

  it("describes json-rpc error objects, including revert data", () => {
    swallow({ message: "execution reverted", code: -32000, data: "0xdeadbeef" }, "c.ts:d");
    const [got] = recentSwallows();
    expect(got.message).toContain("execution reverted");
    expect(got.message).toContain("0xdeadbeef");
    expect(got.code).toBe("-32000");
  });

  it("records a thrown string and a thrown null without raising", () => {
    swallow("plain string", "a");
    swallow(null, "b");
    swallow(undefined, "c");
    expect(recentSwallows().map((s) => s.ctx)).toEqual(["a", "b", "c"]);
  });

  it("does not throw on a value whose getters blow up", () => {
    const hostile = {
      get message(): string {
        throw new Error("nope");
      },
    };
    expect(() => swallow(hostile, "hostile")).not.toThrow();
    expect(recentSwallows()).toHaveLength(1);
  });

  it("keeps the newest entries when the ring is full, and counts the evictions", () => {
    setSwallowCapacity(3);
    for (const n of [1, 2, 3, 4, 5]) swallow(new Error(`e${n}`), `ctx${n}`);
    expect(recentSwallows().map((s) => s.ctx)).toEqual(["ctx3", "ctx4", "ctx5"]);
    expect(swallowedCount()).toBe(5);
    expect(droppedSwallows()).toBe(2);
  });
});

describe("swallowWith", () => {
  it("records and substitutes a fallback", () => {
    expect(swallowWith(new Error("x"), "p.ts", 7)).toBe(7);
    expect(recentSwallows()).toHaveLength(1);
  });
});

describe("formatSwallowed", () => {
  it("is empty when nothing was swallowed, so --debug can say 'none'", () => {
    expect(formatSwallowed()).toBe("");
  });

  it("names the context, the message and the eviction count", () => {
    setSwallowCapacity(1);
    swallow(new Error("first"), "a.ts:x");
    swallow(new Error("second"), "b.ts:y");
    const text = formatSwallowed();
    expect(text).toContain("b.ts:y: second");
    expect(text).toContain("evicted");
    expect(text).not.toContain("first");
  });

  it("caps the entries it prints", () => {
    for (let i = 0; i < 20; i++) swallow(new Error(`e${i}`), `c${i}`);
    const text = formatSwallowed({ limit: 5 });
    expect(text.split("\n")[0]).toContain("5 of 20");
    expect(text).toContain("e19");
    expect(text).not.toContain("e14:");
  });

  it("collapses repeats of the same context and message", () => {
    for (let i = 0; i < 4; i++) swallow(new Error("execution reverted"), "classify.ts:tryCall");
    swallow(new Error("HTTP 503"), "site.ts:get");
    const text = formatSwallowed();
    expect(text).toContain("classify.ts:tryCall: execution reverted (4×)");
    expect(text.split("\n")).toHaveLength(3); // header + 2 distinct
  });

  it("keeps the stack line opt-in", () => {
    swallow(new Error("boom"), "a.ts:b");
    expect(formatSwallowed()).not.toMatch(/swallow\.test/);
    expect(formatSwallowed({ stack: true })).toMatch(/swallow\.test/);
  });
});
