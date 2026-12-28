// The wallet gate: a run that needs a key must never die asking for one.
//
// The report this file pins: a windowed run of `hot` printed its ranking table,
// reached the wallet, found wallets.json encrypted, and — because the GUI spawns
// children with stdin closed — printed "Passphrase for wallets.json:" and then
// "Input closed — aborting. Nothing was sent." with exit 130. The run had done all
// its work and threw it away at the last question.
//
// Three promises are tested here:
//   1. no loader prompts when there is no terminal to answer on;
//   2. a locked wallet is named as locked, with the fix, and nothing is sent;
//   3. the outcome carries its own exit code so the window can ask afterwards.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { encryptWalletPayload } from "../src/wallet-file";
import {
  loadEnvKeys,
  promptKeys,
  promptWalletPassphrase,
  refuseLockedWallet,
  walletFileLocked,
} from "../src/wizard";
import { GuiDriver } from "../src/gui/app/driver";
import {
  WALLET_LOCKED_EXIT,
  resetWalletGate,
  walletStopCode,
  walletWasLocked,
} from "../src/wallet-gate";
import { promptsAvailable } from "../src/prompt";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minter-wallet-gate-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const lockedFile = path.join(dir, "wallets.json");
fs.writeFileSync(lockedFile, encryptWalletPayload({ wallets: [{ pk: "0x" + "44".repeat(32) }] }, "s3cret"));

const plainFile = path.join(dir, "plain.json");
fs.writeFileSync(plainFile, JSON.stringify({ wallets: [{ pk: "0x" + "55".repeat(32) }] }));

const saved = {
  WALLETS_FILE: process.env.WALLETS_FILE,
  WALLETS_PASSPHRASE: process.env.WALLETS_PASSPHRASE,
  PRIVATE_KEY: process.env.PRIVATE_KEY,
  PRIVATE_KEYS: process.env.PRIVATE_KEYS,
};

function clearWalletEnv(): void {
  delete process.env.WALLETS_FILE;
  delete process.env.WALLETS_PASSPHRASE;
  delete process.env.PRIVATE_KEY;
  delete process.env.PRIVATE_KEYS;
}

beforeEach(() => {
  clearWalletEnv();
  resetWalletGate();
  // There is no terminal under a test runner, which is exactly the GUI's
  // situation. Asserted here so the rest of the file means what it says.
  Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
  expect(promptsAvailable()).toBe(false);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetWalletGate();
});

/** Collect everything a function prints. Vitest owns the console, so patch it. */
function capture<T>(fn: () => T): { out: string; result: T } {
  const chunks: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args: any[]) => chunks.push(args.map(String).join(" ") + "\n");
  console.error = (...args: any[]) => chunks.push(args.map(String).join(" ") + "\n");
  try {
    const result = fn();
    return { out: chunks.join(""), result };
  } finally {
    console.log = log;
    console.error = error;
  }
}

describe("promptWalletPassphrase without a terminal", () => {
  it("does not ask, and does not hang, on an encrypted file", async () => {
    process.env.WALLETS_FILE = lockedFile;
    const chunks: string[] = [];
    const log = console.log;
    const write = process.stdout.write.bind(process.stdout);
    console.log = (...args: any[]) => chunks.push(args.map(String).join(" "));
    (process.stdout as any).write = (c: any, ...rest: any[]) => {
      chunks.push(String(c));
      return write(c, ...rest);
    };
    try {
      // The old code awaited askHidden() here: readline on a closed stdin printed
      // the prompt, saw EOF, and exited 130. No prompt now, and it resolves.
      await promptWalletPassphrase();
    } finally {
      console.log = log;
      (process.stdout as any).write = write;
    }
    expect(chunks.join("")).not.toMatch(/Passphrase for/);
    expect(walletFileLocked()).toBe(true);
  });

  it("still reports not-locked when the passphrase is in the environment", () => {
    process.env.WALLETS_FILE = lockedFile;
    process.env.WALLETS_PASSPHRASE = "s3cret";
    expect(walletFileLocked()).toBe(false);
  });

  it("does not call a plaintext file locked", () => {
    process.env.WALLETS_FILE = plainFile;
    expect(walletFileLocked()).toBe(false);
    expect(loadEnvKeys().length).toBe(1);
  });
});

describe("the locked wallet is named, not merely failed", () => {
  it("prints the fix and the fact that nothing was sent", () => {
    process.env.WALLETS_FILE = lockedFile;
    const { out, result } = capture(() => refuseLockedWallet());
    expect(result).toBeNull();
    expect(out).toMatch(/No wallet could be loaded/);
    expect(out).toMatch(/WALLETS_PASSPHRASE/);
    expect(out).toMatch(/window/); // where the passphrase is asked for after the run
    expect(out).toMatch(/nothing was sent/i);
    // No "aborting" theatre: this is an outcome, not a crash.
    expect(out).not.toMatch(/Input closed/);
    expect(out).not.toMatch(/aborting/);
  });

  it("turns the refusal into exit 3, and leaves every other refusal at 2", () => {
    expect(walletStopCode()).toBe(2);
    process.env.WALLETS_FILE = lockedFile;
    refuseLockedWallet();
    expect(walletWasLocked()).toBe(true);
    expect(walletStopCode()).toBe(WALLET_LOCKED_EXIT);
    expect(WALLET_LOCKED_EXIT).toBe(3);
    resetWalletGate();
    expect(walletStopCode()).toBe(2);
  });

  it("keeps --wallets meaningful: a locked file loads nothing, so no index can point at it", () => {
    process.env.WALLETS_FILE = lockedFile;
    const keys = loadEnvKeys();
    expect(keys).toEqual([]);
    // Nothing was misleadingly reported as loaded either.
    expect(walletFileLocked()).toBe(true);
  });
});

