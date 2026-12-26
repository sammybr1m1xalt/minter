// ── Shared wallet loading + interactive choice for token buy/ape flows ────────
//
// The NFT wizard and --hot both load wallets through wizard.ts (so encrypted
// wallets.json works with an interactive passphrase prompt) and let the operator
// pick which wallet sends. Token flows used to silently take loaded[0] inside
// --token-buy, with no choice and no early wallet loading. This module shares
// the exact wizard loader/selector and adds a numbered interactive prompt.

import chalk from "chalk";
import {
  loadEnvKeys, promptWalletPassphrase, selectFromLoaded, walletFilePath,
  type LoadedWallet,
} from "./wizard";
import { askText } from "./prompt";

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
    console.log(chalk.bold.white("\nLoaded wallets"));
    all.forEach((w, i) => {
      console.log(`    ${chalk.bold.cyan(`${i + 1})`)} ${w.address}`);
    });
    for (;;) {
      const answer = (await askText(
        "Which wallet(s) should buy? (1 = first wallet, 1,3, all)", "1"
      )).trim() || "1";
      // In this numbered list a lone number means THAT wallet, not "first N"
      // (the shared --wallets spec uses count semantics for headless runs).
      if (/^\d+$/.test(answer)) {
        const idx = Number(answer);
        if (idx >= 1 && idx <= all.length) {
          picked = [all[idx - 1]];
          break;
        }
        console.log(chalk.red(`  ✗ Enter a number between 1 and ${all.length}, or 1,3 / all.`));
        continue;
      }
      try {
        picked = selectFromLoaded(all, answer);
        break;
      } catch (e: any) {
        console.log(chalk.red(`  ✗ ${e?.message ?? e}`));
      }
    }
  }
  const chosenSpec = picked.map((w) => all.indexOf(w) + 1).join(",");
  return { wallets: picked, all, spec: chosenSpec };
}
