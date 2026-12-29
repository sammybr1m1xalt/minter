// ── Supply liquidity to an existing V2/V3 pool (`--lp-create --supply`) ─────────
//
// Reuses the same verified deployments, token safety screen, exact integer
// price math, wallet choice and receipt-gated send path as first-pool creation.
// Never guesses a pool or a price: the pool is proven via factory.getPair /
// getPool and its live reserves / slot0, and both amounts are checked against
// that ratio before anything is signed.

import chalk from "chalk";
import { AbiCoder, Interface, JsonRpcProvider, Wallet } from "ethers";
import type { ChainProfile } from "./chains";
import { promptWalletChoice } from "./wallet-pick";
import { sendLpStep } from "./lp-send";
import { simulateTx } from "./simulate";
import { clLiquidityForAmounts } from "./lp-v4";
import { ethCall, parseDecimal, readTokenMeta, type LpCreateArgs } from "./lp-create";
import { runGasFundedV2Supply } from "./lp-fund";
import { rpcCall } from "./token-hot";
import { SELECTORS, type DexDeployment } from "./lp-dexes";
import { swallow } from "./swallow";
import { walletStopCode } from "./wallet-gate";
import { rpcProvider } from "./rpc-provider";

const FACTORY = new Interface([
  "function getPair(address,address) view returns (address)",
  "function getPool(address,address,uint24) view returns (address)",
  "function feeAmountTickSpacing(uint24) view returns (int24)",
  "function factory() view returns (address)",
]);
const POOL = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112 reserve0,uint112 reserve1,uint32 blockTimestampLast)",
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)",
  "function liquidity() view returns (uint128)",
]);
const ERC20 = new Interface([
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);
const NPM = new Interface([
  "function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)",
]);
const ROUTER_V2 = new Interface([
  "function addLiquidity(address tokenA,address tokenB,uint256 amountADesired,uint256 amountBDesired,uint256 amountAMin,uint256 amountBMin,address to,uint256 deadline) returns (uint256 amountA,uint256 amountB,uint256 liquidity)",
]);
const ZERO = "0x0000000000000000000000000000000000000000";
const MIN_TICK = -887272, MAX_TICK = 887272;
const STANDARD_TIERS = [100, 500, 2500, 3000, 10000];

export interface SupplyCtx {
  opts: LpCreateArgs;
  chain: ChainProfile;
  urls: string[];
  readUrl: string;
  dex: DexDeployment;
  spender: string;
}

export async function runLpSupplyCli(ctx: SupplyCtx): Promise<number> {
  const { opts, chain, urls, readUrl, dex, spender } = ctx;
  const version = dex.version;
  console.log(chalk.bold.white(`\nLP supply to existing ${version} pool — ${chain.name} (${chain.key})`));

  const v = (label: string, ok: boolean, detail: string) => {
    if (!ok) throw new Error(`${label} verification failed: ${detail}`);
    console.log(chalk.gray(`  ✓ ${label}: ${detail}`));
  };
  try {
    const fCode = await rpcCall<string>(readUrl, "eth_getCode", [dex.factory, "latest"], 8_000).catch(() => null);
    v("factory", !!fCode && fCode.toLowerCase().includes(
      (version === "v3" ? SELECTORS.createPool : SELECTORS.createPair).slice(2)), dex.factory);
    const sCode = await rpcCall<string>(readUrl, "eth_getCode", [spender, "latest"], 8_000).catch(() => null);
    v(version === "v3" ? "position manager" : "router", !!sCode && sCode.toLowerCase().includes(
      (version === "v3" ? SELECTORS.npmMint : SELECTORS.addLiquidity).slice(2)), spender);
    const linked = await ethCall(readUrl, spender, FACTORY.encodeFunctionData("factory"));
    v("router/NPM factory()", "0x" + linked.slice(-40).toLowerCase() === dex.factory.toLowerCase(), `matches ${dex.factory}`);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.\n`));
    return 2;
  }

  let feePips = 3000, tickSpacing = 0;
  if (version === "v3") {
    if (opts.feePct == null) {
      console.error(chalk.red("\n❌ V3 supply requires --fee <pct> (identify the pool's fee tier).\n"));
      return 2;
    }
    feePips = Math.round(opts.feePct * 10_000);
    try {
      const raw = await ethCall(readUrl, dex.factory, FACTORY.encodeFunctionData("feeAmountTickSpacing", [feePips]));
      tickSpacing = Number(FACTORY.decodeFunctionResult("feeAmountTickSpacing", raw)[0]);
    } catch (e) { swallow(e, "lp-supply.ts:v");}
    if (tickSpacing <= 0) {
      console.error(chalk.red(`\n❌ Fee ${opts.feePct}% (${feePips} pips) is not enabled on ${dex.factory}.\n`));
      return 2;
    }
  }

  let poolAddr: string | null = null;
  try {
    if (opts.pool) {
      poolAddr = opts.pool;
      const f = await ethCall(readUrl, poolAddr, new Interface(["function factory() view returns (address)"]).encodeFunctionData("factory"));
      if ("0x" + f.slice(-40).toLowerCase() !== dex.factory.toLowerCase()) {
        throw new Error("explicit --pool reports a different factory");
      }
    } else {
      const data = version === "v3"
        ? FACTORY.encodeFunctionData("getPool", [
          ...[opts.token, (opts.pairToken ?? dex.wrappedNative).toLowerCase()].sort(), feePips])
        : FACTORY.encodeFunctionData("getPair", [
          ...[opts.token, (opts.pairToken ?? dex.wrappedNative).toLowerCase()].sort()]);
      const raw = await ethCall(readUrl, dex.factory, data);
      poolAddr = "0x" + raw.slice(-40).toLowerCase();
    }
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.\n`));
    return 2;
  }
  if (!poolAddr || poolAddr === ZERO) {
    console.error(chalk.yellow(
      `\n  No existing ${version} pool for this pair/fee on ${dex.dex}. ` +
      `Use --lp-create (without --supply) to seed the first pool.\n`
    ));
    return 1;
  }

  const [t0Raw, t1Raw] = await Promise.all([
    ethCall(readUrl, poolAddr, POOL.encodeFunctionData("token0")),
    ethCall(readUrl, poolAddr, POOL.encodeFunctionData("token1")),
  ]);
  const token0 = "0x" + t0Raw.slice(-40).toLowerCase();
  const token1 = "0x" + t1Raw.slice(-40).toLowerCase();
  if (token0 >= token1) {
    console.error(chalk.red("\n❌ Pool token0/token1 ordering is invalid.\n"));
    return 2;
  }
  let m0, m1;
  try {
    [m0, m1] = await Promise.all([readTokenMeta(readUrl, token0), readTokenMeta(readUrl, token1)]);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.\n`));
    return 2;
  }
  const dangerous = [...new Set([...m0.flags, ...m1.flags].filter((f) => f.startsWith("warn:")))];
  if (dangerous.length) {
    console.error(chalk.red(`\n❌ REFUSED — dangerous capability selectors on pool tokens: ${dangerous.join(", ")}\n`));
    return 2;
  }
  console.log(chalk.gray(`  ✓ pool ${poolAddr} · ${m0.symbol ?? "token0"} / ${m1.symbol ?? "token1"}`));

  if (opts.fundFromGas) {
    if (version !== "v2") {
      console.error(chalk.red("\n❌ --fund-from-gas currently supports V2 pools only (two-sided constant-product ratio).\n"));
      return 2;
    }
    const resRaw = await ethCall(readUrl, poolAddr, POOL.encodeFunctionData("getReserves"));
    const [r0, r1] = AbiCoder.defaultAbiCoder().decode(["uint112", "uint112", "uint32"], resRaw).map(BigInt);
    return runGasFundedV2Supply({
      opts, chain, urls, readUrl,
      pool: {
        pool: poolAddr, router: spender, factory: dex.factory, wrapped: dex.wrappedNative,
        token0, token1, reserve0: r0, reserve1: r1,
        meta0: { decimals: m0.decimals, symbol: m0.symbol },
        meta1: { decimals: m1.decimals, symbol: m1.symbol },
      },
    });
  }

  // Live ratio / price from the pool itself.
  let amount0: bigint, amount1: bigint;
  let tickLower = MIN_TICK, tickUpper = MAX_TICK, sqrtPriceX96 = 0n;
  const raw0 = opts.amount0 ? parseDecimal(opts.amount0, m0.decimals) : null;
  const raw1 = opts.amount1 ? parseDecimal(opts.amount1, m1.decimals) : null;
  if (version === "v2") {
    const resRaw = await ethCall(readUrl, poolAddr, POOL.encodeFunctionData("getReserves"));
    const [r0, r1] = AbiCoder.defaultAbiCoder().decode(["uint112", "uint112", "uint32"], resRaw).map(BigInt);
    if (r0 <= 0n || r1 <= 0n) {
      console.error(chalk.red("\n❌ Pool has zero reserves — refusing to supply.\n"));
      return 2;
    }
    if (raw0 != null && raw1 == null) amount0 = raw0, amount1 = raw0 * r1 / r0;
    else if (raw1 != null && raw0 == null) amount1 = raw1, amount0 = raw1 * r0 / r1;
    else if (raw0 != null && raw1 != null) {
      const expect = raw0 * r1 / r0;
      const diff = Number(expect > raw1 ? expect - raw1 : raw1 - expect) / Number(expect);
      if (diff > 0.01) {
        console.error(chalk.red(`\n❌ --amount0/--amount1 disagree with pool reserves by ${(diff * 100).toFixed(2)}%.\n`));
        return 2;
      }
      amount0 = raw0; amount1 = raw1;
    } else throw new Error("supply --amount0 or --amount1");
  } else {
    const [slotRaw, liqRaw] = await Promise.all([
      ethCall(readUrl, poolAddr, POOL.encodeFunctionData("slot0")),
      ethCall(readUrl, poolAddr, POOL.encodeFunctionData("liquidity")),
    ]);
    const slot = POOL.decodeFunctionResult("slot0", slotRaw);
    sqrtPriceX96 = BigInt(slot[0]);
    if (sqrtPriceX96 <= 0n || BigInt(liqRaw) <= 0n) {
      console.error(chalk.red("\n❌ Pool is not initialized or has no active liquidity.\n"));
      return 2;
    }
    const s = tickSpacing;
    tickLower = Math.ceil(MIN_TICK / s) * s;
    tickUpper = Math.floor(MAX_TICK / s) * s;
    if (opts.tickLower != null) {
      if (opts.tickLower % s !== 0 || opts.tickLower < tickLower) {
        console.error(chalk.red(`\n❌ --tick-lower must be a multiple of ${s} and >= ${tickLower}.\n`));
        return 2;
      }
      tickLower = opts.tickLower;
    }
    if (opts.tickUpper != null) {
      if (opts.tickUpper % s !== 0 || opts.tickUpper > tickUpper || opts.tickUpper <= tickLower) {
        console.error(chalk.red(`\n❌ --tick-upper must be a multiple of ${s}, <= ${tickUpper}, and > tickLower.\n`));
        return 2;
      }
      tickUpper = opts.tickUpper;
    }
    if (raw0 != null && raw1 == null) {
      const calc = clLiquidityForAmounts({
        sqrtPriceX96, tickLower, tickUpper,
        amount0Desired: raw0, amount1Desired: 10n ** BigInt(m1.decimals + 30),
      });
      amount0 = calc.amount0; amount1 = calc.amount1;
    } else if (raw1 != null && raw0 == null) {
      const calc = clLiquidityForAmounts({
        sqrtPriceX96, tickLower, tickUpper,
        amount0Desired: 10n ** BigInt(m0.decimals + 30), amount1Desired: raw1,
      });
      amount0 = calc.amount0; amount1 = calc.amount1;
    } else if (raw0 != null && raw1 != null) {
      const calc = clLiquidityForAmounts({
        sqrtPriceX96, tickLower, tickUpper, amount0Desired: raw0, amount1Desired: raw1,
      });
      const diff0 = Number(raw0 > calc.amount0 ? raw0 - calc.amount0 : calc.amount0 - raw0) / Number(raw0);
      const diff1 = Number(raw1 > calc.amount1 ? raw1 - calc.amount1 : calc.amount1 - raw1) / Number(raw1);
      if (diff0 > 0.01 || diff1 > 0.01) {
        console.error(chalk.red(
          `\n❌ --amount0/--amount1 disagree with the pool price/range by >1% ` +
          `(needed ≈ ${calc.amount0} / ${calc.amount1} raw). Refusing an unintended position.\n`
        ));
        return 2;
      }
      amount0 = calc.amount0; amount1 = calc.amount1;
    } else throw new Error("supply --amount0 or --amount1");
  }
  if (amount0 <= 0n || amount1 <= 0n) {
    console.error(chalk.red("\n❌ Derived amount rounds to zero — raise --amount0/--amount1.\n"));
    return 2;
  }
  const amount0Min = amount0 * BigInt(10_000 - opts.slippageBps) / 10_000n;
  const amount1Min = amount1 * BigInt(10_000 - opts.slippageBps) / 10_000n;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + opts.deadlineSec);
  const finalData = version === "v3"
    ? NPM.encodeFunctionData("mint", [{
      token0, token1, fee: feePips, tickLower, tickUpper,
      amount0Desired: amount0, amount1Desired: amount1,
      amount0Min, amount1Min, recipient: "0x0000000000000000000000000000000000000001", deadline,
    }])
    : ROUTER_V2.encodeFunctionData("addLiquidity", [
      token0, token1, amount0, amount1, amount0Min, amount1Min,
      "0x0000000000000000000000000000000000000001", deadline,
    ]);

  console.log(chalk.bold.white("\nPlan"));
  console.log(`  Pool:         ${poolAddr} (${dex.dex} ${version}) · fee ${feePips / 10_000}%`);
  console.log(`  Seed:         ${amount0.toString()} raw token0 / ${amount1.toString()} raw token1`);
  console.log(`  Min:          ${amount0Min} / ${amount1Min} · slippage ${opts.slippageBps} bps`);
  if (version === "v3") console.log(`  Range:        tick [${tickLower}, ${tickUpper}]`);

  if (opts.dryRun) {
    const sim = await simulateTx(
      rpcProvider(readUrl, chain.chainId, { staticNetwork: true }),
      { to: spender, from: "0x0000000000000000000000000000000000000001", data: finalData, value: 0n }
    );
    console.log(chalk.gray(`\n  ${version === "v3" ? "NPM.mint" : "addLiquidity"} simulation: ` +
      `${sim.ok ? "ok" : `${sim.indeterminate ? "indeterminate" : "reverted"}: ${sim.reason ?? "unknown"}`}`));
    console.log(chalk.gray("  Approvals are simulated only at execution time."));
    console.log(chalk.green("\n  ✓ Dry run — nothing was signed or sent.\n"));
    return sim.ok ? 0 : 1;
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
    for (const [label, tokenAddr, amount] of [["token0", token0, amount0], ["token1", token1, amount1]] as const) {
      let allowance = 0n;
      try {
        const raw = await ethCall(readUrl, tokenAddr, ERC20.encodeFunctionData("allowance", [signer.address, spender]));
        allowance = BigInt(ERC20.decodeFunctionResult("allowance", raw)[0]);
      } catch (e) { swallow(e, "lp-supply.ts:factory");}
      if (allowance >= amount) continue;
      const step = await sendLpStep(sendCtx, `approve ${label}`, tokenAddr,
        ERC20.encodeFunctionData("approve", [spender, amount]));
      console.log(chalk.gray(`  ✓ approve ${label}: ${step.status} ${step.hash}`));
      if (step.status !== "SUCCESS") throw new Error(`approval ${step.status} (${step.hash}) — stopped.`);
    }
    const realData = version === "v3"
      ? NPM.encodeFunctionData("mint", [{
        token0, token1, fee: feePips, tickLower, tickUpper,
        amount0Desired: amount0, amount1Desired: amount1,
        amount0Min, amount1Min, recipient: signer.address, deadline,
      }])
      : ROUTER_V2.encodeFunctionData("addLiquidity", [
        token0, token1, amount0, amount1, amount0Min, amount1Min, signer.address, deadline,
      ]);
    const final = await sendLpStep(sendCtx, version === "v3" ? "NPM.mint" : "addLiquidity", spender, realData);
    if (final.status === "SUCCESS") {
      console.log(chalk.green(`\n  ✓ ${version === "v3" ? "Position minted" : "Liquidity added"}: ${final.hash}`));
    } else {
      console.log(chalk.yellow(`\n  ⚠ ${final.status}: ${final.hash} — do not re-send blindly.`));
    }
    provider.destroy();
    return final.status === "SUCCESS" ? 0 : 1;
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing further was sent.\n`));
    provider.destroy();
    return 1;
  }
}
