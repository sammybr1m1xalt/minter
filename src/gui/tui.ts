// ── The shell menu (`--menu`, and where `--gui` lands with no window) ─────────────────────────────────────────────────────────
//
// A driver over the CLI, in the same voice as the wizard: numbered menus, one
// question per field, no raw-mode key handling. Every action maps to argv for an
// entrypoint that already exists, so nothing about `--max-price`, the contract
// screen, `unknown ≠ zero` or the auth-gate scan is re-implemented here.
//
// Why a shell UI and not a page in a browser: this tool is used from a terminal,
// often over SSH. A terminal UI needs no port, no token, no origin checks and no
// CSRF surface — and the wallet passphrase never crosses anything, because the
// child inherits this TTY and asks for it itself, with the CLI's own masked
// prompt. Streaming is free for the same reason: the child writes to the real
// stdout, so its colours, progress and prompts work untouched.
//
// The one thing that is NOT free is the form. 24 actions with up to twenty fields
// each is a lot of typing, so the registry does the work: labels, help text,
// required markers, conditional fields and the select options all come from
// `actions.ts`, and the argv is built by `buildArgv` — the same function the
// tests already pin.

import { spawn } from "node:child_process";
import chalk from "chalk";
import { ACTIONS, buildArgv, fieldApplies, type ActionField, type GuiAction } from "./actions";
import { ask, askYesNo, closePrompts, driver, dropQueued, reopenPrompts } from "../prompt";

// ── Pure helpers (no I/O, so they can be tested without a terminal) ──────────

/**
 * Every action matching a free-text query, best match first. Empty returns all.
 *
 * Ranked, because a plain substring test put "Mints" above "Auth gate scan" for
 * the query `auth` — its summary mentions the auth-gate scan it honours. A name
 * match is what the operator meant; a summary match is a hint.
 */
export function searchActions(query: string, actions: GuiAction[] = ACTIONS): GuiAction[] {
  const q = query.trim().toLowerCase();
  if (!q) return actions.slice();

  const score = (a: GuiAction): number | null => {
    const id = a.id.toLowerCase();
    const label = a.label.toLowerCase();
    if (id.startsWith(q) || label.startsWith(q)) return 0;
    if (id.includes(q) || label.includes(q)) return 1;
    if (a.group.toLowerCase().includes(q)) return 2;
    if (a.summary.toLowerCase().includes(q)) return 3;
    return null;
  };

  return actions
    .map((a, i) => ({ a, i, s: score(a) }))
    .filter((x): x is { a: GuiAction; i: number; s: number } => x.s !== null)
    .sort((x, y) => x.s - y.s || x.i - y.i)
    .map((x) => x.a);
}

export type MenuInterpretation =
  | { kind: "pick"; action: GuiAction }
  | { kind: "quit" }
  | { kind: "filter"; filtered: GuiAction[] }
  | { kind: "invalid"; reason: string };

/**
 * Read one line of menu input against the list currently on screen.
 *
 * A number picks from THAT list (so filtering renumbers, which is what the eye
 * follows); `q` quits; anything else is treated as a new filter, and a filter
 * that matches nothing is reported rather than silently emptying the menu.
 */
export function interpretMenuInput(input: string, list: GuiAction[]): MenuInterpretation {
  const raw = input.trim();
  const lower = raw.toLowerCase();
  if (lower === "q" || lower === "quit") return { kind: "quit" };
  if (raw === "") return { kind: "invalid", reason: "type a number, some text, or q" };

  if (/^\d+$/.test(raw)) {
    const idx = Number(raw) - 1;
    if (idx >= 0 && idx < list.length) return { kind: "pick", action: list[idx] };
    return { kind: "invalid", reason: `enter a number between 1 and ${list.length}` };
  }

  const filtered = searchActions(raw);
  if (!filtered.length) return { kind: "invalid", reason: `nothing matches "${raw}"` };
  return { kind: "filter", filtered };
}

