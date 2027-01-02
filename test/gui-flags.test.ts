// ── Every flag the CLI reads has somewhere to live in the window ─────────────
//
// The registry says it is "every subcommand the CLI exposes, as a form", and that
// promise is only worth what a test makes it worth. `--reveal-scan` shipped with
// four fields out of eighteen: a windowed run could not ask for rarity scoring at
// all, and the only way to find out was to read reveal-scan-cli.ts and count.
//
// So the rule is enforced instead of remembered: for each action, the flags its
// own module parses must appear as form fields — or be named here, once, with the
// reason they are deliberately not a field. A flag that is retired from the CLI
// fails the same test from the other side, so this list cannot rot into fiction.

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { ACTIONS, type GuiAction } from "../src/gui/actions";

const ROOT = path.join(__dirname, "..");

/** Which module parses the arguments for each action. */
const MODULE: Record<string, string> = {
  mints: "src/mints-cli.ts",
  hot: "src/hot-cli.ts",
  doctor: "src/doctor.ts",
  selectors: "src/selector-inspect.ts",
  "auth-scan": "src/auth-scan.ts",
  challenge: "src/challenge-mint.ts",
  "site-plan": "src/site-plan.ts",
  scan: "src/scan-cli.ts",
  snipe: "src/snipe-cli.ts",
  "tokens-hot": "src/token-hot.ts",
  "token-buy": "src/token-buy.ts",
  "volume-sweep": "src/volume-sweep.ts",
  "lp-inspect": "src/lp-inspect.ts",
  "lp-create": "src/lp-create.ts",
  "lp-supply": "src/lp-create.ts",
  "reveal-scan": "src/reveal-scan-cli.ts",
  "drop-uri": "src/dropuri-cli.ts",
  confirm: "src/confirm-cli.ts",
  wallet: "src/wallet-cli.ts",
  wizard: "src/wizard.ts",
  fcfs: "src/fcfs-mint.ts",
  scatter: "src/scatter.ts",
  logger: "src/logger.ts",
  classify: "src/classify.ts",
};

/**
 * Flags deliberately absent from a form, and why. Every entry is a decision, not
 * an oversight — the test fails if one stops being a real flag.
 */
const NOT_A_FIELD: Record<string, Record<string, string>> = {
  "*": {
    "--help": "the CLI prints its own usage text; a form field for it would be a button",
  },
  mints: {
    "--amount": "a second spelling of --quantity, which is the field",
    "--maxprice": "a second spelling of --max-price, which is the field",
    "--open": "a second spelling of --when-open, which is the field",
  },
  hot: { "--targets": "a second spelling of --target, which is the field" },
  selectors: {
    "--etherscan-key":
      "a key belongs in the environment (ETHERSCAN_API_KEY), never in argv, where ps shows it",
  },
  snipe: { "--buy": "shorthand for --token-id N, which is the field" },
  "tokens-hot": { "--read-only": "a second spelling of --no-buy, which is the field" },
  "token-buy": {
    "--address": "the token is the form's required target; this is the dashed spelling",
    "--token": "the token is the form's required target; this is the dashed spelling",
  },
  "volume-sweep": {
    "--max-liq-mcap": "a second spelling of --max-liquidity-mcap-pct, which is the field",
  },
  "lp-create": { "--version": "a second spelling of --pool-type, which is the field" },
  "lp-supply": {
    "--version": "a second spelling of --pool-type, which is the field",
    "--supply": "the command is already the supply path; the flag only matters to --lp-create",
  },
  confirm: { "--file": "a second spelling of --log, which is the field" },
  challenge: {
    "--events":
      "the window appends --events json itself to draw the fleet table; there is nothing for a person to choose",
  },
};

