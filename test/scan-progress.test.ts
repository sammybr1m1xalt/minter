// ── A scan that is working says so ──────────────────────────────────────────
//
// Before this, a log scan printed nothing until it ended: a 15m xlayer window
// arrived as one burst of 47 lines, and the same window took 20s, 55s, 75s and once
// over 100s depending on which endpoint answered. In the window that was a blank
// pane, a live child and a timer counting up — indistinguishable from a hang, which
// is exactly what got reported.
//
// The unit is small enough to test without a chain: a clock, a write, and the rule
// that a terminal gets one rewritten line while a pipe gets whole lines, sparingly.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { progressText, scanProgress } from "../src/scan-progress";

const ROOT = path.join(__dirname, "..");

function recorder() {
  const out: string[] = [];
  return { out, write: (t: string) => void out.push(t), text: () => out.join("") };
}

describe("what a page reports", () => {
  it("counts pages and says how far along it is", () => {
    expect(progressText("xlayer / 15m", 12, 45)).toBe("  scanning xlayer / 15m — 12/45 pages (26%)");
    expect(progressText("xlayer / 15m", 1, 273)).toContain("(0%)");
    expect(progressText("xlayer / 15m", 273, 273)).toContain("(100%)");
  });

  it("survives a total it was not given", () => {
    // Not reachable in a healthy scan, but a division by zero in a progress line
    // would print NaN over the operator's screen at the worst moment.
    expect(progressText("x", 3, 0)).toContain("(0%)");
  });
});

describe("in a terminal it is one line, rewritten", () => {
  it("writes a carriage return and no newline", () => {
    const r = recorder();
    let t = 0;
    const p = scanProgress("base / 15m", { tty: true, write: r.write, now: () => t });
    p.tick(1, 10);
    t += 100; // past the redraw interval, so both pages paint
    p.tick(5, 10);
    const text = r.text();
    expect(text.startsWith("\r  scanning base / 15m — 1/10 pages")).toBe(true);
    // One line, never a newline: a bar, not scrollback.
    expect(text.includes("\n")).toBe(false);
    expect(text.split("\r").length).toBe(3);
  });

  it("does not redraw faster than a terminal can be read", () => {
    const r = recorder();
    let t = 0;
    const p = scanProgress("base / 15m", { tty: true, write: r.write, now: () => t, ttyEveryMs: 100 });
    for (let i = 1; i <= 50; i++) { t += 10; p.tick(i, 50); }   // 50 pages in 500ms
    p.tick(50, 50);                                             // the last page always lands
    expect(r.out.length).toBeLessThan(12);
    expect(r.text()).toContain("50/50");
  });

  it("clears the line when the scan ends, however it ended", () => {
    const r = recorder();
    const p = scanProgress("base / 15m", { tty: true, write: r.write });
    p.tick(10, 10);
    p.done();
    const lines = r.out;
    expect(lines[lines.length - 1]).toMatch(/^\r\s+\r$/);
  });

  it("says nothing if it never started", () => {
    const r = recorder();
    const p = scanProgress("base / 15m", { tty: true, write: r.write });
    p.done();
    expect(r.out).toEqual([]);
  });
});

describe("in a pipe or the window it is whole lines, at most one every few seconds", () => {
  it("speaks on the first page, because silence is the question", () => {
    const r = recorder();
    let t = 0;
    const p = scanProgress("base / 15m", { tty: false, write: r.write, now: () => t, everyMs: 5000 });
    p.tick(1, 100);
    expect(r.text()).toBe("  scanning base / 15m — 1/100 pages (1%)\n");
  });

  it("stays quiet until the interval has passed", () => {
    const r = recorder();
    let t = 0;
    const p = scanProgress("base / 15m", { tty: false, write: r.write, now: () => t, everyMs: 5000 });
    p.tick(1, 100);
    t = 1000;
    p.tick(2, 100);
    t = 4999;
    p.tick(3, 100);
    expect(r.out.length).toBe(1);
    t = 5000;
    p.tick(4, 100);
    expect(r.out.length).toBe(2);
    expect(r.out[1]).toContain("4/100");
  });

  it("never writes a carriage return, because the window's pump splits on it", () => {
    const r = recorder();
    let t = 0;
    const p = scanProgress("base / 15m", { tty: false, write: r.write, now: () => t });
    for (let i = 1; i <= 40; i++) {
      t += 400;
      p.tick(i, 40);
    }
    expect(r.text().includes("\r")).toBe(false);
  });

  it("does not repeat the same line twice", () => {
    const r = recorder();
    let t = 0;
    const p = scanProgress("base / 15m", { tty: false, write: r.write, now: () => t, everyMs: 1000 });
    p.tick(1, 100);
    t = 5000;
    p.tick(1, 100); // same page, same text — a second identical line is noise
    expect(r.out.length).toBe(1);
  });
});

describe("the scan actually reports", () => {
  it("calls the hook for every page of both passes", () => {
    const src = fs.readFileSync(path.join(ROOT, "src/hot-cli.ts"), "utf8");
    // One pass for ERC-721's `from` position, one for the ERC-1155 shapes: both count.
    expect((src.match(/onProgress\?\.\(\+\+paged, pagesTotal\)/g) || []).length).toBe(2);
    expect(src).toContain("const pagesTotal = slices.length * LOG_SHAPES.length;");
  });

  it("and the caller clears the line before the table prints", () => {
    const src = fs.readFileSync(path.join(ROOT, "src/hot-cli.ts"), "utf8");
    expect(src).toMatch(/const progress = scanProgress\(`\$\{chain\.key\} \/ \$\{window\}`\)/);
    expect(src).toMatch(/finally \{\n(\s+\/\/[^\n]*\n)+\s+progress\.done\(\);/);
  });
});
