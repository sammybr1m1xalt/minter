// ── Shared wallet loading + interactive choice for token buy/ape flows ────────
//
// The NFT wizard and --hot both load wallets through wizard.ts (so encrypted
// wallets.json works with an interactive passphrase prompt) and let the operator
// pick which wallet sends. Token flows used to silently take loaded[0] inside
// --token-buy, with no choice and no early wallet loading. This module shares
// the exact wizard loader/selector and adds a numbered interactive prompt.

import chalk from "chalk";
import {
  loadEnvKeys, promptWalletPassphrase, refuseLockedWallet, selectFromLoaded, walletFileLocked, walletFilePath,
  type LoadedWallet,
} from "./wizard";
import { askChoices } from "./prompt";

export interface WalletChoice {
  /** Selected wallets, in order (round-robin across picked tokens). */
  wallets: LoadedWallet[];
  /** Every loaded wallet, so callers can map back to 1-based --wallets indices. */
  all: LoadedWallet[];
  /** Strict --wallets spec selecting exactly `wallets` from `all`. */
  spec: string;
}

/**
 * Unlock + load wallets and choose which one(s) may sign.
 * - `--wallets` spec (all | N | 1,3,4): strict headless selection, no prompt.
 * - interactive TTY: print numbered addresses and ask for a choice.
 * - non-TTY with no spec: first wallet only (never block on a picker).
 */
export async function promptWalletChoice(spec?: string | null): Promise<WalletChoice | null> {
  await promptWalletPassphrase();
  const all = loadEnvKeys();
  if (!all.length) {
    if (walletFileLocked()) return refuseLockedWallet();
    console.error(
      chalk.red(
        `\n❌ No usable wallet key from ${walletFilePath()} or the environment. ` +
          `For an encrypted file, set WALLETS_PASSPHRASE or run interactively to be asked. ` +
          `Nothing was sent.\n`
      )
    );
    return null;
  }
  let picked: LoadedWallet[];
  if (spec) {
    try {
      picked = selectFromLoaded(all, spec);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.\n`));
      return null;
    }
    if (!picked.length) {
      console.error(chalk.red(`\n❌ --wallets "${spec}" selected no wallet. Nothing was sent.\n`));
      return null;
    }
  } else if (!process.stdin.isTTY) {
    picked = all.slice(0, 1);
    console.log(
      chalk.gray(`  Using first loaded wallet ${picked[0].address} (non-interactive; pass --wallets to choose).`)
    );
  } else {
    // In this numbered menu a lone number means THAT wallet (not "first N" as
    // in the headless --wallets spec); multiple choices run in the typed order.
    const indices = await askChoices<string>(
      "Which wallet(s) should buy?",
      [...all.map((w, i) => ({ label: w.address, value: String(i + 1) })),
        { label: "All wallets", value: "all" }],
      { defaultIndex: 0 }
    );
    picked = indices.includes("all")
      ? all
      : indices.map((s) => all[Number(s) - 1]);
  }
  const chosenSpec = picked.map((w) => all.indexOf(w) + 1).join(",");
  return { wallets: picked, all, spec: chosenSpec };
}
