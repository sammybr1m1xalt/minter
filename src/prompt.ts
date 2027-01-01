// Minimal interactive prompt layer built on node:readline — no extra deps.
//
// Menus are numbered rather than arrow-key driven on purpose: a sniper gets
// driven under time pressure, often over SSH, and typing "2 <enter>" works
// identically in every terminal (including Windows Terminal / PowerShell)
// without any raw-mode key handling to get wrong.

import readline from "readline";
import chalk from "chalk";
import { finish } from "./output";
import { windowDriven } from "./gui-driven";

let rl: readline.Interface | null = null;
let shuttingDown = false;
/**
 * Stdin has ended and will never answer again.
 *
 * The close handler used to fire only when a question was pending, so input that ran
 * out *between* two prompts left no trace: the next question set a waiter on an
 * interface that had already closed, nothing ever resolved it, and Node — with no
 * work left on the loop — exited **0**. A run that stopped at "Enable replace-by-fee?"
 * looked like a run that had finished.
 *
 * The reproducible shape is a piped answer stream that runs dry during the work
 * between two questions — the contract `driver()` documents for the wizard. Ctrl+D at
 * a terminal does not reproduce it (the line discipline handles EOT at receive time, so
 * a ^D typed while nothing is reading never becomes EOF for the next reader), and a
 * hang-up does not either (stdin stops being a TTY, and the wallet loaders refuse
 * earlier). See docs/tui-flow.md §13.
 */
let inputClosed = false;

// Lines are queued as they arrive rather than read via rl.question(), which
// only captures the *next* line emitted after it is called. A piped stdin emits
// every line at once, so anything not currently being awaited would be dropped
// and the wizard would stall on question two.
const queue: string[] = [];
let waiter: ((line: string) => void) | null = null;

// Terminal mode only when stdin really is a TTY. Forcing it on makes readline
// treat a redirected stdin as raw keystrokes — the whole buffer echoes at once.
//
// Read at call time, not at import time: a process can hand its terminal over and
// take it back (the GUI does), and a value frozen at import would keep describing
// the stdin the process booted with.
function stdinAnswers(): boolean {
  return Boolean(process.stdin.isTTY);
}

/** Who is on the other end. One predicate, so no two surfaces can disagree. */
export type Driver = "tty" | "pipe" | "window";

/**
 * What is driving this process.
 *
 * `tty` — a person at a terminal.
 * `pipe` — a script, a test, or a parent that pipes answers in.
 * `window` — the GUI, which pipes *and* says so (`MINTER_GUI_DRIVEN=1`).
 *
 * The two piped cases are deliberately different and deliberately spelled once: the
 * wizard reads piped answers (so it can be scripted and audited), the shell menu
 * refuses them (every screen is a question, and a menu nobody answers just spins).
 * A study on 2026-12-31 found those two contracts living in two places with no single
 * statement between them; this is that statement.
 */
export function driver(env: NodeJS.ProcessEnv = process.env): Driver {
  if (windowDriven(env)) return "window";
  return stdinAnswers() ? "tty" : "pipe";
}

/**
 * Whether a question put to the user right now could actually be answered.
 *
 * A child spawned by the window — and anything run by docker, CI, cron, or a
 * `stdio: ignore` parent — has no terminal, so a prompt there is not a question,
 * it is a ceiling: readline sees stdin close and the process dies with
 * "Input closed — aborting". Every wallet loader asks this first and takes a
 * named, non-fatal route instead. A real TTY with a closed stdin still aborts
 * loudly: that is someone typing Ctrl+D mid-answer, not a missing terminal.
 */
export function promptsAvailable(): boolean {
  return stdinAnswers();
}

/**
 * The one wording for "stdin ended", used whether the stream ended mid-question or
 * between two of them.
 *
 * It returns a promise that never resolves rather than throwing: `finish()` drains
 * stdout before it exits, so a throw here would race it and surface as
 * "the run died: uncaught exception — Input closed — aborting" instead of the line
 * the operator needs. Nothing after this point runs.
 */
function closedAbort(): Promise<string> {
  console.log(chalk.yellow("\n  Input closed — aborting. Nothing was sent.\n"));
  finish(130);
  return new Promise<string>(() => {});
}

