// ── CLI handler for V4 / PancakeSwap Infinity CL pool create & supply ──────────
//
// Shared --version v4 / --pool-type v4-cl tag for both first-pool creation and
// supplying to an existing singleton CL pool. Every PoolKey is either built
// from explicit operator parameters (create) or proven on-chain via
// CLPoolManager.poolIdToPoolKey + keccak256 check (supply).

import chalk from "chalk";
import { JsonRpcProvider, Wallet, ZeroAddress } from "ethers";
import type { ChainProfile } from "./chains";
import { promptWalletChoice } from "./wallet-pick";
import { sendLpStep } from "./lp-send";
import { simulateTx } from "./simulate";
import {
  CL_ABIS, buildClInitializeCalldata, buildClMintCalldata, buildClMulticall,
  buildClPoolKey, clLiquidityForAmounts, clPoolId, clTickBounds, discoverClPools,
  readClPool, sqrtRatioAtTick, verifyInfinityDeployment,
  type ClMintPlan, type ClPoolInfo,
} from "./lp-v4";
import { askChoice } from "./prompt";
import {
  ethCall, lpPriceMath, parseDecimal, readTokenMeta,
  type LpCreateArgs,
} from "./lp-create";
import type { DexDeployment } from "./lp-dexes";
import { swallow } from "./swallow";
import { walletStopCode } from "./wallet-gate";
import { rpcProvider } from "./rpc-provider";

const ZERO = ZeroAddress;

export interface V4CliCtx {
  opts: LpCreateArgs;
  chain: ChainProfile;
  urls: string[];
  readUrl: string;
  dex: DexDeployment;
}

async function tokenDecimals(url: string, addr: string): Promise<number> {
  if (addr === ZERO) return 18;
  const raw = await ethCall(url, addr, CL_ABIS.ERC20.encodeFunctionData("decimals"));
  return Number(CL_ABIS.ERC20.decodeFunctionResult("decimals", raw)[0]);
}

async function safetyScreen(url: string, token: string): Promise<{ decimals: number; symbol: string | null }> {
  const meta = await readTokenMeta(url, token);
  const dangerous = meta.flags.filter((f) => f.startsWith("warn:"));
  if (dangerous.length) {
    throw new Error(`REFUSED — dangerous capability selectors on ${token}: ${dangerous.join(", ")}`);
  }
  if (meta.flags.length) console.log(chalk.gray(`  Notices: ${meta.flags.join(", ")}`));
  return { decimals: meta.decimals, symbol: meta.symbol };
}

/** ERC20 -> Permit2 -> CLPositionManager approvals (the SDK's Permit2 path). */
async function ensureClApprovals(ctx: V4CliCtx, signer: Wallet, permit2: string, plan: ClMintPlan) {
  const provider = signer.provider as JsonRpcProvider;
  const send = async (label: string, to: string, data: string) => {
    const step = await sendLpStep(
      { chain: ctx.chain, urls: ctx.urls, provider, signer, rbf: ctx.opts.rbf },
      label, to, data
    );
    console.log(chalk.gray(`  ✓ ${label}: ${step.status} ${step.hash}`));
    if (step.status !== "SUCCESS") throw new Error(`${label} ${step.status} (${step.hash}) — stopped.`);
  };
  for (const a of plan.approvals) {
    let erc20Allowance = 0n;
    try {
      const raw = await ethCall(ctx.readUrl, a.token,
        CL_ABIS.ERC20.encodeFunctionData("allowance", [signer.address, a.permit2]));
      erc20Allowance = BigInt(CL_ABIS.ERC20.decodeFunctionResult("allowance", raw)[0]);
    } catch (e) { swallow(e, "lp-v4-cli.ts:send");}
    if (erc20Allowance < a.amount) {
      await send(`approve Permit2 for ${a.token}`, a.token,
        CL_ABIS.ERC20.encodeFunctionData("approve", [a.permit2, a.amount]));
    }
    let p2: any;
    try {
      const raw = await ethCall(ctx.readUrl, a.permit2,
        CL_ABIS.PERMIT2.encodeFunctionData("allowance", [signer.address, a.spender, a.token]));
      p2 = CL_ABIS.PERMIT2.decodeFunctionResult("allowance", raw);
    } catch (e) { swallow(e, "lp-v4-cli.ts:send");}
    if (!p2 || BigInt(p2[0]) < a.amount || Number(p2[1]) < Math.floor(Date.now() / 1000) + 60) {
      const expiration = Math.min(4_294_967_295, Math.floor(Date.now() / 1000) + 3600);
      await send(`Permit2 approve ${a.token}`, a.permit2,
        CL_ABIS.PERMIT2.encodeFunctionData("approve", [a.token, a.spender, a.amount, expiration]));
    }
  }
}

