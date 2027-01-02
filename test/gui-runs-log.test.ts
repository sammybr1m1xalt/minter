// ── The ledger ──────────────────────────────────────────────────────────────
//
// The window forgets a run when it closes; this file does not. These tests are
// about the two ways a history betrays you: it claims a run that did not happen
// (a half-written or hand-edited line read as real) and it loses a run that did
// (an append that silently fails, or a trim that eats the newest line).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  KEPT_RUNS,
  appendRun,
  parseRunLine,
  recordFromJob,
  readRuns,
  runsLogPath,
  serializeRun,
  type RunRecord,
} from "../src/gui/runs-log";

const dirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minter-ledger-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function record(over: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "1700000000000",
    action: "challenge",
    argv: ["--challenge", "https://drop.test", "--chain", "ink"],
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_012_400,
    exitCode: 0,
    ...over,
  };
}

describe("one line per run", () => {
  it("writes a single JSON line with a fixed key order", () => {
    const line = serializeRun(record({ outcome: { minted: 2, wallets: 3, stopped: "goal-met" } }));
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toMatchObject({ action: "challenge", exitCode: 0 });
    expect(line.indexOf('"id"')).toBeLessThan(line.indexOf('"action"'));
    expect(line.indexOf('"action"')).toBeLessThan(line.indexOf('"argv"'));
  });

  it("round-trips through the parser unchanged", () => {
    const original = record({ exitCode: null, outcome: { minted: 0, sends: 4, refused: 2, wallets: 2, stopped: "sold-out" } });
    expect(parseRunLine(serializeRun(original))).toEqual(original);
  });

  it("drops keys it does not need rather than trusting the object", () => {
    const wire = serializeRun({ ...record(), passphrase: "hunter2" } as any);
    expect(wire).not.toContain("hunter2");
    expect(wire).not.toContain("passphrase");
  });
});

describe("a corrupt line cannot invent a run", () => {
  it("refuses each kind of damage", () => {
    const good = JSON.parse(serializeRun(record()));
    expect(parseRunLine("")).toBeNull();
    expect(parseRunLine("   ")).toBeNull();
    expect(parseRunLine('{"id":"1","action":"x"')).toBeNull(); // half written
    expect(parseRunLine(JSON.stringify({ ...good, exitCode: "0" }))).toBeNull();
    expect(parseRunLine(JSON.stringify({ ...good, startedAt: "yesterday" }))).toBeNull();
    expect(parseRunLine(JSON.stringify({ ...good, argv: "--only-a-string" }))).toBeNull();
    expect(parseRunLine(JSON.stringify({ ...good, id: "" }))).toBeNull();
    expect(parseRunLine("[]")).toBeNull();
    expect(parseRunLine("null")).toBeNull();
    expect(parseRunLine("not json at all")).toBeNull();
  });

  it("keeps a good run whose outcome is nonsense, minus the nonsense", () => {
    const good = JSON.parse(serializeRun(record()));
    const parsed = parseRunLine(JSON.stringify({ ...good, outcome: { minted: -1, refused: 2, stopped: 7 } }));
    expect(parsed).not.toBeNull();
    expect(parsed!.outcome).toEqual({ refused: 2 });
  });
});

