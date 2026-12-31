// The seven findings from docs/tui-flow.md, held as tests.
//
// A study is worth what its fixes are worth, so each finding that changed behaviour
// gets an assertion here — behavioural where the behaviour can be driven (the wallet
// passphrase over a pipe), structural where the fix is an ordering or a guard that a
// future edit could quietly undo.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { driver } from "../src/prompt";
import { noKeysError } from "../src/wizard";
import { ACTIONS, COMMAND_FLAG, actionById, actionsWithFlags, buildArgv } from "../src/gui/actions";

const require = createRequire(import.meta.url);
const VM = require("../src/gui/app/renderer/view-model.js");
const ROOT = path.join(__dirname, "..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("F5 — the wallet passphrase arrives on stdin, so a window can encrypt", () => {
  const key = "0x" + "11".repeat(32);

  it("encrypt then decrypt with the passphrase piped in, and no terminal anywhere", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minter-f5-"));
    const file = path.join(dir, "wallets.json");
    fs.writeFileSync(file, JSON.stringify({ wallets: [key] }));
    const env = { ...process.env, WALLETS_FILE: file };
    delete (env as any).WALLETS_PASSPHRASE;

    // Two lines on stdin: the passphrase and its confirmation.
    execFileSync(process.execPath, ["dist/index.js", "wallet", "encrypt"], {
      cwd: ROOT,
      env,
      input: "correct horse\ncorrect horse\n",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const encrypted = fs.readFileSync(file, "utf8");
    expect(encrypted).toMatch(/"kdf"\s*:\s*"scrypt"/i);
    expect(encrypted).not.toContain(key.slice(2)); // the key is not sitting in the clear

    execFileSync(process.execPath, ["dist/index.js", "wallet", "decrypt"], {
      cwd: ROOT,
      env,
      input: "correct horse\n",
      stdio: ["pipe", "pipe", "pipe"],
    });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).wallets).toEqual([key]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the dead end that said so is gone", () => {
    expect(src("src/wallet-cli.ts")).not.toMatch(/needs a terminal to type the passphrase/i);
  });

  it("a closed stdin ends as Input closed, not as a guessed passphrase", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minter-f5b-"));
    const file = path.join(dir, "wallets.json");
    fs.writeFileSync(file, JSON.stringify({ wallets: [key] }));
    const env = { ...process.env, WALLETS_FILE: file };
    delete (env as any).WALLETS_PASSPHRASE;
    const r = spawnSync(process.execPath, ["dist/index.js", "wallet", "encrypt"], {
      cwd: ROOT,
      env,
      input: "",
      encoding: "utf8",
    });
    expect(r.status).toBe(130);
    expect(r.stdout + r.stderr).toMatch(/Input closed/i);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).wallets).toEqual([key]); // unchanged
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("F2 — one statement of who is driving", () => {
  it("names the three drivers", () => {
    expect(driver({ MINTER_GUI_DRIVEN: "1" } as any)).toBe("window");
    expect(driver({} as any)).toBe("pipe"); // vitest's stdin is not a TTY
  });

  it("the menu's refusal reads that predicate and states the whole contract", () => {
    const tui = src("src/gui/tui.ts");
    expect(tui).toMatch(/const who = driver\(\)/);
    expect(tui).toMatch(/The interactive wizard does read piped/);
  });
});