function printPlan(ctx: V4CliCtx, pool: ClPoolInfo | null, plan: ClMintPlan, mode: "create" | "supply") {
  const key = plan.key;
  console.log(chalk.bold.white("\nPlan"));
  console.log(`  Mode:         ${mode === "create" ? "create first CL pool + seed position" : "supply to existing CL pool"}`);
  console.log(`  Dex:          ${ctx.dex.dex} (v4 / Infinity CL)`);
  console.log(`  PoolManager:  ${ctx.dex.factory}`);
  console.log(`  PositionMgr:  ${ctx.dex.spender}`);
  if (pool) console.log(`  PoolId:       ${pool.poolId} (${pool.source})`);
  console.log(`  PoolKey:      c0 ${key.currency0} · c1 ${key.currency1}`);
  console.log(`                fee ${key.fee} pips (${key.fee / 10_000}%) · tickSpacing ${key.tickSpacing} · hooks ${key.hooks}`);
  if (mode === "create") console.log(`  Initial price: 1 token0 = ${ctx.opts.initialPrice} token1 [YOU set this price]`);
  if (pool) console.log(`  Current price: sqrtPriceX96 ${pool.sqrtPriceX96.toString()} (lpFee ${pool.lpFee})`);
  console.log(`  Range:        tick [${plan.tickLower}, ${plan.tickUpper}]`);
  console.log(`  Liquidity:    ${plan.liquidity.toString()}`);
  console.log(`  Seed:         ${plan.amount0.toString()} raw token0 / ${plan.amount1.toString()} raw token1`);
  if (plan.value > 0n) console.log(`  Native value: ${plan.value.toString()} wei attached to modifyLiquidities (surplus swept back)`);
  console.log(chalk.yellow("  ⚠ CL LP is concentrated range risk: out-of-range stops earning fees,"));
  console.log(chalk.yellow("    and a first pool has no market price reference — you set it."));
}

async function pickClPool(ctx: V4CliCtx, token: string): Promise<ClPoolInfo | null> {
  if (ctx.opts.poolId) {
    const explicit = await readClPool(ctx.readUrl, ctx.dex, ctx.opts.poolId, "--pool-id");
    if (!explicit) throw new Error(`--pool-id ${ctx.opts.poolId} is not an initialized, proven CL pool on this PoolManager.`);
    if (explicit.key.currency0 !== token && explicit.key.currency1 !== token) {
      throw new Error("--pool-id does not contain the requested token.");
    }
    if (explicit.key.hooks !== ZERO && !ctx.opts.allowHooks) {
      throw new Error("pool has non-zero hooks — refuse unless --allow-hooks (hooks execute arbitrary code).");
    }
    return explicit;
  }
  const discovered = await discoverClPools(ctx.chain.key, ctx.urls, token, ctx.dex, ctx.opts.scanBlocks);
  for (const n of discovered.notes) console.log(chalk.gray(`  ${n}`));
  if (discovered.partial) console.log(chalk.yellow("  ⚠ CL log coverage partial — only pools seen in readable blocks are listed."));
  const eligible = discovered.pools.filter((p) =>
    p.key.hooks === ZERO || ctx.opts.allowHooks);

  if (!eligible.length) {
    if (discovered.pools.length) throw new Error("CL pools found only with non-zero hooks — refusing unless --allow-hooks.");
    return null;
  }
  if (process.stdin.isTTY && eligible.length > 1) {
    const choice = await askChoice("Choose a CL pool to supply", eligible.slice(0, 8).map((p) => ({
      label: `fee ${p.key.fee / 10_000}% · spacing ${p.key.tickSpacing} · liq ${p.liquidity.toString()} · ${p.source}`,
      value: p,
      hint: p.poolId,
    })));
    return choice;
  }
  if (eligible.length > 1) {
    throw new Error(`found ${eligible.length} CL pools — pass --pool-id <bytes32> (or run interactively to choose).`);
  }
  return eligible[0];
}

