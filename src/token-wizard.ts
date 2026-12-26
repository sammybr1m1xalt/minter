// ── Interactive fungible-token branch of the wizard ───────────────────────────
//
// Reached from wizard step 2b when the operator says this run is about tokens
// rather than NFT mints. It intentionally CALLS THE EXISTING CLI HANDLERS with
// explicit --chain / --rpc rather than duplicating their gates:
//   --tokens-hot, --tokens-ape, --volume-sweep, --classify, --token-buy,
//   --lp-inspect, --lp-create (create or --supply, v2 / v3 / v4)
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
  | "hot" | "ape" | "sweep" | "classify" | "buy" | "inspect" | "create" | "supply"
  | "switch-nft" | "exit";

type PoolTag = "v2" | "v3" | "v4";

const OPERATIONS: Array<{ label: string; value: Operation; hint: string }> = [
  { label: "Discover newly active ERC-20s", value: "hot", hint: "--tokens-hot (read-only)" },
  { label: "Ape a hot ERC-20 (rank → dossier → amount → buy)", value: "ape", hint: "--tokens-ape (dry-run first)" },
  { label: "Thin-liquidity / high-volume sweep", value: "sweep", hint: "--volume-sweep (read-only, OpenSea + on-chain fallback)" },
  { label: "Classify a contract address", value: "classify", hint: "--classify (ERC-20/BEP-20 vs NFT)" },
  { label: "Inspect a liquidity pool", value: "inspect", hint: "--lp-inspect (read-only)" },
  { label: "Buy an ERC-20 via OpenSea swap", value: "buy", hint: "--token-buy (dry-run first)" },
  { label: "Create the first pool for an LP-less token", value: "create", hint: "--lp-create (v2/v3/v4, dry-run first)" },
  { label: "Supply liquidity to an existing pool", value: "supply", hint: "--lp-create --supply (v2/v3/v4, dry-run first)" },
  { label: "Switch to NFT minting", value: "switch-nft", hint: "continue the NFT wizard" },
  { label: "Exit", value: "exit", hint: "end this run" },
];

const POOL_TYPES: Array<{ label: string; value: PoolTag; hint: string }> = [
  { label: "V2 — constant-product pair (fixed 0.30%)", value: "v2", hint: "Uniswap/PancakeSwap V2" },
  { label: "V3 — concentrated-liquidity pool", value: "v3", hint: "enabled fee tiers + tick range" },
  { label: "V4 — singleton CL pool (Infinity CL on BNB)", value: "v4", hint: "PoolKey + Permit2, no ERC-20 LP token" },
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
  if (op === "sweep") {
    const source = await askChoice("Sweep data source", [
      { label: "Auto — OpenSea first, bounded on-chain fallback", value: "auto", hint: "recommended" },
      { label: "On-chain only — Chainlink USD anchor + pool Swap logs", value: "onchain", hint: "no OpenSea key needed" },
      { label: "OpenSea only — indexed market data", value: "opensea", hint: "needs an OpenSea key" },
    ], 0);
    return runVolumeSweepCli(["--chain", chainKey, ...rpcArgs, "--source", source]);
  }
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

  // create | supply — choose the pool type first, then its parameters.
  const mode = op === "supply" ? "supply" : "create";
  const poolType = await askChoice(
    mode === "create" ? "Which pool type do you want to create?" : "Which pool type do you want to supply to?",
    POOL_TYPES, 0
  );
  const token = await askAddress(mode === "create"
    ? "ERC-20 contract address that has no pool yet"
    : "ERC-20 contract address of one side of the pool");
  const pairToken = poolType === "v4" && mode === "create"
    ? "" // V4 native is address(0); optional ERC-20 counterpart below
    : (await askText("Pair token address (blank = chain wrapped native)", "")).trim().toLowerCase();
  if (poolType === "v4" && mode === "create" && !pairToken) {
    console.log(chalk.gray("  V4 default: currency0 = native (address(0)), currency1 = your token."));
  }
  const fundFromGas = mode === "supply" && poolType === "v2" &&
    await askYesNo("Wallet only has native gas token — buy both pool sides and wrap/swap first?", false);
  const fundNative = fundFromGas
    ? (await askText(`Native budget to split across both sides (${chainKey} gas token)`, "")).trim()
    : null;
  const amount0 = fundFromGas ? null : (await askText("Seed amount of token0 (human units)", "")).trim();
  const feePct = poolType === "v3" || (poolType === "v4" && mode === "create")
    ? await askNumber("Fee percentage (V3 enabled tiers; V4 0.0001..100)", 0.05, { min: 0.0001, max: 100 })
    : null;
  const tickSpacing = poolType === "v4" && mode === "create"
    ? await askNumber("CL tick spacing (1..32767, e.g. 10 / 60 / 200)", 60, { min: 1, max: 32767 })
    : null;
  const initialPrice = mode === "create"
    ? (await askText("Initial price: amount1 per 1 amount0 (YOU set the price)", "")).trim()
    : null;
  const poolId = poolType === "v4" && mode === "supply"
    ? (await askText("CL poolId (0x + 64 hex, blank = discover)", "")).trim().toLowerCase()
    : null;
  const rbf = await askYesNo("Enable replace-by-fee on stalled steps?", false);

  const common = [token, "--chain", chainKey, ...rpcArgs, "--pool-type", poolType,
    ...(amount0 ? ["--amount0", amount0] : []),
    ...(mode === "supply" ? ["--supply"] : []),
    ...(fundFromGas && fundNative ? ["--fund-from-gas", "--fund-native", fundNative] : []),
    ...(initialPrice ? ["--initial-price", initialPrice] : []),
    ...(feePct != null ? ["--fee", String(feePct)] : []),
    ...(tickSpacing != null ? ["--tick-spacing", String(tickSpacing)] : []),
    ...(pairToken ? ["--pair-token", pairToken] : []),
    ...(poolId ? ["--pool-id", poolId] : []),
    ...(rbf ? ["--rbf"] : [])];
  const dry = await runLpCreateCli([...common, "--dry-run"]);
  if (dry !== 0 || !(await askYesNo(
    mode === "create" ? "Dry run passed — create the pool and seed liquidity?" : "Dry run passed — supply the liquidity?",
    false
  ))) return dry;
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
