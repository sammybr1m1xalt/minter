// ── Output that survives the exit ───────────────────────────────────────────
//
// The finding: `src/` calls `process.exit(` 63 times, nearly always on the line
// after printing something — an error, a plan, a receipt. That is the right shape
// for a CLI and it was silently wrong.
//
// When stdout is a pipe, Node writes to it **asynchronously**. `process.exit()`
// does not wait for the queue; it ends the process, and whatever had not reached
// the pipe is gone. Sixty-four kilobytes get through and the rest is dropped. The
// GUI driver reads its children through pipes. So does `minter … | tee`, and so
// does every CI log. A long plan — a table of twenty wallets, a scan of forty
// contracts — was truncated at an arbitrary line, with no error to say so.
//
// Measured on this build before the change: a 1 MiB line written immediately
// before `process.exit(0)` arrived as 131,072 bytes through a pipe. After
// `setBlocking`: 1,048,577 bytes, all of it.
//
// The fix is one call, not sixty-three edits: make the handles blocking at CLI
// start, so every existing write is on the pipe by the time the write returns.
// `finish()` is the belt to that pair of braces, for the paths added alongside it
// (a signal, a crash) where there is a moment to drain first.

import { swallow } from "./swallow";
import { stopTrackedSpinners } from "./spinner";

/**
 * Ask Node's stdout/stderr handles to write synchronously.
 *
 * Only meaningful when they are pipes: a TTY is already synchronous, and a file
 * descriptor is written with `writeSync` anyway. Returns the descriptors it
 * switched, so a caller (or a test) can tell whether it applied.
 *
 * `_handle` is private API. It has been stable for years — pino relies on the same
 * call for the same reason — and the failure mode is benign: if it is missing, this
 * does nothing and behaviour is exactly what it was before.
 */
export function makeOutputSynchronous(): number[] {
  const switched: number[] = [];
  for (const [stream, name] of [
    [process.stdout, "output.ts:stdout"],
    [process.stderr, "output.ts:stderr"],
  ] as const) {
    const handle = (stream as any)._handle;
    if (!handle || typeof handle.setBlocking !== "function") continue;
    if ((stream as any).isTTY) continue;
    try {
      handle.setBlocking(true);
      switched.push((stream as any).fd ?? -1);
    } catch (e) {
      swallow(e, name);
    }
  }
  return switched;
}

/** Resolves once everything queued on stdout and stderr has been handed over. */
export function flushOutput(): Promise<void> {
  const drain = (stream: NodeJS.WriteStream): Promise<void> =>
    new Promise<void>((resolve) => {
      try {
        stream.write("", () => resolve());
      } catch (e) {
        swallow(e, "output.ts:flush");
        resolve();
      }
    });
  return Promise.all([drain(process.stdout), drain(process.stderr)]).then(() => undefined);
}

/** How long `finish` will wait for the pipe before leaving anyway. */
export const FLUSH_GRACE_MS = 2_000;

export interface FinishHooks {
  /** The real exit. Injectable for tests. */
  exit?: (code: number) => void;
  /** Called after the drain succeeds; defaults to the real exit. */
  flush?: () => Promise<void>;
}

/**
 * Leave, but not before the output has left with you.
 *
 * `process.exit(code)` with no argument for the pipe: the spinner is stopped (so
 * the cursor is not left hidden), the streams are drained, and then the process
 * ends with `code`. If the pipe is wedged — a reader that stopped reading — the
 * grace timer ends it anyway rather than hanging the run.
 */
export function finish(code: number, hooks: FinishHooks = {}): void {
  stopTrackedSpinners();
  const exit = hooks.exit ?? ((c: number) => process.exit(c));
  const flush = hooks.flush ?? flushOutput;

  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    exit(code);
  };

  const timer = setTimeout(leave, FLUSH_GRACE_MS);
  const unref = (timer as any).unref;
  if (typeof unref === "function") timer.unref();

  flush().then(
    () => {
      clearTimeout(timer);
      leave();
    },
    () => {
      clearTimeout(timer);
      leave();
    }
  );
}