function getRl(): readline.Interface {
  if (!rl) {
    const input = process.stdin;
    rl = readline.createInterface({
      input,
      output: process.stdout,
      terminal: stdinAnswers(),
    });

    rl.on("line", (line) => {
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(line);
      } else {
        queue.push(line);
      }
    });

    // Ctrl+C, Ctrl+D, or piped input running out mid-question. Without this the
    // pending question never resolves and the process just dies quietly.
    const onInputEnded = () => {
      // A close we asked for (handing the terminal to a child) is not the operator's
      // input ending, and must not latch the abort.
      if (shuttingDown) return;
      inputClosed = true;
      if (waiter) void closedAbort();
    };
    rl.on("close", onInputEnded);

    // A stream that ended before this interface existed will never emit `close` for
    // it: readline has nothing left to read and no event left to fire. Without this
    // check the first question after such a stream set a waiter nobody could ever
    // call, and Node — out of work — exited 0 with the question still on screen.
    const s = input as unknown as { readableEnded?: boolean; destroyed?: boolean };
    if (s.readableEnded || s.destroyed) onInputEnded();
  }
  return rl;
}

// Release stdin. Call this before firing so readline never competes with the
// blast logging (or holds the event loop open at exit).
export function closePrompts(): void {
  shuttingDown = true;
  if (rl) {
    rl.close();
    rl = null;
  }
}

/**
 * Re-arm the prompt layer after closePrompts().
 *
 * The GUI hands the terminal to a child process (which may prompt for a wallet
 * passphrase), then comes back and asks again. Without this, the closed-stdin
 * guard stays latched from the last hand-over and the next question would hang
 * on a dead stdin instead of aborting loudly.
 */
export function reopenPrompts(): void {
  shuttingDown = false;
}

/**
 * Throw away every line that arrived while someone else owned stdin.
 *
 * The shell menu spawns the CLI with inherited stdio, so the child reads the terminal
 * for as long as it runs — including, in a script, from a pipe that has already been
 * written in full. Any line the child did not consume is still sitting in this queue,
 * and the menu's next question ("press enter to return") would take it as an answer:
 * a stale `2` typed for a prompt the child never reached would pick action 2.
 * Dropping the queue across the hand-over is the difference between "the child may
 * answer" and "the child's answers are mine too".
 */
export function dropQueued(): void {
  queue.length = 0;
}

function readLine(): Promise<string> {
  getRl();
  // Asked after the stream ended: say it now rather than set a waiter nobody will
  // call. This is the between-questions case above, and it used to exit 0 silently.
  if (inputClosed) return closedAbort();
  const queued = queue.shift();
  if (queued !== undefined) return Promise.resolve(queued);
  return new Promise((resolve) => {
    waiter = resolve;
  });
}

export async function ask(prompt: string, fallback = ""): Promise<string> {
  process.stdout.write(prompt);
  const answer = (await readLine()).trim();
  // A TTY echoes what was typed and moves the cursor down on Enter; a pipe does
  // neither, which runs every prompt together into one unreadable line. Echo it
  // ourselves so scripted runs leave a transcript you can actually audit.
  if (!stdinAnswers()) process.stdout.write(`${answer}\n`);
  return answer.length > 0 ? answer : fallback;
}

// Read a line without echoing it. In a TTY we mute readline's redraw entirely —
// muting selectively would leak the typed text, since every redraw string
// contains both the prompt and the input. Outside a TTY readline never echoes.
export async function askHidden(prompt: string): Promise<string> {
  process.stdout.write(prompt);

  if (!stdinAnswers()) {
    const answer = await readLine();
    process.stdout.write("\n"); // never echo the key itself
    return answer.trim();
  }

  const r = getRl() as unknown as { _writeToOutput?: (s: string) => void };
  const original = r._writeToOutput;
  r._writeToOutput = () => {};
  try {
    return (await readLine()).trim();
  } finally {
    r._writeToOutput = original;
    process.stdout.write("\n");
  }
}

export interface Choice<T> {
  label: string;
  value: T;
  hint?: string;
}

export async function askChoice<T>(
  title: string,
  choices: Choice<T>[],
  defaultIndex = 0
): Promise<T> {
  console.log(chalk.bold.white(`\n${title}`));
  choices.forEach((c, i) => {
    const hint = c.hint ? chalk.gray(`  — ${c.hint}`) : "";
    console.log(`    ${chalk.bold.cyan(`${i + 1})`)} ${c.label}${hint}`);
  });

  // defaultIndex < 0 means "nothing is preselected": the list has no bunch of
  // keys already pressed, and a blank line is not an answer. Used where a choice
  // must be made by the operator — a chain, most of all.
  const hasDefault = defaultIndex >= 0;
  for (;;) {
    const raw = await ask(
      chalk.gray(`  › choose 1-${choices.length}${hasDefault ? ` [${defaultIndex + 1}]` : ""}: `),
      hasDefault ? String(defaultIndex + 1) : ""
    );
    const idx = parseInt(raw, 10) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < choices.length) {
      console.log(chalk.green(`  ✓ ${choices[idx].label}`));
      return choices[idx].value;
    }
    console.log(chalk.red(`  ✗ Enter a number between 1 and ${choices.length}.`));
  }
}

