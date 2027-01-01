// ── A scan that is working says so ──────────────────────────────────────────
//
// A log scan prints nothing until it is finished: every row of a 15m xlayer window
// arrives in one burst at the end, and the same window took 20s, 55s, 75s and once
// over 100s across runs depending on which endpoint answered. In a terminal that was
// merely quiet. In the window it was indistinguishable from a hang — a blank pane, a
// live child and a timer counting up — which is the report that started this work.
//
// So each page reports itself. Two shapes, because the two places a run can appear
// have different rules:
//
//   * a terminal gets one line rewritten in place (`\r`), which reads as a bar and
//     leaves no scrollback behind;
//   * a pipe — the window's pump splits on `\r` as well as `\n`, so a rewritten line
//     would arrive as a hundred lines of debris — gets a whole line, at most one
//     every few seconds. Few enough that a 45m scan on a big chain cannot flood the
//     readout, frequent enough that a stall is visible.
//
// Nothing here decides *whether* to scan or what it means. It is the clock and the
// carriage return.

export interface ScanProgress {
  /** Called once per page, in order. */
  tick(done: number, total: number): void;
  /** Called when the scan ends, however it ends: clears the terminal line. */
  done(): void;
}

export interface ScanProgressOptions {
  /** Overrides the TTY decision, for tests. Defaults to process.stdout.isTTY. */
  tty?: boolean;
  /** Milliseconds between lines in pipe mode. Default 5000. */
  everyMs?: number;
  /** Milliseconds between in-place redraws in a terminal. Default 100. */
  ttyEveryMs?: number;
  write?: (text: string) => void;
  now?: () => number;
}

/** `12/45 pages (27%)` — the count and where it is, in that order. */
export function progressText(label: string, done: number, total: number): string {
  const pct = total > 0 ? Math.floor((done / total) * 100) : 0;
  return `  scanning ${label} — ${done}/${total} pages (${pct}%)`;
}

export function scanProgress(label: string, opts: ScanProgressOptions = {}): ScanProgress {
  const tty = opts.tty ?? !!process.stdout.isTTY;
  const everyMs = opts.everyMs ?? 5000;
  /** Terminal redraws per second: ten is smooth, a hundred is just writes. */
  const ttyEveryMs = opts.ttyEveryMs ?? 100;
  const write = opts.write ?? ((text: string) => process.stdout.write(text));
  const now = opts.now ?? Date.now;
  let last = -Infinity;
  let wrote = false;
  let lastText = "";

  return {
    tick(done, total) {
      const text = progressText(label, done, total);
      const at = now();
      if (tty) {
        // A terminal redraws in place, but only once per frame it is worth: a fast
        // scan wrote 294 carriage returns into one 15m window, which is churn the
        // operator cannot read anyway. The last page always lands.
        const finished = done >= total;
        if (!finished && wrote && at - last < ttyEveryMs) return;
        write(`\r${text}`);
        last = at;
        wrote = true;
        lastText = text;
        return;
      }
      // The first page always speaks: "it started" is the answer to the only
      // question a silent run raises.
      if (wrote && at - last < everyMs) return;
      if (text === lastText) return;
      last = at;
      lastText = text;
      wrote = true;
      write(`${text}\n`);
    },
    done() {
      if (!tty || !wrote) return;
      // Clear the line rather than leave a half-finished bar above the table.
      write(`\r${" ".repeat(lastText.length)}\r`);
      wrote = false;
    },
  };
}
