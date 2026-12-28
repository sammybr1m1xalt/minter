// ── Wallet-file verbs ────────────────────────────────────────────────────────
//
// `minter decrypt` is what people type — the help says `wallet <cmd>` and the
// verb is what they remember. It used to fall through to the mint path, where
// "decrypt" became the *target*: the run went looking for a collection called
// "decrypt", resolved one on Ethereum, refused it against the configured chain,
// and printed `[resolveTarget] "decrypt" is on ethereum, not ink-sepolia`.
//
// A wallet file is not a contract. It holds keys, the keys are not tied to any
// network, and these verbs never reach target resolution. This lives in its own
// module so the rule can be tested without running main().

/** Subcommands of `npm start -- wallet <cmd>`, used only to explain a typo. */
export const WALLET_FILE_COMMANDS = new Set(["status", "encrypt", "decrypt", "help"]);

/** The wallet-file verbs, usable without the `wallet` prefix. */
export const WALLET_FILE_VERBS = new Set(["status", "encrypt", "decrypt"]);

/**
 * Flags that do not claim a mint, so a bare verb followed by them is still the
 * wallet file: `decrypt --wallets all` is a file command with a stray mint flag.
 * Anything else (`status --chain base --at "in 5m"`) is left to be the target it
 * looks like.
 */
export const NEUTRAL_FLAGS = new Set(["--wallets", "-w", "--yes", "-y", "--debug", "--help", "-h"]);

/** `wallet decrypt`, `wallets decrypt`, `--wallet decrypt` and bare `decrypt`. */
export function isWalletFileInvocation(argv: string[]): { handled: boolean; verb?: string } {
  const first = (argv[0] ?? "").trim().toLowerCase();
  if (isWalletFileCommand(argv[0])) return { handled: true, verb: (argv[1] ?? "").trim().toLowerCase() };
  if (!WALLET_FILE_VERBS.has(first)) return { handled: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") || a.startsWith("-")) {
      if (!NEUTRAL_FLAGS.has(a.toLowerCase())) return { handled: false };
      // `--wallets all` carries a value; skip it so the verb is not judged on a slug.
      if ((a === "--wallets" || a === "-w") && argv[i + 1] && !argv[i + 1].startsWith("-")) i++;
    }
  }
  return { handled: true, verb: first };
}

/**
 * `wallet` is the command; `wallets` is an alias for older habits, and
 * `--wallet` is accepted because every other CLI surface here is dashed and
 * that is the spelling people reach for. `--wallets` (plural) is NOT one of
 * them — it is the mint flag that selects wallets.
 */
export function isWalletFileCommand(arg: string | undefined): boolean {
  return arg === "wallet" || arg === "wallets" || arg === "--wallet";
}