describe("the file", () => {
  it("returns the last N runs, newest first", () => {
    const dir = tmp();
    for (let i = 0; i < 5; i++) {
      appendRun(dir, record({ id: String(i), startedAt: 1_700_000_000_000 + i * 1000, endedAt: 1_700_000_000_100 + i * 1000 }));
    }
    const runs = readRuns(dir, 3);
    expect(runs.map((r) => r.id)).toEqual(["4", "3", "2"]);
    expect(readRuns(dir, 10)).toHaveLength(5);
  });

  it("creates its directory, so a first run has somewhere to write", () => {
    const dir = path.join(tmp(), "nested", "state");
    expect(appendRun(dir, record())).toBe(true);
    expect(fs.existsSync(runsLogPath(dir))).toBe(true);
  });

  it("is a first run, not an error, when there is no file yet", () => {
    expect(readRuns(tmp(), 5)).toEqual([]);
  });

  it("skips a corrupt line but keeps every good one around it", () => {
    const dir = tmp();
    appendRun(dir, record({ id: "a" }));
    fs.appendFileSync(runsLogPath(dir), "{ this line was hand-edited\n");
    appendRun(dir, record({ id: "b" }));
    expect(readRuns(dir, 10).map((r) => r.id)).toEqual(["b", "a"]);
  });

  it("cannot grow without limit, and the newest run is the one that survives", () => {
    // The bound is bytes, not lines: a run costs one `stat`, and the rewrite happens
    // only once the file has passed the mark. That is the guarantee worth pinning —
    // the file stays finite — while the newest run is never the thing trimmed away.
    const dir = tmp();
    const long = Array.from({ length: 40 }, (_, i) => `0x${String(i).padStart(60, "0")}`);
    for (let i = 0; i < 400; i++) {
      appendRun(dir, record({ id: String(i), argv: ["--challenge", "https://drop.test", ...long] }), 50);
    }
    const lines = fs.readFileSync(runsLogPath(dir), "utf8").split("\n").filter(Boolean);
    const bytes = fs.statSync(runsLogPath(dir)).size;
    expect(bytes).toBeLessThan(256 * 1024 + 4096);
    expect(lines.length).toBeLessThan(400);
    const runs = readRuns(dir, 500);
    expect(runs[0].id).toBe("399");
    expect(runs).toHaveLength(Math.min(500, lines.length));
  });

  it("says so, without throwing, when the disk refuses", () => {
    // A ledger is a record of the work, never a precondition for it.
    const dir = tmp();
    const file = runsLogPath(dir);
    fs.mkdirSync(file, { recursive: true }); // a directory where the file should be
    expect(() => appendRun(dir, record())).not.toThrow();
    expect(appendRun(dir, record())).toBe(false);
    expect(readRuns(dir, 5)).toEqual([]);
  });
});

describe("what it is for", () => {
  it("answers 'how did last night's fleet do' without the window", () => {
    // The reason the file exists: after a drop, the only question is which wallets
    // ended with a token, and the console that showed it is closed.
    const dir = tmp();
    appendRun(dir, record({ id: "1", outcome: { minted: 1, wallets: 2, refused: 1, stopped: "sold-out" } }));
    const [run] = readRuns(dir, 1);
    expect(run.outcome).toEqual({ minted: 1, wallets: 2, refused: 1, stopped: "sold-out" });
    expect(run.argv).toContain("--challenge");
  });
});

describe("from a finished job", () => {
  it("dates a killed run even though the child never reported an end", () => {
    const job = { id: "j1", actionId: "challenge", argv: ["--challenge", "u"], startedAt: 1000, endedAt: null, exitCode: null };
    const rec = recordFromJob(job, undefined, 5000);
    expect(rec.endedAt).toBe(5000);
    expect(rec.exitCode).toBeNull();
    expect(rec.outcome).toBeUndefined();
  });

  it("carries the run's own numbers, and copies the argv rather than sharing it", () => {
    const argv = ["--challenge", "u"];
    const rec = recordFromJob({ id: "j2", actionId: "challenge", argv, startedAt: 1, endedAt: 2, exitCode: 0 }, { minted: 1, wallets: 2, stopped: "sold-out" });
    expect(rec.outcome).toEqual({ minted: 1, wallets: 2, stopped: "sold-out" });
    argv.push("--later");
    expect(rec.argv).toHaveLength(2);
  });

  it("writes a line the reader accepts, unchanged", () => {
    const rec = recordFromJob({ id: "j3", actionId: "mints", argv: [], startedAt: 1, endedAt: 2, exitCode: 3 }, { sends: 4 });
    expect(parseRunLine(serializeRun(rec))).toEqual(rec);
  });
});
