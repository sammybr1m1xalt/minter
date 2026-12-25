// ── Interactive fungible-token branch of the wizard ───────────────────────────
//
// Reached from wizard step 2b when the operator says this run is about tokens
// rather than NFT mints. It intentionally CALLS THE EXISTING CLI HANDLERS with
// explicit --chain / --rpc rather than duplicating their gates:
//   --tokens-hot, --volume-sweep, --classify, --token-buy, --lp-inspect,
//   --lp-create
// Broadcast operations always run --dry-run first and require an explicit
// confirmation (plus an RBF opt-in) before the signing path is called.

import chalk from "chalk";
import type { ChainProfile } from "./chains";
import { promptRpc } from "./rpc-resolver";
import { askChoice, askText, askYesNo, askNumber } from "./prompt";
import { runTokenHotCli } from "./token-hot";
import { runTokenApeCli } from "./token-ape";
import { runVolumeSweepCli } from "./volume-sweep";
import { runClassifyCli } from "./classify";
import { runTokenBuyCli } from "./token-buy";
import { runLpInspectCli } from "./lp-inspect";
import { runLpCreateCli } from "./lp-create";

type Operation =
  | "hot" | "ape" | "sweep" | "classify" | "buy" | "inspect" | "create"
  | "switch-nft" | "exit";

const OPERATIONS: Array<{ label: string; value: Operation; hint: string }> = [
  { label: "Discover newly active ERC-20s", value: "hot", hint: "--tokens-hot (read-only)" },
  { label: "Ape a hot ERC-20 (rank → dossier → amount → buy)", value: "ape", hint: "--tokens-ape (dry-run first)" },
  { label: "Thin-liquidity / high-volume sweep", value: "sweep", hint: "--volume-sweep (read-only)" },
  { label: "Classify a contract address", value: "classify", hint: "--classify (ERC-20/BEP-20 vs NFT)" },
  { label: "Inspect a liquidity pool", value: "inspect", hint: "--lp-inspect (read-only)" },
  { label: "Buy an ERC-20 via OpenSea swap", value: "buy", hint: "--token-buy (dry-run first)" },
  { label: "Create the first pool for an LP-less token", value: "create", hint: "--lp-create (dry-run first)" },
  { label: "Switch to NFT minting", value: "switch-nft", hint: "continue the NFT wizard" },
  { label: "Exit", value: "exit", hint: "end this run" },
];

const askAddress = async (what: string): Promise<string> => {
  for (;;) {
    const raw = (await askText(`${what} (0x + 40 hex)`)).trim().toLowerCase();
    if (/^0x[0-9a-fA-F]{40}$/.test(raw)) return raw;
    console.log(chalk.red("  ✗ Enter a full 0x address (40 hex characters)."));
  }
};

/** Run one token operation through the existing CLI handler; returns its exit code. */
async function dispatchOperation(
  op: Exclude<Operation, "switch-nft" | "exit">,
  chainKey: string, rpcArgs: string[]
): Promise<number> {
  if (op === "hot") return runTokenHotCli(["--chain", chainKey, ...rpcArgs]);
  if (op === "ape") return runTokenApeCli(["--chain", chainKey, ...rpcArgs]);
  if (op === "sweep") return runVolumeSweepCli(["--chain", chainKey, ...rpcArgs]);
  if (op === "inspect") {
    const pool = await askAddress("Pool contract address");
    const pos = (await askText("Position size in USD (optional, for IL scenario)", "")).trim();
    return runLpInspectCli([pool, "--chain", chainKey, ...rpcArgs,
      ...(pos ? ["--position-usd", pos] : [])]);
  }
  if (op === "classify") {
    const addr = await askAddress("Contract address to classify");
    return runClassifyCli([addr, "--chain", chainKey, ...rpcArgs]);
  }
  if (op === "buy") {
    const token = await askAddress("ERC-20 contract address to buy");
    const amount = (await askText("Amount of native token to spend", "")).trim();
    if (!amount || !/^\d+(\.\d+)?$/.test(amount)) {
      console.error(chalk.red("  ✗ Enter a positive decimal amount."));
      return 2;
    }
    const rbf = await askYesNo("Enable replace-by-fee if the swap stalls?", false);
    const dryArgs = [token, "--amount", amount, "--chain", chainKey, ...rpcArgs, "--dry-run", ...(rbf ? ["--rbf"] : [])];
    const dry = await runTokenBuyCli(dryArgs);
    if (dry !== 0 || !(await askYesNo("Dry run passed — broadcast the swap?", false))) return dry;
    return runTokenBuyCli([token, "--amount", amount, "--chain", chainKey, ...rpcArgs, "--yes",
      ...(rbf ? ["--rbf"] : [])]);
  }
  // create
  const token = await askAddress("ERC-20 contract address that has no pool yet");
  const initialPrice = (await askText("Initial price: amount1 per 1 amount0 (YOU set the price)", "")).trim();
  const amount0 = (await askText("Seed amount of token0 (human units)", "")).trim();
  const feePct = await askNumber("Fee percentage (V2 is fixed 0.30%; V3 uses enabled tiers)", 0.05, { min: 0.0001, max: 65.535 });
  const pairToken = (await askText("Pair token address (blank = chain wrapped native)", "")).trim().toLowerCase();
  const rbf = await askYesNo("Enable replace-by-fee on stalled steps?", false);
  const common = [token, "--chain", chainKey, ...rpcArgs, "--initial-price", initialPrice,
    "--amount0", amount0, "--fee", String(feePct),
    ...(pairToken ? ["--pair-token", pairToken] : []), ...(rbf ? ["--rbf"] : [])];
  const dry = await runLpCreateCli([...common, "--dry-run"]);
  if (dry !== 0 || !(await askYesNo("Dry run passed — create the pool and seed liquidity?", false))) return dry;
  return runLpCreateCli([...common, "--yes"]);
}

export async function runTokenWizard(
  log: { field: (k: string, v: string) => void; info: (s: string) => void },
  chainProfile: ChainProfile,
  opts: { rpc?: string[] } = {}
): Promise<"done" | "nft"> {
  log.field("mode", "token");
  log.info("Wizard: fungible-token branch");
  console.log(chalk.bold.white(`\nFungible-token mode — ${chainProfile.name} (${chainProfile.key})`));
  console.log(chalk.gray("  Read-only screening first; broadcast paths always dry-run before signing."));

  const manualRpcs = opts.rpc?.length ? opts.rpc : await promptRpc(chainProfile);
  if (!manualRpcs.length) {
    throw new Error(`No RPC endpoints for ${chainProfile.name}. Set RPC_URL_${chainProfile.key.toUpperCase()} in .env, or pass one.`);
  }
  const rpcArgs = ["--rpc", manualRpcs[0]];

  for (;;) {
    const op = await askChoice("Token operation", OPERATIONS, 0);
    log.field("token_operation", op);
    if (op === "switch-nft") return "nft";
    if (op === "exit") return "done";
    try {
      const code = await dispatchOperation(op, chainProfile.key, rpcArgs);
      console.log(chalk.gray(`  Operation finished (exit ${code}).`));
    } catch (e: any) {
      console.error(chalk.red(`\n❌ ${e?.message ?? e}`));
    }
    if (!(await askYesNo("Another token operation?", false))) return "done";
  }
}
