// ── Who is driving this run ─────────────────────────────────────────────────
//
// The window is a driver over this CLI: it spawns `dist/index.js` with piped stdio
// and no terminal, so `process.stdin.isTTY` is false for every run started from a
// form. That is a fact about the pipe, not a failure — but a CLI that reads it as
// "nobody can answer, refuse" prints ❌ and exits 2 on the normal path, and the
// window paints a working flow red.
//
// So the driver sets MINTER_GUI_DRIVEN=1 in the child's environment, and the places
// that used to ask a terminal a question say which ending this actually is: a cue
// when a menu is on screen, a refusal when it is not.
//
// This lives in its own module because it is now used by every feature that reports
// pickable rows (`hot`, `tokens-hot`, `mints`, `snipe`), and importing those from
// each other to share three lines would be a cycle for nothing.

/** True when this process was started by the window rather than by a person. */
export function windowDriven(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MINTER_GUI_DRIVEN === "1";
}

/**
 * The line a run prints when it has rows to offer and nobody at a terminal.
 *
 * `driven` means the window is up, and the window holds the menu: this is a cue and
 * the run was a success. Otherwise it stays a refusal that names the flag which
 * would have worked — the only instruction a piped run can follow.
 */
export function noTargetLine(
  count: number,
  driven: boolean,
  what = "contracts",
  flag = "--target"
): { line: string; refusal: boolean } {
  if (driven) {
    return {
      line:
        `  reported ${count} ${what} — pick them in the window; the run to take them ` +
        `starts when you press again (a window has no terminal for the CLI to ask in).`,
      refusal: false,
    };
  }
  return {
    line: `❌ No TTY: pass ${flag} to take them headlessly (or run interactively). Nothing was sent.`,
    refusal: true,
  };
}
