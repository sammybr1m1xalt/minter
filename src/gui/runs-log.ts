// ── What happened, after the window is gone ─────────────────────────────────
//
// The console keeps a run for as long as the window is open. A drop is judged
// afterwards — which wallets got a token, which one was capped, what it cost — and
// by then the transcript is closed, or the machine has restarted, or the operator
// wants last night's run beside tonight's.
//
// So every run is appended to one line of a local JSONL file. One line per run, in
// time order, and reading it back is reading the last N lines: no index, no
// database, no migration, and a file a person can open. That is the whole design,
// and it is deliberate — a history that needs its own tooling to read is a history
// nobody consults.
//
// Nothing here throws at the caller. A ledger is a record of the work, never a
// precondition for it: a full disk must not stop a mint, and a corrupt line must
// not hide the runs around it.

import * as fs from "node:fs";
import * as path from "node:path";

/** One finished run, as it is written to disk. */
export interface RunRecord {
  /** Stable id: the epoch ms the run started, so lines sort by file order too. */
  id: string;
  /** The action id (`challenge`, `mints`, …). */
  action: string;
  /** The child's argv, verbatim, without the interpreter. */
  argv: string[];
  startedAt: number;
  endedAt: number;
  /** null means the process was killed or the window closed under it. */
  exitCode: number | null;
  /** What the run said about itself, when it had an event stream. */
  outcome?: {
    minted?: number;
    sends?: number;
    refused?: number;
    stopped?: string;
    wallets?: number;
  };
}

/**
 * How many runs the file keeps before the oldest are dropped.
 *
 * Enforced when the file passes 256 KB (one `stat` per append, a rewrite only past
 * the mark), so the real bound is bytes: the file cannot grow without limit, and it
 * holds at least this many runs. Both matter — a history too short is useless, and
 * one that grows forever is rude.
 */
export const KEPT_RUNS = 500;

/** How much of the file is read to answer "the last 20 runs". */
const READ_BYTES = 512 * 1024;

export function runsLogPath(stateDir: string): string {
  return path.join(stateDir, "runs.jsonl");
}

export function serializeRun(record: RunRecord): string {
  // Fixed key order, one line, no newlines inside: a file that can be `tail`ed and
  // `jq`ed without a schema document.
  const wire: Record<string, unknown> = {
    id: record.id,
    action: record.action,
    argv: record.argv,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    exitCode: record.exitCode,
  };
  if (record.outcome) {
    const o: Record<string, unknown> = {};
    for (const key of ["minted", "sends", "refused", "stopped", "wallets"] as const) {
      if (record.outcome[key] !== undefined) o[key] = record.outcome[key];
    }
    if (Object.keys(o).length) wire.outcome = o;
  }
  return JSON.stringify(wire);
}

/**
 * Parse one line, strictly.
 *
 * A line with the wrong shape is `null`, not a half-filled row: a history that
 * silently shows a run with no exit code is worse than one that shows 19 of 20
 * runs. Anything hand-edited into nonsense simply drops out.
 */
export function parseRunLine(line: string): RunRecord | null {
  const text = String(line || "").trim();
  if (!text || text.length > 64 * 1024) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !v.id) return null;
  if (typeof v.action !== "string" || !v.action) return null;
  if (!Array.isArray(v.argv) || !v.argv.every((a) => typeof a === "string")) return null;
  if (typeof v.startedAt !== "number" || !Number.isFinite(v.startedAt)) return null;
  if (typeof v.endedAt !== "number" || !Number.isFinite(v.endedAt)) return null;
  if (!(v.exitCode === null || (typeof v.exitCode === "number" && Number.isFinite(v.exitCode)))) return null;

  const record: RunRecord = {
    id: v.id,
    action: v.action,
    argv: v.argv as string[],
    startedAt: v.startedAt,
    endedAt: v.endedAt,
    exitCode: v.exitCode as number | null,
  };
  if (v.outcome && typeof v.outcome === "object" && !Array.isArray(v.outcome)) {
    const o = v.outcome as Record<string, unknown>;
    const outcome: NonNullable<RunRecord["outcome"]> = {};
    for (const key of ["minted", "sends", "refused", "wallets"] as const) {
      const n = o[key];
      if (typeof n === "number" && Number.isFinite(n) && n >= 0) outcome[key] = n;
    }
    if (typeof o.stopped === "string" && o.stopped) outcome.stopped = o.stopped;
    if (Object.keys(outcome).length) record.outcome = outcome;
  }
  return record;
}

/**
 * Append one run. Returns whether the line reached the disk.
 *
 * The caller gets a boolean instead of an exception on purpose: the window says
 * "not recorded" in that case and carries on, because the run is the point and the
 * record is the convenience.
 */
export function appendRun(stateDir: string, record: RunRecord, keep = KEPT_RUNS): boolean {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const file = runsLogPath(stateDir);
    fs.appendFileSync(file, serializeRun(record) + "\n", "utf8");
    trimIfLong(file, keep);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Keep the file bounded.
 *
 * Checked by size rather than by counting lines on every append: a run costs one
 * `stat`, and the rewrite only happens once the file has grown past the mark.
 */
function trimIfLong(file: string, keep: number): void {
  try {
    if (fs.statSync(file).size < 256 * 1024) return;
    const all = readLines(file);
    if (all.length <= keep) return;
    const kept = all.slice(-keep);
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, kept.join("\n") + "\n", "utf8");
    fs.renameSync(tmp, file);
  } catch (e) {
    /* a ledger that could not be trimmed is still a ledger */
  }
}

function readLines(file: string): string[] {
  const text = fs.readFileSync(file, "utf8");
  return text.split("\n").filter((line) => line.trim().length > 0);
}

/**
 * Turn a finished job into a record.
 *
 * Kept here, next to the file format, so the shape written by the window is the
 * shape the tests assert — rather than the same object literal written twice and
 * drifting.
 */
export function recordFromJob(
  job: { id: string; actionId: string; argv: string[]; startedAt: number; endedAt: number | null; exitCode: number | null },
  outcome?: RunRecord["outcome"],
  now = Date.now()
): RunRecord {
  const record: RunRecord = {
    id: job.id,
    action: job.actionId,
    argv: job.argv.slice(),
    startedAt: job.startedAt,
    // A killed child may have no end time of its own; the ledger still dates it.
    endedAt: job.endedAt ?? now,
    exitCode: job.exitCode,
  };
  if (outcome && Object.keys(outcome).length) record.outcome = outcome;
  return record;
}

/** The last `limit` runs, newest first. Unreadable or corrupt lines are skipped. */
export function readRuns(stateDir: string, limit = 20): RunRecord[] {
  const want = Math.max(1, Math.min(500, Math.floor(limit) || 20));
  try {
    const file = runsLogPath(stateDir);
    let text: string;
    const size = fs.statSync(file).size;
    if (size > READ_BYTES) {
      // Only the tail is needed, and a long history should not be read into memory
      // to show twenty rows.
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(READ_BYTES);
        fs.readSync(fd, buf, 0, READ_BYTES, size - READ_BYTES);
        text = buf.toString("utf8");
        // The first line is probably cut in half; drop it.
        text = text.slice(text.indexOf("\n") + 1);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      text = fs.readFileSync(file, "utf8");
    }
    const records: RunRecord[] = [];
    for (const line of text.split("\n")) {
      const record = parseRunLine(line);
      if (record) records.push(record);
    }
    return records.reverse().slice(0, want);
  } catch (e) {
    // No file yet is not an error: it is a first run.
    return [];
  }
}