function flagsOf(modulePath: string): Set<string> {
  const text = fs.readFileSync(path.join(ROOT, modulePath), "utf8");
  const out = new Set<string>();
  // The shapes a flag is actually matched in: `a === "--x"`, `a.startsWith("--x=")`,
  // `args.includes("--x")`. Prose in a usage block does not count as acceptance.
  for (const m of text.matchAll(/(?:===|includes\()\s*"(--[a-z0-9-]+)"/g)) out.add(m[1]);
  for (const m of text.matchAll(/'((?:--)[a-z0-9-]+)'/g)) out.add(m[1]);
  for (const m of text.matchAll(/startsWith\("(--[a-z0-9-]+)="\)/g)) out.add(m[1]);
  return out;
}

function fieldsOf(action: GuiAction): Set<string> {
  const out = new Set<string>();
  for (const f of action.fields) {
    if (f.flag) out.add(f.flag);
    // A choice control offers flags too — `--wait` is the "first pool" position, and a
    // form that can say it is a form that has it. Reading the fragments here keeps the
    // parity rule true without pretending a switch is the only shape a flag can take.
    for (const choice of f.choices ?? []) {
      for (const token of choice.argv ?? []) if (token.startsWith("--")) out.add(token);
    }
  }
  return out;
}

describe("the window can express every flag its module reads", () => {
  for (const action of ACTIONS) {
    const modulePath = MODULE[action.id];
    if (!modulePath) continue; // `update`, `eligibility`, `tokens-ape`

    it(`${action.id}: ${path.basename(modulePath)}`, () => {
      const allowed = { ...NOT_A_FIELD["*"], ...(NOT_A_FIELD[action.id] ?? {}) };
      const have = fieldsOf(action);
      // The subcommand's own flag selects the action; it is not a field.
      have.add(`--${action.id}`);
      const missing = [...flagsOf(modulePath)].filter((flag) => !have.has(flag) && !allowed[flag]).sort();
      expect(missing, `${action.id} parses flags its form never offers`).toEqual([]);
    });
  }
});

describe("the allowlist stays honest", () => {
  for (const [actionId, entries] of Object.entries(NOT_A_FIELD)) {
    if (actionId === "*") continue;
    it(`${actionId}: every excused flag is still a flag`, () => {
      const modulePath = MODULE[actionId];
      expect(modulePath, `${actionId} has exemptions but no module`).toBeTruthy();
      const flags = flagsOf(modulePath);
      const stale = Object.keys(entries).filter((flag) => !flags.has(flag));
      expect(stale, `${actionId} excuses flags the CLI no longer reads`).toEqual([]);
    });
  }
});

describe("the fields a spending run needs are present", () => {
  // A form that cannot name the sender, the endpoint or the confirmation flag is a
  // form that cannot finish the run it starts. `--snipe` was registered without
  // `canSend` at all, so the window never held the press and never passed the
  // passphrase — the same failure the `hot` comment in the registry records.
  const sending = ACTIONS.filter((a) => a.canSend);
  it("snipe is registered as a run that buys", () => {
    const snipe = ACTIONS.find((a) => a.id === "snipe")!;
    expect(snipe.canSend).toBe(true);
    expect(snipe.needsWalletPass).toBe(true);
  });

  it("every sending action whose CLI takes --wallets or --yes offers them", () => {
    // `--scatter` and the wizard pick wallets by asking on a terminal, so they have
    // no such flag to expose; the rule applies exactly where the flag exists.
    for (const action of sending) {
      const modulePath = MODULE[action.id];
      if (!modulePath) continue;
      const cli = flagsOf(modulePath);
      const flags = fieldsOf(action);
      if (cli.has("--wallets")) expect(flags.has("--wallets"), `${action.id} cannot choose a sender`).toBe(true);
      if (cli.has("--yes")) expect(flags.has("--yes"), `${action.id} cannot run unattended`).toBe(true);
    }
  });
});

// ── A switch is not a value ──────────────────────────────────────────────────
// `--hot --new` was a checkbox in the window, but hot-cli.ts reads `--new <hours>`.
// The form sent a bare flag, the CLI answered "--new requires a value" and the run
// was over before it scanned — a message no control on the sheet could resolve,
// because the sheet had no place to put the number. Flag parity alone cannot catch
// that: the flag was present, and its shape was wrong.
function branchNeedsValue(modulePath: string, flag: string): boolean | null {
  const text = fs.readFileSync(path.join(ROOT, modulePath), "utf8");
  const at = text.search(new RegExp(String.raw`a\s*===\s*"${flag}"`));
  // null, not false: "this parser is written another way" is not "this flag is a
  // switch", and a guard that confuses the two guards nothing.
  if (at < 0) return null;
  // The branch runs to the next `else if (a === …)`, which is where the parser moves
  // on. Reading a value there is the CLI saying this flag is not a switch.
  const rest = text.slice(at + 1);
  const end = rest.search(/else\s+if\s*\(a\s*===/);
  const body = end < 0 ? rest.slice(0, 600) : rest.slice(0, end);
  return /value\(|Number\(value|parseInt\(/.test(body);
}

// Coverage is deliberately narrow: this reads a flag's `a === "--flag"` branch, which
// is how hot-cli.ts and most of these parsers are written. A module that parses its
// arguments another way is skipped rather than guessed at — so the guard below pins
// the case that broke (`hot --new`) and the suite says nothing it cannot read.
describe("no checkbox is wired to a flag that wants a value", () => {
  for (const action of ACTIONS) {
    const modulePath = MODULE[action.id];
    if (!modulePath) continue;
    const switches = action.fields.filter((f) => f.type === "bool" && f.flag);
    if (!switches.length) continue;
    it(`${action.id}: ${path.basename(modulePath)}`, () => {
      const wrong = switches
        .filter((f) => branchNeedsValue(modulePath, f.flag as string))
        .map((f) => `${f.flag} (${f.key})`);
      expect(wrong, `${action.id} offers a switch for a flag that takes a value`).toEqual([]);
    });
  }

  it("actually reached the module where the bug was", () => {
    // Without this, a refactor of hot-cli's parser would take the guard with it
    // silently: no branches found means no failures found.
    expect(branchNeedsValue("src/hot-cli.ts", "--new")).toBe(true);
  });

  it("reads the shape of a known pair both ways", () => {
    // The two halves that prove the check can fail: `--new` wants hours, `--yes`
    // does not. Written against the real parsers, not a fixture.
    expect(branchNeedsValue("src/hot-cli.ts", "--new")).toBe(true);
    expect(branchNeedsValue("src/hot-cli.ts", "--yes")).toBe(false);
  });
});