function deriveAmounts(
  mode: "create" | "supply", sqrtPriceX96: bigint, tickLower: number, tickUpper: number,
  decimals0: number, decimals1: number, a0: string | null, a1: string | null,
  initialPrice?: string | null
): { amount0: bigint; amount1: bigint; liquidity: bigint } {
  const raw0 = a0 ? parseDecimal(a0, decimals0) : null;
  const raw1 = a1 ? parseDecimal(a1, decimals1) : null;
  let amount0 = raw0 ?? 0n, amount1 = raw1 ?? 0n;
  if (amount0 === 0n && amount1 === 0n) throw new Error("supply positive --amount0 or --amount1.");
  if (amount0 === 0n || amount1 === 0n) {
    if (mode === "create") {
      const math = lpPriceMath(parseDecimal(initialPrice!, 18)!, decimals0, decimals1);
      if (amount0 > 0n) amount1 = math.amount1From0(amount0);
      else amount0 = math.amount0From1(amount1);
    } else if (amount0 === 0n) {
      // Placeholder on the known-absent side: L is limited by `amount1`, so
      // calc.amount0 is the exact counterpart for this range and live price.
      const calc = clLiquidityForAmounts({
        sqrtPriceX96, tickLower, tickUpper,
        amount0Desired: 10n ** BigInt(decimals0 + 30), amount1Desired: amount1,
      });
      amount0 = calc.amount0;
    } else {
      const calc = clLiquidityForAmounts({
        sqrtPriceX96, tickLower, tickUpper,
        amount0Desired: amount0, amount1Desired: 10n ** BigInt(decimals1 + 30),
      });
      amount1 = calc.amount1;
    }
  }
  const res = clLiquidityForAmounts({ sqrtPriceX96, tickLower, tickUpper, amount0Desired: amount0, amount1Desired: amount1 });
  if (res.liquidity <= 0n || res.amount0 <= 0n || res.amount1 <= 0n) {
    throw new Error("derived CL liquidity or amount rounds to zero — raise the seed amounts.");
  }
  const diff = (want: bigint, got: bigint) => Number(want > got ? want - got : got - want) / Number(want);
  if (raw0 != null && diff(raw0, res.amount0) > 0.01 || raw1 != null && diff(raw1, res.amount1) > 0.01) {
    throw new Error(
      `--amount0/--amount1 disagree with the CL range/price by >1% (needed ≈ ${res.amount0} / ${res.amount1} raw). ` +
      "Refusing to set an unintended position."
    );
  }
  return { amount0: res.amount0, amount1: res.amount1, liquidity: res.liquidity };
}