/**
 * Ordered multi-select from a numbered menu. Accepts comma/space-separated
 * numbers and ranges in ANY order, e.g. "3,1,2" or "3 1 2-4". Actions are
 * returned in the exact order typed (duplicates removed on first occurrence),
 * so the caller works on them in that arrangement. Blank / "done" / "0"
 * returns an empty list when allowEmpty is true.
 */
export async function askChoices<T>(
  title: string,
  choices: Choice<T>[],
  opts: { defaultIndex?: number; allowEmpty?: boolean; emptyHint?: string } = {}
): Promise<T[]> {
  const { defaultIndex = 0, allowEmpty = false, emptyHint = "none" } = opts;
  console.log(chalk.bold.white(`\n${title}`));
  choices.forEach((c, i) => {
    const hint = c.hint ? chalk.gray(`  — ${c.hint}`) : "";
    console.log(`    ${chalk.bold.cyan(`${i + 1})`)} ${c.label}${hint}`);
  });
  const prompt = allowEmpty
    ? `  › choose 1-${choices.length} in order (e.g. 3,1,2; blank = ${emptyHint}) [${defaultIndex + 1}]: `
    : `  › choose 1-${choices.length} in order (e.g. 3,1,2) [${defaultIndex + 1}]: `;

  for (;;) {
    const raw = (await ask(chalk.gray(prompt), allowEmpty ? "" : String(defaultIndex + 1))).trim().toLowerCase();
    if (allowEmpty && (!raw || raw === "done" || raw === "none" || raw === "0")) {
      console.log(chalk.green(`  ✓ ${emptyHint}`));
      return [];
    }
    const tokens = raw.split(/[\s,]+/).filter(Boolean);
    const picked: number[] = [];
    let bad: string | null = null;
    for (const part of tokens) {
      const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
      if (range) {
        const a = Number(range[1]), b = Number(range[2]);
        if (a < 1 || b > choices.length || b < a) { bad = part; break; }
        for (let n = a; n <= b; n++) if (!picked.includes(n)) picked.push(n);
      } else if (/^\d+$/.test(part)) {
        const n = Number(part);
        if (n < 1 || n > choices.length) { bad = part; break; }
        if (!picked.includes(n)) picked.push(n);
      } else { bad = part; break; }
    }
    if (!bad && picked.length) {
      console.log(chalk.green(`  ✓ ${picked.map((n) => `${n}) ${choices[n - 1].label}`).join(" → ")}`));
      return picked.map((n) => choices[n - 1].value);
    }
    console.log(chalk.red(`  ✗ ${bad ? `"${bad}" is not a valid choice` : "enter at least one number"} (1-${choices.length}).`));
  }
}

export async function askNumber(
  question: string,
  fallback: number,
  opts: { min?: number; max?: number } = {}
): Promise<number> {
  const { min = -Infinity, max = Infinity } = opts;
  for (;;) {
    const raw = await ask(
      chalk.gray(`  › ${question} [${fallback}]: `),
      String(fallback)
    );
    const n = Number(raw);
    if (Number.isFinite(n) && n >= min && n <= max) return n;
    console.log(
      chalk.red(
        `  ✗ Enter a number${min > -Infinity ? ` ≥ ${min}` : ""}${max < Infinity ? ` and ≤ ${max}` : ""}.`
      )
    );
  }
}

export async function askText(question: string, fallback = ""): Promise<string> {
  const suffix = fallback ? ` [${fallback}]` : "";
  return ask(chalk.gray(`  › ${question}${suffix}: `), fallback);
}

export async function askYesNo(question: string, defaultYes = false): Promise<boolean> {
  const hint = defaultYes ? "Y/n" : "y/N";
  for (;;) {
    const raw = (
      await ask(chalk.gray(`  › ${question} (${hint}): `), defaultYes ? "y" : "n")
    ).toLowerCase();
    if (raw === "y" || raw === "yes") return true;
    if (raw === "n" || raw === "no") return false;
    console.log(chalk.red("  ✗ Answer y or n."));
  }
}
