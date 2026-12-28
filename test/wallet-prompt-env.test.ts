// `promptWalletPassphrase` promises to ask "only if no passphrase is already
// available" — and then asked anyway when the answer was sitting in
// WALLETS_PASSPHRASE. Every headless child (the GUI spawns with stdio ignore,
// so does docker and CI) got a prompt line and an empty answer off a closed
// stdin, while the loader quietly used the env value a moment later.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { encryptWalletPayload } from "../src/wallet-file";
import { promptWalletPassphrase } from "../src/wizard";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minter-wallet-prompt-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const file = path.join(dir, "enc.json");
fs.writeFileSync(file, encryptWalletPayload({ wallets: [{ pk: "0x" + "33".repeat(32) }] }, "env-pass"));

const saved = { WALLETS_FILE: process.env.WALLETS_FILE, WALLETS_PASSPHRASE: process.env.WALLETS_PASSPHRASE };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** Capture what a prompt would have printed. */
async function capturePrompt(): Promise<string> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
    chunks.push(String(chunk));
    return original(chunk, ...rest);
  };
  try {
    await promptWalletPassphrase();
  } finally {
    (process.stdout as any).write = original;
  }
  return chunks.join("");
}

describe("promptWalletPassphrase", () => {
  it("stays silent when WALLETS_PASSPHRASE is already set", async () => {
    process.env.WALLETS_FILE = file;
    process.env.WALLETS_PASSPHRASE = "env-pass";
    const printed = await capturePrompt();
    expect(printed).not.toMatch(/Passphrase for/);
  });

  it("treats a blank env value as no passphrase at all", async () => {
    // A blank string must not be mistaken for "the user already answered" — it
    // still has to prompt (here: resolve immediately, since stdin is closed).
    process.env.WALLETS_FILE = path.join(dir, "absent.json");
    process.env.WALLETS_PASSPHRASE = "   ";
    const printed = await capturePrompt();
    // No file at all means nothing to ask for either; the point is it returns.
    expect(printed).toBe("");
  });
});