describe("the window hears about the gate", () => {
  function stubSpawn() {
    const spawned: { argv: string[]; emit: (line: string) => void; exit: (code: number) => void }[] = [];
    const spawnImpl = (argv: string[], _env: any, onLine: any, onExit: any) => {
      const rec = {
        argv,
        emit: (line: string) => onLine("out", line),
        exit: (code: number) => onExit(code),
      };
      spawned.push(rec);
      return { stop: () => {} };
    };
    return { spawned, spawnImpl };
  }

  it("marks a job that ended at the locked wallet, and only that one", () => {
    const { spawned, spawnImpl } = stubSpawn();
    const driver = new GuiDriver({
      spawnImpl: spawnImpl as any,
      execPath: "/usr/bin/node",
      scriptPath: "/repo/dist/index.js",
      verifyPassphrase: () => ({ state: "encrypted", path: "wallets.json", verified: false, usable: false, walletCount: 0, note: "no" }) as any,
    });
    const ended: any[] = [];
    driver.onEnd((_e, job) => ended.push(job));

    driver.start("hot", { chain: "ink-sepolia", target: "1" });
    driver.start("doctor", {});
    spawned[0].exit(WALLET_LOCKED_EXIT);
    spawned[1].exit(2);
    expect(ended[0].walletLocked).toBe(true);
    expect(ended[1].walletLocked).toBe(false);
  });

  it("warns before the run that no passphrase is held", () => {
    const { spawnImpl } = stubSpawn();
    const driver = new GuiDriver({
      spawnImpl: spawnImpl as any,
      execPath: "/usr/bin/node",
      scriptPath: "/repo/dist/index.js",
      verifyPassphrase: () => ({ state: "encrypted", path: "wallets.json", verified: true, usable: true, walletCount: 1, note: "ok" }) as any,
    });
    const { warnings } = driver.start("hot", { chain: "ink-sepolia", target: "1" });
    expect(warnings.join(" ")).toMatch(/reading first and stop where it needs a key/);
    driver._holdPassphraseForTest("s3cret");
    const after = driver.start("hot", { chain: "ink-sepolia", target: "1" });
    expect(after.warnings.join(" ")).not.toMatch(/reading first/);
  });
});

describe("a locked wallet is the gate even when the loader throws", () => {
  // The gap this pins: the wizard, `--scatter` and the FCFS branch pasted keys
  // through promptKeys, which *threw* when the file was encrypted and there was no
  // terminal. The refusal was right and the code was 1, so the window showed
  // "refused" and never offered the passphrase — the one place it was needed.
  it("marks the gate when the key loader throws on a locked file", async () => {
    process.env.WALLETS_FILE = lockedFile;
    resetWalletGate();
    let caught: Error | null = null;
    try {
      await promptKeys({ info() {}, field() {}, warn() {} } as any, null);
    } catch (e: any) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught!.message).toMatch(/is encrypted and no passphrase is available/);
    // The latch is what turns an ordinary throw into "ask for the passphrase".
    expect(walletWasLocked()).toBe(true);
    expect(walletStopCode(1)).toBe(WALLET_LOCKED_EXIT);
  });

  it("does not mark the gate when there is simply no wallet file — that is a different fix", async () => {
    process.env.WALLETS_FILE = path.join(dir, "not-there.json");
    delete process.env.PRIVATE_KEY;
    delete process.env.PRIVATE_KEYS;
    resetWalletGate();
    let caught: Error | null = null;
    try {
      await promptKeys({ info() {}, field() {}, warn() {} } as any, null);
    } catch (e: any) {
      caught = e;
    }
    expect(caught!.message).toMatch(/Set PRIVATE_KEY/);
    expect(walletWasLocked()).toBe(false);
    expect(walletStopCode(1)).toBe(1);
  });
});

describe("the CLI's refusal exits ask the gate for the code", () => {
  // Pinned as source because the arms live in index.ts, whose import runs main().
  // The rule: no arm may hard-code `process.exit(1)` for a refusal, because the
  // same throw can be the locked wallet — and then the window must be told so.
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "index.ts"), "utf8");
  const arms = src.split("\n").filter((l, i, all) => {
    if (!/process\.exit\(1\);/.test(l)) return false;
    const ctx = all.slice(Math.max(0, i - 3), i).join("\n");
    return /failed: \$\{e\?\.message \?\? e\}|dumpError/.test(ctx);
  });

  it("has no action arm that hard-codes exit 1 after a throw", () => {
    expect(arms).toEqual([]);
  });

  it("routes the flagged-action refusals through walletStopCode", () => {
    expect(src).toMatch(/process\.exit\(walletStopCode\(1\)\);/);
  });
});
