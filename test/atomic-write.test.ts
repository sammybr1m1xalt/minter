// ── Writes that a crash cannot leave half-done ──────────────────────────────
//
// The report this closes: `.env`, the OpenSea key pool, the quota file and the
// session caches were written with a plain `writeFileSync`, which truncates
// first and writes second. A kill or a full disk between the two leaves a file
// that still opens — and reads as "no PRIVATE_KEY", "no keys", "no session".
//
// What is tested: the new bytes land, the old bytes survive a failed write, the
// mode is not widened, and no temp file is left behind to be mistaken for the
// real one.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFileAtomic, writeJsonAtomic } from "../src/atomic-write";

const dirs: string[] = [];
function tmpdir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "minter-atomic-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("writeFileAtomic", () => {
  it("writes the bytes it was given", () => {
    const file = path.join(tmpdir(), "notes.txt");
    writeFileAtomic(file, "hello\n");
    expect(fs.readFileSync(file, "utf8")).toBe("hello\n");
  });

  it("creates the directory it writes into", () => {
    const file = path.join(tmpdir(), "deep", "nested", "state.json");
    writeFileAtomic(file, "{}\n");
    expect(fs.existsSync(file)).toBe(true);
  });

  it("never widens a secret's mode, whatever the umask says", () => {
    const file = path.join(tmpdir(), "wallets.json");
    fs.writeFileSync(file, "old", { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    writeFileAtomic(file, "new");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("honours an explicit mode for a file that does not exist yet", () => {
    const file = path.join(tmpdir(), "fresh.json");
    writeFileAtomic(file, "{}", { mode: 0o600 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("leaves no temp file behind", () => {
    const d = tmpdir();
    writeFileAtomic(path.join(d, "a.txt"), "one");
    writeFileAtomic(path.join(d, "a.txt"), "two");
    expect(fs.readdirSync(d)).toEqual(["a.txt"]);
  });

  it("fails loudly, cleans up, and does not touch what is already there", () => {
    // The property that matters: a write that cannot be completed is a no-op
    // that throws — never a truncated target. Forced here without mocks by
    // making the destination a non-empty directory, which rename(2) refuses.
    const d = tmpdir();
    const file = path.join(d, "state.json");
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, "keep.txt"), "keep");

    expect(() => writeFileAtomic(file, '{"lost":true}')).toThrow();

    expect(fs.readFileSync(path.join(file, "keep.txt"), "utf8")).toBe("keep");
    // And it cleaned up after itself rather than leaving a sibling that looks real.
    expect(fs.readdirSync(d)).toEqual(["state.json"]);
  });
});

describe("writeJsonAtomic", () => {
  it("writes an object a reader can parse back", () => {
    const file = path.join(tmpdir(), "pool.json");
    writeJsonAtomic(file, { keys: ["a", "b"], n: 2 });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ keys: ["a", "b"], n: 2 });
  });

  it("ends with a newline, so a diff of the file is a diff of one line", () => {
    const file = path.join(tmpdir(), "pool.json");
    writeJsonAtomic(file, { a: 1 });
    expect(fs.readFileSync(file, "utf8").endsWith("\n")).toBe(true);
  });

  it("refuses to write a value JSON cannot represent, before touching the target", () => {
    const file = path.join(tmpdir(), "pool.json");
    writeJsonAtomic(file, { ok: true });
    const cyclic: any = {};
    cyclic.self = cyclic;
    expect(() => writeJsonAtomic(file, cyclic)).toThrow();
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ ok: true });
  });
});