/** Fields whose `showWhen` condition is satisfied by the answers so far. */
export function shouldAsk(field: ActionField, values: Record<string, unknown>): boolean {
  // One rule, in one place: `fieldApplies` is what the argv builder obeys too, so a
  // field the menu never asks can no longer be a field the builder still emits.
  return fieldApplies(field, values);
}

export interface Coerced {
  value: unknown;
  error?: string;
}

/**
 * Turn one typed answer into a value for `buildArgv`.
 *
 * Blank means "not set" for every type, which is how an optional flag gets
 * omitted rather than passed as an empty string. A malformed answer is reported
 * here so the field can be asked again instead of failing deep inside a child.
 */
export function coerceAnswer(field: ActionField, raw: string): Coerced {
  const text = raw.trim();
  if (text === "") return { value: field.type === "bool" ? false : "" };

  if (field.type === "bool") {
    const v = text.toLowerCase();
    if (["y", "yes", "true", "1"].includes(v)) return { value: true };
    if (["n", "no", "false", "0"].includes(v)) return { value: false };
    return { value: false, error: "answer y or n" };
  }

  if (field.type === "number") {
    if (!/^-?\d+(\.\d+)?$/.test(text)) return { value: text, error: `${field.label} must be a number` };
    return { value: text };
  }

  if (field.type === "json") {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { value: text, error: `${field.label} must be a JSON object, e.g. {"permit":"123"}` };
      }
      return { value: text };
    } catch (e: any) {
      return { value: text, error: `${field.label}: ${e?.message ?? "not valid JSON"}` };
    }
  }

  return { value: text };
}

/** How a field is introduced on its prompt line. */
export function describeField(field: ActionField): string {
  const required = field.required ? " *" : "";
  const hint = field.placeholder ? `  ${chalk.gray(`e.g. ${field.placeholder}`)}` : "";
  return `${field.label}${required}${hint}`;
}

