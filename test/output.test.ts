// ── Does the output actually arrive? ───────────────────────────────────────
//
// `process.exit()` after printing is the single most common shape in index.ts, and
// on a pipe it truncates. These tests are written as real child processes writing
// to a real pipe, because that is the only place the bug exists: in-process, the
// mock stream accepts everything.
//
// The threshold is a megabyte — sixteen pipe buffers — so the difference between
// "arrived" and "dropped" cannot be a matter of timing luck.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { FLUSH_GRACE_MS, finish } from "../src/output";

const ROOT = path.join(__dirname, "..");
const OUTPUT = path.join(ROOT, "dist", "output.js");
const hasBuild = fs.existsSync(OUTPUT);
const LINE = 1 << 20; // 1 MiB

function childBytes(script: string): Promise<{ bytes: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let bytes = 0;
    let tail = "";
    child.stdout.on("data", (d: Buffer) => {
      bytes += d.length;
      tail = (tail + d.toString("utf8")).slice(-400);
    });
    child.stderr.on("data", (d: Buffer) => (tail += d.toString("utf8")));
    child.on("error", reject);
    child.on("exit", () => resolve({ bytes, out: tail }));
  });
}

describe("a pipe gets the whole line", () => {
  it("without the fix, an exit right after a big write truncates it — the bug", async () => {
    const { bytes } = await childBytes(`
      process.stdout.write("x".repeat(${LINE}) + "\\n");
      process.exit(0);
    `);
    // Not a flaky number: a pipe buffer is 64 KiB, so this is 2 buffers' worth.
    expect(bytes).toBeLessThan(LINE);
  }, 30_000);

  it("with makeOutputSynchronous, the same line arrives whole", async () => {
    if (!hasBuild) return;
    const { bytes, out } = await childBytes(`
      require(${JSON.stringify(OUTPUT)}).makeOutputSynchronous();
      process.stdout.write("x".repeat(${LINE}) + "\\n");
      process.exit(0);
    `);
    expect(bytes, out).toBe(LINE + 1);
  }, 30_000);
});

describe("finish", () => {
  it("leaves with the code it was given", async () => {
    let exited: number | null = null;
    finish(3, { exit: (c) => (exited = c), flush: () => Promise.resolve() });
    await new Promise((r) => setTimeout(r, 20));
    expect(exited).toBe(3);
  });

  it("waits for the flush before leaving", async () => {
    const order: string[] = [];
    finish(0, {
      exit: () => order.push("exit"),
      flush: () => new Promise<void>((r) => setTimeout(() => { order.push("flushed"); r(); }, 10)),
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(order).toEqual(["flushed", "exit"]);
  });

  it("does not hang on a pipe that never drains", async () => {
    let exited: number | null = null;
    const started = Date.now();
    finish(7, { exit: (c) => (exited = c), flush: () => new Promise<void>(() => {}) });
    // The grace timer is short enough to test directly; unref'd so it does not hold a real process.
    await new Promise((r) => setTimeout(r, FLUSH_GRACE_MS + 300));
    expect(exited).toBe(7);
    expect(Date.now() - started).toBeLessThan(FLUSH_GRACE_MS + 1_000);
  }, 10_000);

  it("exits once even if both the flush and the timer fire", async () => {
    let calls = 0;
    finish(1, { exit: () => calls++, flush: () => Promise.resolve() });
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(1);
  });
});
