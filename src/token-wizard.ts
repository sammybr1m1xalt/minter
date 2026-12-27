// ── Interactive fungible-token branch of the wizard ───────────────────────────
//
// Reached from wizard step 2b when the operator says this run is about tokens
// rather than NFT mints. It CALLS THE EXISTING CLI HANDLERS with explicit
// --chain / --rpc rather than duplicating their gates. No operation dead-ends at
// a read-only screen: discovery, sweep, classify, inspect, buy, create and
// supply all end with an actionable follow-up menu (buy, inspect, supply or
// create). Broadcast paths always dry-run first and require an explicit
// confirmation before signing.

import chalk from "chalk";
import { resolveChain, type ChainProfile } from "./chains";
import { promptRpc, resolveRpcsForChain } from "./rpc-resolver";
import { resolveDex } from "./lp-dexes";
import { promptPairSelection, type LpPoolType } from "./lp-pair-menu";
import { askChoice, askChoices, askText, askYesNo, askNumber } from "./prompt";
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
type FollowUp = "buy" | "inspect" | "supply" | "create" | "done";

const OPERATIONS: Array<{ label: string; value: Operation; hint: string }> = [
  { label: "Discover newly active ERC-20s → act on a pick", value: "hot", hint: "--tokens-hot (wallet + target choice → buy)" },
  { label: "Ape a hot ERC-20 (rank → dossier → amount → buy)", value: "ape", hint: "--tokens-ape (dry-run first)" },
  { label: "Thin-liquidity / high-volume sweep → act on a match", value: "sweep", hint: "--volume-sweep (OpenSea + on-chain fallback)" },
  { label: "Classify a contract address → act on it", value: "classify", hint: "--classify (ERC-20/BEP-20 vs NFT)" },
  { label: "Inspect a liquidity pool → supply/create/buy", value: "inspect", hint: "--lp-inspect (report + actions)" },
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

const FOLLOW_UPS: Array<{ label: string; value: FollowUp; hint: string }> = [
  { label: "Buy this token (dry-run first)", value: "buy", hint: "--token-buy" },
  { label: "Inspect its liquidity pools", value: "inspect", hint: "--lp-inspect" },
  { label: "Supply liquidity to a pool (dry-run first)", value: "supply", hint: "--lp-supply" },
  { label: "Create the first pool (dry-run first)", value: "create", hint: "--lp-create" },
  { label: "Done with this target", value: "done", hint: "back to token menu" },
];

const askAddress = async (what: string, fallback = ""): Promise<string> => {
  for (;;) {
    const raw = (await askText(`${what} (0x + 40 hex)${fallback ? ` [${fallback}]` : ""}`, fallback)).trim().toLowerCase();
    if (/^0x[0-9a-fA-F]{40}$/.test(raw)) return raw;
    console.log(chalk.red("  ✗ Enter a full 0x address (40 hex characters)."));
  }
};

async function buyTokenFlow(token: string, chainKey: string, rpcArgs: string[]): Promise<number> {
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

async function lpFlow(
  mode: "create" | "supply", chainKey: string, rpcArgs: string[],
  presetToken?: string | null, presetPool?: string | null
): Promise<{ code: number; token: string }> {
  const poolType = await askChoice(
    mode === "create" ? "Which pool type do you want to create?" : "Which pool type do you want to supply to?",
    POOL_TYPES, 0
  );
  const token = presetToken ?? await askAddress(mode === "create"
    ? "ERC-20 contract address that has no pool yet"
    : "ERC-20 contract address of one side of the pool");
  // Runtime-verified menu: native (auto-wrapped for V2/V3, address(0) for V4),
  // wrapped native, up to 5 stables ranked from live pool depth / verified
  // addresses, discovered existing pools (supply) and raw-CA fallback.
  const profile = resolveChain(chainKey);
  if (!profile) throw new Error(`Unknown chain "${chainKey}".`);
  const urls = resolveRpcsForChain(chainKey, [rpcArgs[1]]).urls;
  const pair = poolType === "v4" && mode === "supply"
    ? null
    : await promptPairSelection({
      chain: profile, token, urls, mode, poolType: poolType as LpPoolType,
    });
  const pool = poolType === "v2" && mode === "supply"
    ? (presetPool ?? pair?.pool ?? null)
    : null;
  const pairToken = pair && pair.pairToken !== "0x" + "0".repeat(40)
    ? pair.pairToken
    : ""; // V4 native currency0 = address(0), no --pair-token needed
  const fundFromGas = mode === "supply" && poolType === "v2" &&
    await askYesNo("Wallet only has native gas token — buy both pool sides and wrap/swap first?", false);
  const fundNative = fundFromGas
    ? (await askText(`Native budget to split across both sides (${chainKey} gas token)`, "")).trim()
    : null;
  const amount0 = fundFromGas ? null : (await askText("Seed amount of token0 (human units)", "")).trim();
  let feePct: number | null = pair?.feePct ?? null;
  if (feePct == null && poolType === "v3") {
    const tiers = Object.entries(resolveDex({ chain: chainKey, version: "v3" })?.feeTiers ?? {})
      .filter(([, spacing]) => spacing > 0).map(([pips]) => Number(pips) / 10_000).sort((a, b) => a - b);
    feePct = tiers.length
      ? await askChoice("V3 fee tier (enabled on this factory)",
        tiers.map((t) => ({ label: `${t}%`, value: t, hint: `${Math.round(t * 10_000)} pips` })),
        Math.max(0, tiers.indexOf(0.05)))
      : await askNumber("Fee percentage (V3 enabled tiers)", 0.05, { min: 0.0001, max: 100 });
  } else if (feePct == null && poolType === "v4" && mode === "create") {
    feePct = await askNumber("Fee percentage (V4 0.0001..100)", 0.05, { min: 0.0001, max: 100 });
  }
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
    ...(pool ? ["--pool", pool] : []),
    ...(poolId ? ["--pool-id", poolId] : []),
    ...(rbf ? ["--rbf"] : [])];
  const dry = await runLpCreateCli([...common, "--dry-run"]);
  if (dry !== 0 || !(await askYesNo(
    mode === "create" ? "Dry run passed — create the pool and seed liquidity?" : "Dry run passed — supply the liquidity?",
    false
  ))) return { code: dry, token };
  return { code: await runLpCreateCli([...common, "--yes"]), token };
}

async function followUp(
  action: Exclude<FollowUp, "done">, chainKey: string, rpcArgs: string[],
  presetToken?: string | null, presetPool?: string | null
): Promise<number> {
  if (action === "buy") {
    const token = presetToken ?? await askAddress("ERC-20 contract address to buy");
    return buyTokenFlow(token, chainKey, rpcArgs);
  }
  if (action === "inspect") {
    const target = presetPool ?? presetToken ?? await askAddress("Pool contract address or token CA");
    const pos = (await askText("Position size in USD (optional, for IL scenario)", "")).trim();
    return runLpInspectCli([target, "--chain", chainKey, ...rpcArgs,
      ...(pos ? ["--position-usd", pos] : [])], { wizard: true });
  }
  return (await lpFlow(action, chainKey, rpcArgs, presetToken, presetPool)).code;
}

async function offerFollowUp(
  chainKey: string, rpcArgs: string[],
  presetToken?: string | null, presetPool?: string | null
): Promise<void> {
  const target = presetPool ?? presetToken;
  if (target) console.log(chalk.gray(`  Target CA: ${target}`));
  // Multiple actions are allowed in ONE answer and executed in the EXACT order
  // the operator typed them (e.g. "3,1,2" → supply, then buy, then inspect).
  const selected = await askChoices("What would you like to do next?", FOLLOW_UPS, {
    defaultIndex: 4, allowEmpty: true, emptyHint: "Done with this target",
  });
  const actions: Exclude<FollowUp, "done">[] = [];
  for (const a of selected) {
    if (a === "done") break;
    actions.push(a);
  }
  for (const [i, action] of actions.entries()) {
    console.log(chalk.gray(`  Follow-up ${i + 1}/${actions.length}: ${FOLLOW_UPS.find((f) => f.value === action)?.label}`));
    try {
      const code = await followUp(action, chainKey, rpcArgs, presetToken, presetPool);
      console.log(chalk.gray(`  Follow-up finished (exit ${code}).`));
    } catch (e: any) {
      console.error(chalk.red(`\n❌ ${e?.message ?? e}`));
    }
  }
}

async function dispatchOperation(
  op: Exclude<Operation, "switch-nft" | "exit">,
  chainProfile: ChainProfile, rpcArgs: string[]
): Promise<number> {
  const chainKey = chainProfile.key;
  if (op === "hot" || op === "ape") {
    const code = op === "hot"
      ? await runTokenHotCli(["--chain", chainKey, ...rpcArgs])
      : await runTokenApeCli(["--chain", chainKey, ...rpcArgs]);
    await offerFollowUp(chainKey, rpcArgs);
    return code;
  }
  if (op === "sweep") {
    const source = await askChoice("Sweep data source", [
      { label: "Auto — OpenSea first, bounded on-chain fallback", value: "auto", hint: "recommended" },
      { label: "On-chain only — Chainlink USD anchor + pool Swap logs", value: "onchain", hint: "no OpenSea key needed" },
      { label: "OpenSea only — indexed market data", value: "opensea", hint: "needs an OpenSea key" },
    ], 0);
    let hits: Array<{ row: { address: string; symbol: string | null; liquidityMcapPct: number | null } }> = [];
    const code = await runVolumeSweepCli(["--chain", chainKey, ...rpcArgs, "--source", source], (found) => { hits = found; });
    const picked = hits.length ? await askChoices("Act on a sweep match", [
      ...hits.slice(0, 15).map((h) => ({
        label: `${h.row.symbol ?? "unknown"} ${h.row.address} · liq/mcap ${h.row.liquidityMcapPct?.toFixed(1) ?? "unknown"}%`,
        value: h.row.address,
      })),
      { label: "None — choose another action", value: "" },
    ], { defaultIndex: Math.min(hits.length, 15), allowEmpty: true, emptyHint: "None" }) : [];
    for (const addr of picked.filter(Boolean)) {
      await offerFollowUp(chainKey, rpcArgs, addr);
    }
    if (!picked.filter(Boolean).length) await offerFollowUp(chainKey, rpcArgs);
    return code;
  }
  if (op === "inspect") {
    const target = await askAddress("Pool contract address or token CA");
    const pos = (await askText("Position size in USD (optional, for IL scenario)", "")).trim();
    const code = await runLpInspectCli([target, "--chain", chainKey, ...rpcArgs,
      ...(pos ? ["--position-usd", pos] : [])], { wizard: true });
    // Pass the inspected address as a token CA (not as a V2 pool address) so
    // follow-up actions either inspect its pools or derive the V2 pool safely.
    await offerFollowUp(chainKey, rpcArgs, target);
    return code;
  }
  if (op === "classify") {
    const addr = await askAddress("Contract address to classify");
    // onResult receives the verdict from the SAME classification reads (using
    // the exact --rpc list), so the follow-up can never silently skip.
    return runClassifyCli([addr, "--chain", chainKey, ...rpcArgs], async (verdict, { address }) => {
      if (verdict.family !== "fungible" && verdict.family !== "both") {
        console.log(chalk.yellow(`  Classification: ${verdict.family} — no fungible-specific action, but you can still act below.`));
      }
      await offerFollowUp(chainKey, rpcArgs, address);
    });
  }
  if (op === "buy") {
    const token = await askAddress("ERC-20 contract address to buy");
    const code = await buyTokenFlow(token, chainKey, rpcArgs);
    await offerFollowUp(chainKey, rpcArgs, token);
    return code;
  }
  const { code, token } = await lpFlow(op, chainKey, rpcArgs);
  await offerFollowUp(chainKey, rpcArgs, token);
  return code;
}

export async function runTokenWizard(
  log: { field: (k: string, v: string) => void; info: (s: string) => void },
  chainProfile: ChainProfile,
  opts: { rpc?: string[] } = {}
): Promise<"done" | "nft"> {
  log.field("mode", "token");
  log.info("Wizard: fungible-token branch");
  console.log(chalk.bold.white(`\nFungible-token mode — ${chainProfile.name} (${chainProfile.key})`));
  console.log(chalk.gray("  Every operation ends with an actionable step; broadcast paths always dry-run before signing."));

  const manualRpcs = opts.rpc?.length ? opts.rpc : await promptRpc(chainProfile);
  if (!manualRpcs.length) {
    throw new Error(`No RPC endpoints for ${chainProfile.name}. Set RPC_URL_${chainProfile.key.toUpperCase()} in .env, or pass one.`);
  }
  const rpcArgs = ["--rpc", manualRpcs[0]];

  for (;;) {
    const ops = await askChoices("Token operation", OPERATIONS, { defaultIndex: 0 });
    log.field("token_operation", ops.join(","));
    let stop: "done" | "nft" | null = null;
    for (const op of ops) {
      if (op === "switch-nft" || op === "exit") { stop = op === "switch-nft" ? "nft" : "done"; break; }
      try {
        const code = await dispatchOperation(op, chainProfile, rpcArgs);
        console.log(chalk.gray(`  Operation finished (exit ${code}).`));
      } catch (e: any) {
        console.error(chalk.red(`\n❌ ${e?.message ?? e}`));
      }
    }
    if (stop) return stop;
    if (!(await askYesNo("Another token operation?", false))) return "done";
  }
}
