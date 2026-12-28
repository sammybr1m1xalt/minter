// The GUI used to report "unlocked" for any string. These tests pin the rule
// that replaced it: a passphrase is only held when it provably opens the wallet
// file the CLI would read, and every other state says what it is.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkWalletPassphrase } from "../src/gui/wallet-check";
import { encryptWalletPayload } from "../src/wallet-file";

const PK = "0x" + "11".repeat(32);
const PK2 = "0x" + "22".repeat(32);
const PASS = "correct horse battery staple";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minter-wallet-check-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const write = (name: string, body: string): string => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, body);
  return p;
};

const encryptedFile = (name = "enc.json", keys = [PK]) =>
  write(name, encryptWalletPayload({ wallets: keys.map((k) => ({ pk: k })) }, PASS));

describe("checkWalletPassphrase", () => {
  it("verifies a correct passphrase against an encrypted file", () => {
    const p = encryptedFile("good.json");
    const check = checkWalletPassphrase(PASS, p);
    expect(check.state).toBe("encrypted");
    expect(check.verified).toBe(true);
    expect(check.usable).toBe(true);
    expect(check.walletCount).toBe(1);
    expect(check.note).toMatch(/unlocked/);
  });

  it("counts every wallet in the file", () => {
    const p = encryptedFile("two.json", [PK, PK2]);
    expect(checkWalletPassphrase(PASS, p).walletCount).toBe(2);
  });

  it("refuses a wrong passphrase instead of holding it", () => {
    const p = encryptedFile("wrong.json");
    const check = checkWalletPassphrase("not the passphrase", p);
    expect(check.state).toBe("encrypted");
    expect(check.verified).toBe(false);
    expect(check.usable).toBe(false);
    expect(check.note).toMatch(/wrong passphrase/i);
  });

  it("says there is nothing to unlock when the file is absent", () => {
    const check = checkWalletPassphrase(PASS, path.join(dir, "does-not-exist.json"));
    expect(check.state).toBe("absent");
    expect(check.usable).toBe(false);
    expect(check.note).toMatch(/no wallet file/);
  });

  it("does not keep a passphrase for a plaintext file", () => {
    const p = write("plain.json", JSON.stringify({ wallets: [{ pk: PK }] }));
    const check = checkWalletPassphrase(PASS, p);
    expect(check.state).toBe("plaintext");
    expect(check.verified).toBe(false);
    expect(check.usable).toBe(false);
    expect(check.walletCount).toBe(1);
    expect(check.note).toMatch(/not encrypted/);
  });

  it("never reports an unreadable file as unlocked", () => {
    const p = write("junk.json", "{ this is not json");
    const check = checkWalletPassphrase(PASS, p);
    expect(check.state).toBe("malformed");
    expect(check.usable).toBe(false);
    expect(check.note).toMatch(/not readable|not valid JSON/);
  });

  it("does not claim success when the envelope opens but the payload is not ours", () => {
    const p = write("odd.json", encryptWalletPayload("just a string", PASS));
    const check = checkWalletPassphrase(PASS, p);
    expect(check.verified).toBe(true);
    expect(check.walletCount).toBeNull(); // unknown, not zero
  });

  it("resolves the file the CLI would read when no path is given", () => {
    const p = encryptedFile("env.json");
    const before = process.env.WALLETS_FILE;
    process.env.WALLETS_FILE = p;
    try {
      expect(checkWalletPassphrase(PASS).usable).toBe(true);
    } finally {
      if (before === undefined) delete process.env.WALLETS_FILE;
      else process.env.WALLETS_FILE = before;
    }
  });
});
