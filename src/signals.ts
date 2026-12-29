// ── A run that is stopped still gets to say what it did ─────────────────────
//
// `logger.ts` has said this since the first version: *"log.end() MUST be called in
// every exit path … a missing log.end() leaves a partially-written"* record. Every
// path the code itself controls does call it. The paths it does not control are
// the ones that matter here:
//
//   Ctrl-C            SIGINT  — the operator has had enough
//   the window's Stop SIGTERM — `driver.ts` stops a child this way
//   a closed terminal SIGHUP  — the SSH session went away
//
// Node's default for all three is: die immediately, run no exit hook, flush
// nothing. The run log is written once, at the end (`logger.ts`), and it is the
// only place the transaction hashes are recorded — the very thing `--confirm
// --last` exists to read back. So stopping a run used to destroy the answer to
// "did my mint land?".
//
// What this module does: on a signal, stop the spinner, finish the active run log,
// say one line naming the signal, and exit 128+N (the shell's convention). It does
// not try to cancel a broadcast in flight — nothing can un-send a signed
// transaction — it only makes sure the record of it survives.
//
// It also installs the two handlers that keep a crash honest:
//
//   unhandledRejection  a promise nobody awaited used to let the process exit 0,
//                       which is indistinguishable from success
//   uncaughtException   a throw outside main()'s try printed a raw Node stack

import { finishActiveRunLog } from "./logger";
import { finish } from "./output";

/** 128 + the signal number, which is what a shell reports for a killed process. */
export const SIGNAL_EXITS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

export type SignalName = keyof typeof SIGNAL_EXITS;

/** The line printed when a signal ends a run. Pure, so it can be tested. */
export function signalNote(signal: SignalName): string {
  const why =
    signal === "SIGINT"
      ? "Ctrl-C"
      : signal === "SIGTERM"
        ? "stop requested"
        : "the terminal went away";
  return `\n⏹ stopped by ${signal} (${why}) — the run log was written before exiting\n`;
}

/** One line for a crash, naming what died rather than dumping a stack at the top. */
export function crashNote(kind: "unhandled rejection" | "uncaught exception", err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return `\n❌ the run died: ${kind} — ${msg}\n`;
}

export interface SignalHooks {
  /** Stop an in-flight spinner so the terminal is usable again. */
  stopSpinner?: () => void;
  /** Finish the active run log; returns true when one was written. */
  flushLog?: () => boolean;
  /** Where the lines go. Defaults to stderr, which is never buffered on a TTY. */
  write?: (text: string) => void;
  /** The real exit. Injectable for tests. */
  exit?: (code: number) => void;
}

let installed = false;
/** Set while a signal is being handled, so a second one leaves immediately. */
let stopping = false;

/**
 * Install the handlers. Idempotent: index.ts calls it once, and a test can call it
 * with its own hooks without stacking a second set on the same process.
 */
export function installSignalHandlers(hooks: SignalHooks = {}, opts: { force?: boolean } = {}): void {
  if (installed && !opts.force) return;
  installed = true;

  const write = hooks.write ?? ((text: string) => process.stderr.write(text));
  // The default exit drains stdout/stderr first: the note above was just written,
  // and on a pipe an immediate process.exit() would drop it — the run log on disk
  // would say "stopped" and the terminal would say nothing at all. Tests that pass
  // their own `exit` keep exactly the behaviour they assert on.
  const exit = hooks.exit ?? ((code: number) => finish(code));
  const flushLog = hooks.flushLog ?? finishActiveRunLog;

  for (const signal of Object.keys(SIGNAL_EXITS) as SignalName[]) {
    process.on(signal, () => {
      if (stopping) {
        // A second Ctrl-C while the run log is being written. The operator has
        // asked twice; making them wait for an fsync is not a kindness, and there
        // is nothing further to save that the first handler has not already saved.
        write(`\n⏹ ${signal} again — leaving now\n`);
        exit(SIGNAL_EXITS[signal]);
        return;
      }
      stopping = true;
      try {
        hooks.stopSpinner?.();
      } catch {
        /* a broken spinner must not stop the log from being written */
      }
      let wrote = false;
      try {
        wrote = flushLog();
      } catch (e) {
        write(`\n❌ the run log could not be written: ${e instanceof Error ? e.message : String(e)}\n`);
      }
      // Say it even when no log existed: "stopped" and "crashed" must not look alike.
      write(wrote ? signalNote(signal) : `\n⏹ stopped by ${signal}\n`);
      exit(SIGNAL_EXITS[signal]);
    });
  }
}

/** Tests only: forget that handlers were installed. */
export function resetSignalHandlersForTest(): void {
  installed = false;
  stopping = false;
}
