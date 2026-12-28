// ── Chromium's X11 chatter, kept out of the operator's terminal ──────────────
//
// The window is Electron, and on Linux Electron's X11 backend interns the MIME
// atoms it needs for drag-and-drop through xdg-desktop-portal. Every one of them
// is logged at ERROR level by ui/gfx/x/atom_cache.cc:
//
//   [67311:1228/223845.688815:ERROR:ui/gfx/x/atom_cache.cc:236] Add application/vnd.portal.filetransfer to kAtomsToCache
//   [67311:1228/223845.689133:ERROR:ui/gfx/x/atom_cache.cc:236] Add application/vnd.portal.files to kAtomsToCache
//
// Nothing here is wrong, and nothing in this repo can stop it: the atom table is
// Chromium's own, and an app cannot decline to register atoms it does not control.
// The lines land in the terminal only because `--gui` hands the window our stdio.
//
// So the noise is filtered where it is ours to filter — the parent process, on its
// way past — by exact shape, never by level. Everything else the window writes to
// stderr still gets through: a missing library, a GPU refusal, a crash. Silencing a
// whole level to quiet two lines is how a real failure ends up invisible.

/** The one shape: Chromium's atom cache announcing an atom it has just interned. */
const ATOM_NOISE = /atom_cache\.cc:\d+\]\s+Add \S+ to kAtomsToCache\s*$/;

export function isChromiumNoise(line: string): boolean {
  return ATOM_NOISE.test(line);
}

export interface NoiseFilter {
  /** Feed a chunk; returns the lines to write on, in order, without their newlines. */
  push(chunk: string): string[];
  /** Whatever is left in the buffer when the child exits. */
  flush(): string[];
  /** How many lines were dropped. */
  dropped: number;
}

/**
 * A line filter for the window's stderr.
 *
 * Chunks arrive split anywhere — a write can end mid-line — so the buffer holds
 * the unfinished tail until a newline proves the line is whole. `show` (the
 * operator's `MINTER_GUI_STDERR=all`) passes everything through unfiltered, which
 * is the escape hatch for "there is something in those lines after all".
 */
export function createNoiseFilter(opts: { show?: boolean } = {}): NoiseFilter {
  const show = !!opts.show;
  let buffer = "";
  let dropped = 0;

  const keep = (line: string, out: string[]): void => {
    if (!show && isChromiumNoise(line)) {
      dropped++;
      return;
    }
    out.push(line);
  };

  return {
    push: (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      // The last piece is a partial line unless the chunk ended on a newline.
      buffer = lines.pop() ?? "";
      const out: string[] = [];
      for (const line of lines) keep(line, out);
      return out;
    },
    flush: () => {
      if (!buffer) return [];
      const rest = buffer;
      buffer = "";
      const out: string[] = [];
      keep(rest, out);
      return out;
    },
    get dropped() {
      return dropped;
    },
  };
}

/**
 * The one line that says the filter did something.
 *
 * Silence would be a lie of omission: an operator who saw these lines yesterday
 * and not today deserves to know they were read and set aside, not lost.
 */
export function noiseNote(dropped: number, show = false): string | null {
  if (show || dropped <= 0) return null;
  const lines = dropped === 1 ? "1 line" : `${dropped} lines`;
  return `  (${lines} of Chromium's X11 atom-cache chatter not shown — MINTER_GUI_STDERR=all keeps them)`;
}
