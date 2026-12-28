// ── The wallet gate ──────────────────────────────────────────────────────────
//
// A run may reach the point where it needs a key and find the wallet locked:
// `wallets.json` is encrypted and no passphrase is available in this process.
// That is an ordinary outcome — the screening output is already printed, nothing
// was signed — so it gets a name, a line, and an exit code of its own instead of
// a vague "no usable wallet" or, worse, a prompt aimed at a closed stdin.
//
// The code is what lets the window ask for the key *after* the run: a child that
// exits 3 is reported as "stopped where it needed the wallet", and the passphrase
// popover opens on its own. Scripts get the same distinction for free.
//
// Deliberately dependency-free: the GUI main process imports the constant, and
// pulling chalk/ethers into a window's boot path to read one number would be a
// poor trade.

/** Exit code for "the run needed the wallet and the wallet was locked". */
export const WALLET_LOCKED_EXIT = 3;

// Set by the loader that refused, read by the command that returns the code.
// One process serves one command, so a plain module flag is the whole mechanism.
let lockedThisRun = false;

/** Mark this run as having stopped at the locked wallet. */
export function markWalletLocked(): void {
  lockedThisRun = true;
}

/** Whether this process already stopped because the wallet was locked. */
export function walletWasLocked(): boolean {
  return lockedThisRun;
}

/**
 * The exit code to return after a wallet load failed.
 *
 * Callers already return `2` for "refused before sending"; this keeps that as the
 * default and only sharpens it to 3 when the refusal was specifically the locked
 * file, so the window can offer the passphrase instead of showing a bare number.
 */
export function walletStopCode(fallback = 2): number {
  return lockedThisRun ? WALLET_LOCKED_EXIT : fallback;
}

/** Tests only: clear the latch between cases in one module instance. */
export function resetWalletGate(): void {
  lockedThisRun = false;
}