export async function runLpV4Cli(ctx: V4CliCtx): Promise<number> {
  const { opts, chain, urls, readUrl, dex } = ctx;
  const mode: "create" | "supply" = opts.supply ? "supply" : "create";
  console.log(chalk.gray(`  Pool-type tag: ${mode === "create" ? "create" : "supply"} · v4 (Infinity CL)`));

  let ver;
  try { ver = await verifyInfinityDeployment(readUrl, dex); }
  catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.\n`));
    return 2;
  }
  console.log(chalk.gray(`  ✓ Infinity CL verified: permit2 ${ver.permit2}, vault ${ver.vault}`));

  if (opts.hooks && opts.hooks !== ZERO) {
    console.error(chalk.red("\n❌ --hooks on a new CL pool is refused: hook registration flags cannot be safely inferred, " +
      "and hooks execute arbitrary code during swaps/liquidity changes.\n"));
    return 2;
  }
  const token = opts.token;
  let decimalsToken: number, symbolToken: string | null;
  try { ({ decimals: decimalsToken, symbol: symbolToken } = await safetyScreen(readUrl, token)); }
  catch (e: any) { console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`)); return 2; }

  let pool: ClPoolInfo | null = null;
  let key;
  let tickLower: number, tickUpper: number;
  let sqrtPriceX96: bigint;

  try {
    if (mode === "supply") {
      pool = await pickClPool(ctx, token);
      if (!pool) {
        console.error(chalk.red("\n❌ No verified CL pool found for this token — use --lp-create --version v4 first.\n"));
        return 2;
      }
      key = pool.key;
      sqrtPriceX96 = pool.sqrtPriceX96;
      // Read fresh slot0 right before building the position.
      const slotRaw = await ethCall(readUrl, dex.factory,
        CL_ABIS.PM.encodeFunctionData("getSlot0", [pool.poolId]));
      if (slotRaw) sqrtPriceX96 = BigInt(CL_ABIS.PM.decodeFunctionResult("getSlot0", slotRaw)[0]);
      ({ tickLower, tickUpper } = clTickBounds(key.tickSpacing, opts.tickLower, opts.tickUpper));
    } else {
      if (opts.tickSpacing == null) {
        console.error(chalk.red("\n❌ V4 CL creation requires an explicit --tick-spacing (1..32767) — never guessed.\n"));
        return 2;
      }
      if (opts.feePct == null) {
        console.error(chalk.red("\n❌ V4 CL creation requires an explicit --fee <pct> (0.0001..100).\n"));
        return 2;
      }
      const feePips = Math.round(opts.feePct * 10_000);
      if (feePips <= 0 || feePips > 1_000_000) {
        console.error(chalk.red("\n❌ V4 CL --fee must be in (0, 100]%.\n"));
        return 2;
      }
      const pairToken = (opts.pairToken ?? ZERO).toLowerCase();
      if (pairToken !== ZERO && !/^0x[0-9a-fA-F]{40}$/.test(pairToken)) {
        console.error(chalk.red("\n❌ Invalid --pair-token.\n"));
        return 2;
      }
      if (pairToken === token) {
        console.error(chalk.red("\n❌ --pair-token must differ from the token.\n"));
        return 2;
      }
      const [c0, c1] = [pairToken, token].sort();
      key = buildClPoolKey({
        currency0: c0, currency1: c1, hooks: ZERO,
        poolManager: dex.factory, fee: feePips, tickSpacing: opts.tickSpacing,
      });
      const poolId = clPoolId(key);
      const existing = await ethCall(readUrl, dex.factory, CL_ABIS.PM.encodeFunctionData("getSlot0", [poolId]));
      let initialized = false;
      try { initialized = BigInt(CL_ABIS.PM.decodeFunctionResult("getSlot0", existing!)[0]) > 0n; } catch (e) { swallow(e, "lp-v4-cli.ts:pairToken");}
      if (initialized) {
        console.error(chalk.yellow(`\n  CL pool ${poolId} already exists — use --supply --pool-id ${poolId} instead.\n`));
        return 1;
      }
      sqrtPriceX96 = lpPriceMath(
        parseDecimal(opts.initialPrice!, 18)!,
        await tokenDecimals(readUrl, c0), await tokenDecimals(readUrl, c1)
      ).sqrtPriceX96;
      ({ tickLower, tickUpper } = clTickBounds(key.tickSpacing, opts.tickLower, opts.tickUpper));
    }
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.\n`));
    return 2;
  }

  const d0 = await tokenDecimals(readUrl, key.currency0);
  const d1 = await tokenDecimals(readUrl, key.currency1);
  let amounts;
  try {
    amounts = deriveAmounts(mode, sqrtPriceX96, tickLower, tickUpper, d0, d1,
      opts.amount0, opts.amount1, opts.initialPrice);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.\n`));
    return 2;
  }
  const native0 = key.currency0 === ZERO;
  const value = native0 ? (amounts.amount0 * 10_001n) / 10_000n : 0n; // 1 bp surplus swept back
  const approvals: ClMintPlan["approvals"] = [];
  if (!native0) approvals.push({ token: key.currency0, spender: dex.spender!, permit2: ver.permit2, amount: amounts.amount0 });
  if (key.currency1 !== ZERO) approvals.push({ token: key.currency1, spender: dex.spender!, permit2: ver.permit2, amount: amounts.amount1 });
  const plan: ClMintPlan = {
    key, tickLower, tickUpper, sqrtPriceX96,
    amount0: amounts.amount0, amount1: amounts.amount1,
    liquidity: amounts.liquidity, approvals, value,
  };
  console.log(chalk.gray(`  ✓ token ${token}${symbolToken ? ` (${symbolToken})` : ""}, ${decimalsToken} decimals`));
  printPlan(ctx, pool, plan, mode);

  const mintData = buildClMintCalldata(plan, "0x0000000000000000000000000000000000000001",
    BigInt(Math.floor(Date.now() / 1000) + opts.deadlineSec));
  const initData = mode === "create" ? buildClInitializeCalldata(key, sqrtPriceX96) : null;

  if (opts.dryRun) {
    let simOk = true, simDetail = "skipped";
    if (mode === "supply" || !native0) {
      const sim = await simulateTx(
        rpcProvider(readUrl, chain.chainId, { staticNetwork: true }),
        { to: dex.spender!, from: "0x0000000000000000000000000000000000000001",
          data: mode === "create" ? buildClMulticall([initData!, mintData]) : mintData,
          value: 0n }
      );
      simOk = sim.ok;
      simDetail = sim.ok ? "ok" : `${sim.indeterminate ? "indeterminate" : "reverted"}: ${sim.reason ?? "unknown"}`;
    } else {
      simDetail = "native-value mint will be simulated with the funded signer at broadcast";
    }
    console.log(chalk.gray(`\n  CL ${mode} simulation: ${simDetail}`));
    if (!simOk) {
      console.log(chalk.yellow("  Note: a dummy sender has no ERC-20 / Permit2 allowance, so modifyLiquidities"));
      console.log(chalk.yellow("  can revert with AllowanceExpired here; each step is re-simulated with the"));
      console.log(chalk.yellow("  chosen funded signer only after its preceding approval receipts."));
    }
    console.log(chalk.gray("  Approvals and later steps are simulated only after their preceding receipts."));
    console.log(chalk.green("\n  ✓ Dry run — nothing was signed or sent.\n"));
    return simOk ? 0 : 1;
  }
  if (!opts.yes) {
    console.error(chalk.red("\n❌ Broadcast requires --yes (and --dry-run first).\n"));
    return 2;
  }
  const choice = await promptWalletChoice(opts.wallets);
  if (!choice) return walletStopCode();
  const signer = new Wallet(choice.wallets[0].privateKey,
    rpcProvider(readUrl, chain.chainId, { staticNetwork: true }));
  const provider = signer.provider as JsonRpcProvider;
  const sendCtx = { chain, urls, provider, signer, rbf: opts.rbf };

  try {
    if (initData) {
      const init = await sendLpStep(sendCtx, "initializePool", dex.spender!, initData);
      console.log(chalk.gray(`  ✓ initializePool: ${init.status} ${init.hash}`));
      if (init.status !== "SUCCESS") throw new Error(`initializePool ${init.status} (${init.hash}) — stopped.`);
      const tickRaw = await ethCall(readUrl, dex.factory,
        CL_ABIS.PM.encodeFunctionData("getSlot0", [clPoolId(key)]));
      const sqrt = tickRaw ? BigInt(CL_ABIS.PM.decodeFunctionResult("getSlot0", tickRaw)[0]) : 0n;
      if (sqrt === 0n) throw new Error("initializePool succeeded but getSlot0 reports an uninitialized pool — stopped.");
    }
    await ensureClApprovals(ctx, signer, ver.permit2, plan);
    const recipient = signer.address;
    const finalData = buildClMintCalldata(
      { ...plan, amount0: plan.amount0, amount1: plan.amount1 }, recipient,
      BigInt(Math.floor(Date.now() / 1000) + opts.deadlineSec)
    );
    const final = await sendLpStep(sendCtx, "modifyLiquidities (CL mint)", dex.spender!, finalData, value);
    if (final.status === "SUCCESS") {
      console.log(chalk.green(`\n  ✓ CL position minted: ${final.hash} (poolId ${pool?.poolId ?? clPoolId(key)})`));
    } else {
      console.log(chalk.yellow(`\n  ⚠ modifyLiquidities ${final.status}: ${final.hash} — do not re-send blindly.`));
    }
    provider.destroy();
    return final.status === "SUCCESS" ? 0 : 1;
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing further was sent.\n`));
    provider.destroy();
    return 1;
  }
}
