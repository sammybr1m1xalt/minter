// ── Does this passphrase actually open the wallet file? ──────────────────────
//
// The GUI used to answer `{held: true}` for any string a user typed. "Held" is
// not "working": a typo, or an unlock attempted on a machine with no wallet file
// at all, still lit the "unlocked" badge and only failed later inside a child
// with a generic message — which reads exactly like "unlock is broken".
//
// So the check is real: read the file, and if it is encrypted, try to decrypt it.
// Nothing here signs, spawns or writes. `unknown ≠ ok` — a file that cannot be
// classified is reported as such and never as unlocked.

import {
  decryptWalletText,
  extractKeys,
  readWalletFile,
  readWalletFilePath,
  walletFileState,
} from "../wallet-file";

export type WalletFileKind = "absent" | "plaintext" | "encrypted" | "malformed";

export interface WalletPassCheck {
  /** What is on disk. */
  state: WalletFileKind;
  /** The file the CLI would read (WALLETS_FILE or wallets.json). */
  path: string;
  /** True when a passphrase was needed and opened the file. */
  verified: boolean;
  /** True when a worker child can be given this passphrase. */
  usable: boolean;
  /** Only meaningful when the file decrypted. */
  walletCount: number | null;
  /** One line the UI can show as-is. */
  note: string;
}

/**
 * @param passphrase the candidate passphrase
 * @param filePath   defaults to the CLI's own resolution (`WALLETS_FILE`)
 */
export function checkWalletPassphrase(
  passphrase: string,
  filePath: string = process.env.WALLETS_FILE || "wallets.json"
): WalletPassCheck {
  const state = walletFileState(filePath);

  if (state === "absent") {
    // Nothing to unlock, and a secret that cannot ever be used is pure liability.
    return {
      state,
      path: filePath,
      verified: false,
      usable: false,
      walletCount: null,
      note: `no wallet file at ${filePath} — keys would have to come from the environment, so nothing was unlocked`,
    };
  }

  const text = readWalletFilePath(filePath);
  if (text == null) {
    return {
      state: "malformed",
      path: filePath,
      verified: false,
      usable: false,
      walletCount: null,
      note: `${filePath} exists but could not be read`,
    };
  }

  const file = readWalletFile(text);

  if (file.kind === "malformed") {
    return {
      state: "malformed",
      path: filePath,
      verified: false,
      usable: false,
      walletCount: null,
      note: `${filePath} is not readable as a wallet file: ${file.error}`,
    };
  }

  if (file.kind === "plain") {
    // Unencrypted: the passphrase is not used at all, so do not keep it.
    const count = extractKeys(file.value).length;
    return {
      state: "plaintext",
      path: filePath,
      verified: false,
      usable: false,
      walletCount: count,
      note: `${filePath} is not encrypted (${count} wallet${count === 1 ? "" : "s"}) — no passphrase needed`,
    };
  }

  try {
    const decrypted = decryptWalletText(file.envelope, passphrase);
    // The envelope opened. Counting is a separate question, and "the payload is
    // not a wallet shape" is unknown, not zero — an empty list is the only zero.
    let count: number | null = null;
    try {
      const payload = JSON.parse(decrypted);
      const list = Array.isArray(payload) ? payload : payload?.wallets;
      if (Array.isArray(list)) count = extractKeys(payload).length;
    } catch (e: any) {
      count = null;
    }
    return {
      state: "encrypted",
      path: filePath,
      verified: true,
      usable: true,
      walletCount: count,
      note: `unlocked ${filePath}${count == null ? "" : ` (${count} wallet${count === 1 ? "" : "s"})`}`,
    };
  } catch (e: any) {
    return {
      state: "encrypted",
      path: filePath,
      verified: false,
      usable: false,
      walletCount: null,
      note: e?.message ?? "wrong passphrase, or the encrypted wallet file is damaged.",
    };
  }
}