/** Shell-ish quoting, so the confirmation line can be pasted back into a shell. */
export function formatArgv(argv: string[]): string {
  return ["minter", ...argv]
    .map((a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`))
    .join(" ");
}

/** Group actions for the menu, preserving registry order. */
export function groupedActions(list: GuiAction[]): { group: string; actions: GuiAction[] }[] {
  const out: { group: string; actions: GuiAction[] }[] = [];
  for (const a of list) {
    const last = out.find((g) => g.group === a.group);
    if (last) last.actions.push(a);
    else out.push({ group: a.group, actions: [a] });
  }
  return out;
}

// ── I/O surface (injected in tests) ──────────────────────────────────────────

export interface TuiIo {
  ask: (prompt: string, fallback?: string) => Promise<string>;
  yesNo: (question: string, defaultYes?: boolean) => Promise<boolean>;
  /** Numbered single choice; returns the chosen value. */
  choose: <T>(title: string, choices: { label: string; value: T; hint?: string }[], defaultIndex?: number) => Promise<T>;
  say: (line?: string) => void;
  /** Runs a child with the terminal attached; resolves with its exit code. */
  run: (argv: string[]) => Promise<number>;
  isTty: () => boolean;
}

const defaultIo: TuiIo = {
  ask,
  yesNo: askYesNo,
  choose: async <T>(title: string, choices: { label: string; value: T; hint?: string }[], defaultIndex = 0): Promise<T> => {
    // A local copy of the wizard's numbered menu, so the GUI does not depend on a
    // shape it would have to keep in sync with the wizard's.
    console.log(chalk.bold.white(`\n${title}`));
    choices.forEach((c, i) => {
      const hint = c.hint ? chalk.gray(`  — ${c.hint}`) : "";
      console.log(`    ${chalk.bold.cyan(`${i + 1})`)} ${c.label}${hint}`);
    });
    for (;;) {
      const raw = (await ask(chalk.gray(`  › choose 1-${choices.length} [${defaultIndex + 1}]: `), String(defaultIndex + 1))).trim();
      const idx = parseInt(raw, 10) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < choices.length) return choices[idx].value;
      console.log(chalk.red(`  ✗ Enter a number between 1 and ${choices.length}.`));
    }
  },
  say: (line = "") => console.log(line),
  run: (argv: string[]) =>
    new Promise<number>((resolve) => {
      // Inherited stdio on purpose: the child's prompts, colours and progress are
      // the real thing, and a wallet passphrase is typed straight into it.
      closePrompts();
      const child = spawn(process.execPath, [process.argv[1], ...argv], { stdio: "inherit" });
      child.on("error", (e) => {
        console.log(chalk.red(`  ✗ could not start the CLI: ${e.message}`));
        resolve(1);
      });
      child.on("exit", (code) => {
        // Lines the child never read are not answers to our next question.
        dropQueued();
        reopenPrompts();
        resolve(code ?? 1);
      });
    }),
  isTty: () => Boolean(process.stdin.isTTY),
};

// ── The menu ─────────────────────────────────────────────────────────────────

export function renderMenu(list: GuiAction[], say: (line?: string) => void): void {
  say();
  let n = 0;
  for (const { group, actions } of groupedActions(list)) {
    say(chalk.bold.white(`  ${group}`));
    for (const a of actions) {
      n++;
      const send = a.canSend ? chalk.yellow(" ⚡") : "";
      say(`    ${chalk.bold.cyan(`${n})`)} ${a.label}${send}`);
    }
  }
  say();
  say(chalk.gray("  ⚡ can send transactions. Every action runs the same CLI entrypoint a"));
  say(chalk.gray("    terminal would, so the same refusals apply."));
}

/** Ask for one action's fields and return the values `buildArgv` understands. */
export async function collectValues(action: GuiAction, io: TuiIo): Promise<Record<string, unknown>> {
  const values: Record<string, unknown> = {};
  io.say();
  io.say(chalk.bold.white(`  ${action.label}`));
  io.say(chalk.gray(`  ${action.summary}`));

  for (const field of action.fields) {
    if (!shouldAsk(field, values)) continue;

    if (field.type === "secret") {
      // The child inherits this terminal, so it does its own masked prompt. Asking
      // here would mean holding a secret in this process for no reason.
      io.say(chalk.gray(`  · ${field.label}: you will be asked for this by the run itself`));
      continue;
    }

    if (field.help) io.say(chalk.gray(`  · ${field.help}`));

    if (field.type === "bool") {
      values[field.key] = await io.yesNo(`  ${field.label}?`, false);
      continue;
    }

    if (field.type === "select" && field.options?.length) {
      const picked = await io.choose(
        `  ${field.label}`,
        field.options.map((o) => ({ label: o.label, value: o.value })),
        0
      );
      if (picked) values[field.key] = picked;
      continue;
    }

    for (let attempt = 1; ; attempt++) {
      const raw = await io.ask(chalk.gray(`  › ${describeField(field)}: `), "");
      const { value, error } = coerceAnswer(field, raw);
      if (error) {
        io.say(chalk.red(`  ✗ ${error}`));
        // A malformed answer that never improves would loop forever on a piped
        // or closed stdin, so the field gives up and the action is abandoned.
        if (attempt >= 5) throw new Error(`gave up waiting for "${field.label}"`);
        continue;
      }
      if (field.required && (value === "" || value === false)) {
        // A required field with no answer cannot become a valid argv, so say so
        // here rather than letting buildArgv refuse one screen later.
        io.say(chalk.red(`  ✗ ${field.label} is required.`));
        if (attempt >= 3) throw new Error(`gave up waiting for "${field.label}"`);
        continue;
      }
      if (value !== "" && value !== false) values[field.key] = value;
      break;
    }
  }
  return values;
}

export interface TuiOptions {
  io?: Partial<TuiIo>;
  /** Called instead of a real child in tests. */
  exitAfterOne?: boolean;
}

/**
 * `--menu`: the action menu, in a loop, until the operator quits. Also what
 * `--gui` falls back to when this machine cannot open a window.
 *
 * Refuses to run without a terminal rather than half-working: every screen is a
 * question, and a question with no one to answer it is a hang.
 */
export async function runGuiTui(opts: TuiOptions = {}): Promise<number> {
  const io: TuiIo = { ...defaultIo, ...opts.io };

  if (!io.isTty()) {
    // `driver()` is the single statement of this rule (src/prompt.ts). The menu
    // refuses a pipe on purpose — every screen is a question — while the wizard
    // accepts one; saying both here is what stops a reader concluding the tool is
    // inconsistent rather than deliberate.
    const who = driver();
    io.say(
      chalk.red(
        `❌ the shell menu needs an interactive terminal (this is a ${who}): every screen here is a question.\n` +
          "   Use the CLI flags directly when scripting. The interactive wizard does read piped\n" +
          "   answers; this menu does not, because a menu nobody answers only spins.\n" +
          "   Run --menu from a real shell, or run --gui if you wanted the window."
      )
    );
    return 2;
  }

  io.say();
  io.say(chalk.bold.white("  minter gui") + chalk.gray(" — every action below is the CLI you already have"));
  let list = ACTIONS.slice();
  // Empty lines re-print the menu, which is friendly on a TTY and a spin on a
  // stdin that will never answer. Bail out instead of burning the CPU.
  let idle = 0;

  for (;;) {
    renderMenu(list, io.say);
    const input = await io.ask(chalk.gray("  › pick a number, type to filter, or q to quit: "), "");
    const verdict = interpretMenuInput(input, list);

    if (verdict.kind === "quit") {
      io.say(chalk.gray("\n  bye.\n"));
      return 0;
    }
    if (verdict.kind === "invalid") {
      io.say(chalk.red(`  ✗ ${verdict.reason}`));
      if (verdict.reason.startsWith("nothing matches")) list = ACTIONS.slice();
      if (++idle >= 10) {
        io.say(chalk.yellow("\n  ten unreadable answers in a row — stopping rather than spinning.\n"));
        return 2;
      }
      continue;
    }
    idle = 0;
    if (verdict.kind === "filter") {
      list = verdict.filtered;
      continue;
    }

    const action = verdict.action;
    let values: Record<string, unknown>;
    try {
      values = await collectValues(action, io);
    } catch (e: any) {
      // Ctrl+D or a closed stdin mid-form: leave cleanly, send nothing.
      io.say(chalk.yellow(`\n  ${e?.message ?? "cancelled"} — nothing was run.\n`));
      return 130;
    }

    let argv: string[];
    let warnings: string[];
    try {
      ({ argv, warnings } = buildArgv(action, values));
    } catch (e: any) {
      io.say(chalk.red(`  ✗ ${e?.message ?? e} Nothing was run.`));
      continue;
    }

    io.say();
    io.say(chalk.bold.white("  command"));
    io.say(`    ${chalk.cyan(formatArgv(argv))}`);
    for (const w of warnings) io.say(chalk.yellow(`    ! ${w}`));
    if (action.canSend) io.say(chalk.yellow("    ⚡ this run can send transactions; the spend caps still apply."));

    const go = await io.yesNo("\n  run it?", false);
    if (!go) {
      io.say(chalk.gray("  cancelled. Nothing was run."));
      continue;
    }

    const code = await io.run(argv);
    if (code === 0) io.say(chalk.green(`\n  ✓ finished cleanly (exit 0).\n`));
    else io.say(chalk.yellow(`\n  exit ${code}. Anything refused above was refused by the CLI, not by the menu.\n`));
    if (opts.exitAfterOne) return code;
    await io.ask(chalk.gray("  press enter to return to the menu "), "");
  }
}