describe("F3 — a piped run does not rewrite the operator's .env", () => {
  it("every rememberChain call is guarded by promptsAvailable()", () => {
    const lines = src("src/wizard.ts").split("\n");
    const calls = lines.map((l, i) => ({ l, i })).filter(({ l }) => /rememberChain\(/.test(l) && !/^\s*\/\//.test(l));
    expect(calls.length).toBeGreaterThan(0);
    for (const { l, i } of calls) {
      const window = [lines[i - 2] ?? "", lines[i - 1] ?? "", l].join("\n");
      expect(window, `unguarded rememberChain at line ${i + 1}: ${l.trim()}`).toMatch(/promptsAvailable\(\)/);
    }
  });

  it("says so in the transcript instead of claiming a write that did not happen", () => {
    expect(src("src/wizard.ts")).toMatch(/for this run only — nothing was written to \.env/);
  });
});

describe("F7 — replace-by-fee is asked in one voice", () => {
  it("the question exists once, in askRbf()", () => {
    const wizard = src("src/wizard.ts");
    expect(wizard.match(/Enable replace-by-fee if/g)?.length).toBe(1);
    expect(wizard).toMatch(/async function askRbf\(\)/);
    expect(wizard.match(/await askRbf\(\)/g)?.length).toBe(3); // the three branches
  });
});

describe("F6 — a child's unread lines are not the menu's answers", () => {
  it("the hand-over drops the queue before the menu asks again", () => {
    expect(src("src/gui/tui.ts")).toMatch(/dropQueued\(\);\s*\n\s*reopenPrompts\(\);/);
    expect(src("src/prompt.ts")).toMatch(/export function dropQueued/);
  });
});

describe("F4 — the cue has a door", () => {
  it("tokens-ape is an action the menu can offer", () => {
    const action = actionById("tokens-ape");
    expect(action, "tokens-ape must exist in the registry").toBeTruthy();
    expect(action!.group).toBe("Trade");
    expect(action!.canSend).toBe(true);
    const { argv } = buildArgv(action!, { chain: "ink" });
    expect(argv[0]).toBe("--tokens-ape");
  });

  it("every action builds an argv that names a subcommand", () => {
    // Found while adding tokens-ape: `COMMAND_FLAG` is a second table beside the
    // registry, and an action missing from it produces `--chain ink` with no
    // subcommand at all — an argv the CLI reads as the interactive wizard. The form
    // would have looked fine and run something else.
    const positional = new Set(["wallet", "wizard"]); // first positional is a field, not a flag
    let checked = 0;
    for (const action of ACTIONS) {
      let argv: string[];
      try {
        ({ argv } = buildArgv(action, { chain: "ink" }));
      } catch (e: any) {
        // A required field with no value is a different test's business; the
        // subcommand still has to be there once it is filled, so build with it.
        if (!/is required/i.test(e.message)) throw e;
        const filled: Record<string, unknown> = { chain: "ink" };
        for (const f of action.fields) if (f.required) filled[f.key] = f.type === "number" ? 1 : "0x" + "11".repeat(20);
        ({ argv } = buildArgv(action, filled));
      }
      checked++;
      if (positional.has(action.id)) {
        // `wallet status` and the wizard take a positional, not a dashed verb.
        expect(COMMAND_FLAG[action.id], `${action.id} should not have a COMMAND_FLAG`).toBeUndefined();
        continue;
      }
      expect(COMMAND_FLAG[action.id], `${action.id} is missing from COMMAND_FLAG`).toBeTruthy();
      expect(argv[0], `${action.id} builds an argv that names another command`).toBe(COMMAND_FLAG[action.id]);
    }
    expect(checked, "no action was actually built").toBe(ACTIONS.length);
  });

  it("the window's argv preview reads the flag from the action, not a second table", () => {
    // The renderer kept its own COMMAND_FLAGS beside the registry's COMMAND_FLAG;
    // adding tokens-ape to one made the preview say `minter --chain ink` for an
    // action the run would have sent correctly.
    expect(src("src/gui/app/renderer/app.js")).not.toMatch(/const COMMAND_FLAGS\s*=/);
    const sent = actionsWithFlags();
    expect(sent.length).toBe(ACTIONS.length);
    for (const action of sent) {
      expect(action.commandFlag, `${action.id} reaches the window without a flag`)
        .toBe(COMMAND_FLAG[action.id]);
    }
  });

  it("and it carries its picked rows to the buy, like the other scanners", () => {
    expect(VM.pickPrimary(actionById("tokens-ape"))).toEqual({
      kind: "carry",
      dest: "token-buy",
      alsoFills: true,
    });
  });
});

describe("F1 — no keys is a different sentence in each driver", () => {
  it("a window is told about the wallet screen, because a window has no shell", () => {
    const saved = process.env.MINTER_GUI_DRIVEN;
    process.env.MINTER_GUI_DRIVEN = "1";
    try {
      const message = noKeysError().message;
      expect(message).toMatch(/Wallet screen/);
      expect(message).toMatch(/WALLETS_FILE/);
      expect(message).not.toMatch(/run interactively/);
    } finally {
      if (saved === undefined) delete process.env.MINTER_GUI_DRIVEN;
      else process.env.MINTER_GUI_DRIVEN = saved;
    }
  });

  it("a pipe is told what to export, because a pipe has no wallet screen", () => {
    const saved = process.env.MINTER_GUI_DRIVEN;
    delete process.env.MINTER_GUI_DRIVEN;
    try {
      const message = noKeysError().message;
      expect(message).toMatch(/PRIVATE_KEY/);
      expect(message).not.toMatch(/Wallet screen/);
    } finally {
      if (saved !== undefined) process.env.MINTER_GUI_DRIVEN = saved;
    }
  });
});
