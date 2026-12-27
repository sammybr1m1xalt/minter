// ── Invocation record ────────────────────────────────────────────────────────
//
// The run logger attaches after flag parsing, so a run that dies earlier — a
// wallet-file command, --doctor, or an abort at the passphrase prompt — leaves
// no trace at all. That is how a run can "happen" with nothing to read back.
//
// This is the safety net: one append-only line at the very start of main(),
// and one on exit. It carries the arguments as typed and the exit status, so
// "did I run it, and with what" is always answerable even when the full log
// never gets written. It is deliberately separate from the run logs — this
// file only ever grows, and `--logger` does not need to parse it.

import * as fs from "fs";
import * as path from "path";
import { redactArgv } from "./logger";
import { swallow } from "./swallow";

function logDir(): string {
  const moduleDir = __dirname;
  const repoRoot = moduleDir.endsWith("dist") ? path.dirname(moduleDir) : moduleDir;
  return path.resolve(repoRoot, ".minter-logs");
}

function logPath(): string {
  return path.join(logDir(), "invocations.log");
}

let dirReady = false;

/**
 * Create the log directory once.
 *
 * appendFileSync does not create missing directories, so on a fresh clone every
 * invocation line failed with ENOENT and was swallowed — the whole invocation
 * history, and `--logger` with it, silently did not exist. Found by asking the
 * new `--debug` dump which errors were being swallowed.
 */
function ensureLogDir(): void {
  if (dirReady) return;
  fs.mkdirSync(logDir(), { recursive: true, mode: 0o700 });
  dirReady = true;
}

/** Append one line. Never throws: a diagnostic must not stop a run. */
export function appendInvocation(line: string): void {
  try {
    ensureLogDir();
    fs.appendFileSync(logPath(), `${new Date().toISOString()}  ${line}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch (e) {
    swallow(e, "invocation-log.ts:appendInvocation");
    // No log directory, read-only disk — the run must still proceed.
  }
}

export function recordInvocationStart(argv: string[]): void {
  const args = redactArgv(argv).join(" ");
  appendInvocation(`START  ${args || "(no arguments)"}`);
}

export function recordInvocationEnd(code: number): void {
  appendInvocation(`EXIT   code=${code}`);
}
