// ── Strict gas-funded two-sided V2 supply (`--lp-supply --fund-from-gas`) ───────
//
// When the loaded wallet holds only the chain's native gas token, this module
// plans and executes acquiring BOTH sides of an existing V2 pool before calling
// addLiquidity. It refuses honestly if either side has no verified quote route:
//   - wrapped-native side: verified WETH9.deposit() (payable, exact 1:1)
//   - stable / other side: OpenSea swap (supports_swaps) OR a verified on-chain
//     native -> token pool (V2/V3 via src/pool-discover.ts + src/dex-quote.ts)
//   - target token side: OpenSea swap OR a verified on-chain route; a quote that
//     can only come from the target pool itself is refused unless explicitly
//     opted in (--allow-target-pool-buy), because buying there self-front-runs
//     the very position you are about to supply.
//
// Sizes both legs from REAL quotes at the intended size so the resulting token
// amounts match the pool's getReserves() ratio within 1%, without fabricating a
// USD price for the target token. Every transaction is simulated, receipt-gated
// and blasted with opt-in RBF; PENDING/TIMEOUT stops the sequence.

import chalk from "chalk";
import { AbiCoder, Interface, JsonRpcProvider, Wallet } from "ethers";
import type { ChainProfile } from "./chains";
import { dexesForChain } from "./lp-dexes";
import { discoverPools } from "./pool-discover";
import { fetchDexBuyQuote } from "./dex-quote";
import { assertQuoteSafety, fetchSwapQuote, swapSupported, type SwapQuote } from "./token-buy";
import { getValidApiKey } from "./opensea-key";
import { sendLpStep } from "./lp-send";
import { simulateTx } from "./simulate";
import { promptWalletChoice } from "./wallet-pick";
import { askYesNo } from "./prompt";
import { rpcCall } from "./token-hot";
import { ethCall, parseDecimal, type LpCreateArgs } from "./lp-create";
import { swallow } from "./swallow";
import { walletStopCode } from "./wallet-gate";
import { rpcProvider } from "./rpc-provider";

const WETH9 = new Interface(["function deposit() payable"]);
const ERC20 = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);
const V2_PAIR = new Interface([
  "function getReserves() view returns (uint112 reserve0,uint112 reserve1,uint32 blockTimestampLast)",
]);
const ROUTER_V2 = new Interface([
  "function addLiquidity(address tokenA,address tokenB,uint256 amountADesired,uint256 amountBDesired,uint256 amountAMin,uint256 amountBMin,address to,uint256 deadline) returns (uint256 amountA,uint256 amountB,uint256 liquidity)",
]);
const ZERO = "0x0000000000000000000000000000000000000000";
const CALL_TIMEOUT_MS = Math.min(10_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));

export interface FundLeg {
  token: string;
  source: "wrap" | "opensea" | "verified-onchain" | "target-pool";
  detail: string;
  spendWei: bigint;
  expectedOut: bigint;
  /** null for the WETH wrap leg. */
  quote: SwapQuote | null;
  priceImpact: string | null;
}

export interface FundPlan {
  pool: string;
  router: string;
  token0: string;
  token1: string;
  reserve0: bigint;
  reserve1: bigint;
  targetIs0: boolean;
  legOther: FundLeg;
  legTarget: FundLeg;
  splitOther: bigint;
  splitTarget: bigint;
  amountOther: bigint;
  amountTarget: bigint;
  warnings: string[];
}

export interface V2VerifiedPool {
  pool: string;
  router: string;
  factory: string;
  wrapped: string;
  token0: string;
  token1: string;
  reserve0: bigint;
  reserve1: bigint;
  meta0: { decimals: number; symbol: string | null };
  meta1: { decimals: number; symbol: string | null };
}

interface QuoteContext {
  chain: ChainProfile;
  urls: string[];
  readUrl: string;
  wallet: string;
  slippageBps: number;
  apiKey: string;
  osSupported: boolean;
  targetPool: string;
  opts: LpCreateArgs;
  wrapped: string;
  otherToken: string;
  targetToken: string;
}

async function quoteRoute(ctx: QuoteContext, token: string, spendWei: bigint, label: string): Promise<FundLeg> {
  const errors: string[] = [];
  let osQuote: SwapQuote | null = null;
  let chainQuote: SwapQuote | null = null;
  let chainDetail = "";
  let targetPoolOnly = false;

  if (ctx.osSupported && ctx.apiKey) {
    try {
      const q = await fetchSwapQuote(ctx.chain, token, spendWei, ctx.wallet, ctx.slippageBps, ctx.apiKey, "buy");
      assertQuoteSafety(q, ctx.slippageBps, null, null);
      if (q.value !== spendWei) throw new Error(`OpenSea quote native value ${q.value} != requested ${spendWei}`);
      osQuote = q;
    } catch (e: any) { errors.push(`OpenSea: ${e?.message ?? e}`); }
  }

  try {
    const wrapped = dexesForChain(ctx.chain.key).find((d) => d.version === "v2" || d.version === "v3")?.wrappedNative?.toLowerCase() ?? "";
    if (!wrapped) throw new Error("no verified wrapped-native address");
    const discovery = await discoverPools(token, ctx.chain.key, wrapped, ctx.urls);
    const known = new Set(dexesForChain(ctx.chain.key).map((d) => d.factory.toLowerCase()));
    const candidates = discovery.pools.filter((p) => known.has(p.factory.toLowerCase()));
    for (const p of candidates) {
      try {
        const q = await fetchDexBuyQuote(ctx.chain, token, spendWei, ctx.wallet, ctx.slippageBps, ctx.urls, p);
        assertQuoteSafety(q, ctx.slippageBps, null, null);
        if (q.value !== spendWei) throw new Error(`quote value ${q.value} != requested ${spendWei}`);
        chainQuote = q;
        chainDetail = `${p.version.toUpperCase()} ${p.address} (${p.source})`;
        targetPoolOnly = p.address.toLowerCase() === ctx.targetPool.toLowerCase();
        break;
      } catch (e: any) { errors.push(`${p.version} ${p.address}: ${e?.message ?? e}`); }
    }
    if (!chainQuote) errors.push("no verified on-chain pool produced a safe quote");
  } catch (e: any) { errors.push(`on-chain: ${e?.message ?? e}`); }

  if (osQuote && chainQuote && osQuote.expectedOut > 0n && chainQuote.expectedOut > 0n) {
    const diff = Number(osQuote.expectedOut > chainQuote.expectedOut
      ? osQuote.expectedOut - chainQuote.expectedOut : chainQuote.expectedOut - osQuote.expectedOut
    ) / Number(osQuote.expectedOut);
    if (diff > 0.10 && !ctx.opts.allowQuoteDisagreement) {
      throw new Error(
        `${label}: OpenSea and on-chain quotes disagree by ${(diff * 100).toFixed(1)}% ` +
        `(OpenSea ${osQuote.expectedOut}, chain ${chainQuote.expectedOut}) — refusing unless --allow-quote-disagreement.`
      );
    }
  }
  if (chainQuote && !osQuote && targetPoolOnly && !ctx.opts.allowTargetPoolBuy) {
    throw new Error(
      `${label}: the only verified route is the TARGET pool (${ctx.targetPool}). ` +
      "Buying there self-front-runs the position you are about to supply — refusing unless --allow-target-pool-buy."
    );
  }
  const best = osQuote ?? chainQuote;
  if (!best) {
    throw new Error(
      `${label}: no verified route to buy ${token} with native ${ctx.chain.nativeSymbol} ` +
      `(OpenSea swaps ${ctx.osSupported ? "tried" : "unsupported on this chain"}; ${errors.slice(-2).join(" | ")})`
    );
  }
  return {
    token,
    source: osQuote ? "opensea" : (targetPoolOnly ? "target-pool" : "verified-onchain"),
    detail: osQuote ? "OpenSea /api/v2/swap/quote (single tx)" : chainDetail,
    spendWei, expectedOut: best.expectedOut, quote: best,
    priceImpact: best.priceImpact,
  };
}

async function buildLeg(ctx: QuoteContext, token: string, spendWei: bigint, label: string): Promise<FundLeg> {
  if (token.toLowerCase() !== ctx.wrapped.toLowerCase()) {
    return quoteRoute(ctx, token, spendWei, label);
  }
  // Wrapped native side: exact 1:1 deposit, runtime-verified selector.
  const code = await rpcCall<string>(ctx.readUrl, "eth_getCode", [token, "latest"], CALL_TIMEOUT_MS).catch(() => "0x");
  if (!code.toLowerCase().includes(WETH9.getFunction("deposit")!.selector.slice(2))) {
    throw new Error(`wrapped native ${token} does not expose deposit() — refusing to guess a wrap`);
  }
  return {
    token, source: "wrap", detail: `wrapped ${ctx.chain.nativeSymbol}.deposit() (exact 1:1)`,
    spendWei, expectedOut: spendWei, quote: null, priceImpact: "0%",
  };
}

async function planLegs(ctx: QuoteContext, tradeBudget: bigint,
  reserveOther: bigint, reserveTarget: bigint
): Promise<{ legOther: FundLeg; legTarget: FundLeg; splitOther: bigint; splitTarget: bigint }> {
  // Cross-multiplied raw ratio avoids integer division to zero on pairs with
  // different decimals (e.g. USDC 6 vs LINK 18). SCALE=1e18 keeps precision.
  const SCALE = 10n ** 18n;
  const want = reserveOther * SCALE / reserveTarget;
  let splitOther = tradeBudget / 2n;
  let legOther: FundLeg, legTarget: FundLeg;
  for (let i = 0; i < 5; i++) {
    const splitTarget = tradeBudget - splitOther;
    legOther = await buildLeg(ctx, ctx.otherToken, splitOther, "quote side");
    legTarget = await buildLeg(ctx, ctx.targetToken, splitTarget, "target token side");
    if (legOther.expectedOut <= 0n || legTarget.expectedOut <= 0n) {
      throw new Error("a quote returned zero output — refusing.");
    }
    const got = legOther.expectedOut * SCALE / legTarget.expectedOut;
    const diff = got > want ? got - want : want - got;
    if (diff * 100n <= want) { // <= 1%
      return { legOther, legTarget, splitOther, splitTarget };
    }
    // Adjust split proportionally to the ratio error (quotes ~= linear at moderate size).
    const scale = Number(want) / Number(got);
    const next = BigInt(Math.round(Number(splitOther) * Math.min(2, Math.max(0.5, scale))));
    if (next <= 0n || next >= tradeBudget) break;
    splitOther = next;
  }
  throw new Error("could not size both legs within 1% of the pool's reserve ratio — refusing to supply at an unintended price.");
}

export async function planGasFundedSupply(
  ctx: QuoteContext & { pool: V2VerifiedPool; wrapped: string },
  budgetWei: bigint
): Promise<FundPlan> {
  const p = ctx.pool;
  // When --pool was given without a positional token, treat token0 as target.
  const targetIs0 = !ctx.opts.token || ctx.opts.token.toLowerCase() === p.token0.toLowerCase();
  const targetToken = targetIs0 ? p.token0 : p.token1;
  const otherToken = targetIs0 ? p.token1 : p.token0;
  const reserveOther = targetIs0 ? p.reserve1 : p.reserve0;
  const reserveTarget = targetIs0 ? p.reserve0 : p.reserve1;
  if (reserveOther <= 0n || reserveTarget <= 0n) throw new Error("pool has zero reserves — refusing.");
  const gasReserve = ctx.opts.gasReserve ? parseDecimal(ctx.opts.gasReserve, 18)! : 0n;
  const tradeBudget = budgetWei - gasReserve;
  if (tradeBudget <= 0n) throw new Error("--fund-native must exceed --gas-reserve.");

  const quoteCtx: QuoteContext = {
    ...ctx, targetPool: p.pool, otherToken, targetToken,
  };
  const { legOther, legTarget, splitOther, splitTarget } =
    await planLegs(quoteCtx, tradeBudget, reserveOther, reserveTarget);
  const warnings: string[] = [];
  if (legTarget.source === "target-pool") {
    warnings.push("target token can only be bought from the target pool — you are buying from your own counterparty");
  }
  if (legTarget.priceImpact && legTarget.priceImpact !== "unknown" && legTarget.priceImpact !== "0%") {
    warnings.push(`target-leg price impact ${legTarget.priceImpact}`);
  }
  if (legOther.source !== "wrap") warnings.push(`quote side acquired via ${legOther.source} (${legOther.detail})`);
  return {
    pool: p.pool, router: p.router,
    token0: p.token0, token1: p.token1,
    reserve0: p.reserve0, reserve1: p.reserve1,
    targetIs0, legOther, legTarget, splitOther, splitTarget,
    amountOther: legOther.expectedOut, amountTarget: legTarget.expectedOut,
    warnings,
  };
}

function printFundPlan(ctx: QuoteContext & { wrapped: string }, plan: FundPlan, meta0: any, meta1: any) {
  const fmt = (raw: bigint, dec: number) => (Number(raw) / 10 ** dec).toFixed(6);
  const d0 = meta0.decimals as number, d1 = meta1.decimals as number;
  const a0 = plan.targetIs0 ? plan.amountTarget : plan.amountOther;
  const a1 = plan.targetIs0 ? plan.amountOther : plan.amountTarget;
  console.log(chalk.bold.white("\nGas-funded V2 supply plan"));
  console.log(`  Pool:          ${plan.pool} (${meta0.symbol ?? "token0"} / ${meta1.symbol ?? "token1"})`);
  console.log(`  Native budget: ${fmt(plan.splitOther + plan.splitTarget, 18)} ${ctx.chain.nativeSymbol}`);
  console.log(`  Leg A (quote): ${fmt(plan.splitOther, 18)} ${ctx.chain.nativeSymbol} → ${fmt(plan.amountOther,
    plan.legOther.token === plan.token0 ? d0 : d1)} ${plan.legOther.source === "wrap" ? `W${ctx.chain.nativeSymbol}` : "quote"} · ` +
    `${plan.legOther.source} · ${plan.legOther.detail} · impact ${plan.legOther.priceImpact ?? "unknown"}`);
  console.log(`  Leg B (token): ${fmt(plan.splitTarget, 18)} ${ctx.chain.nativeSymbol} → ${fmt(plan.amountTarget,
    plan.legTarget.token === plan.token0 ? d0 : d1)} target · ${plan.legTarget.source} · ` +
    `${plan.legTarget.detail} · impact ${plan.legTarget.priceImpact ?? "unknown"}`);
  console.log(`  Supply:        ${fmt(a0, d0)} token0 / ${fmt(a1, d1)} token1 (matches pool reserves within 1%)`);
  for (const w of [...new Set(plan.warnings)]) console.log(chalk.yellow(`  ⚠ ${w}`));
  console.log(chalk.yellow("  ⚠ Buying the token side means taking 50% exposure to it and paying its price impact."));
}

export async function runGasFundedV2Supply(args: {
  opts: LpCreateArgs;
  chain: ChainProfile;
  urls: string[];
  readUrl: string;
  pool: V2VerifiedPool;
}): Promise<number> {
  const { opts, chain, urls, readUrl, pool } = args;
  if (!opts.fundNative) {
    console.error(chalk.red("\n❌ --fund-from-gas requires --fund-native <amount> in the chain's gas token.\n"));
    return 2;
  }
  const budgetWei = parseDecimal(opts.fundNative, 18)!;
  const gasReserve = opts.gasReserve ? parseDecimal(opts.gasReserve, 18)! : 0n;
  const wrapped = dexesForChain(chain.key).find((d) => d.version === "v2")?.wrappedNative?.toLowerCase() ?? "";
  if (!wrapped) { console.error(chalk.red("\n❌ No verified wrapped-native address for chain.\n")); return 2; }

  const provider = rpcProvider(readUrl, chain.chainId, { staticNetwork: true });
  let plannerAddress: string;
  let signer: Wallet | null = null;
  if (opts.dryRun && opts.quoteFrom) {
    plannerAddress = opts.quoteFrom;
    console.log(chalk.gray(`  Dry-run planning address (read-only): ${plannerAddress}`));
  } else {
    const choice = await promptWalletChoice(opts.wallets);
    if (!choice) { provider.destroy(); return walletStopCode(); }
    signer = new Wallet(choice.wallets[0].privateKey, provider);
    plannerAddress = signer.address;
  }
  const nativeBal = await provider.getBalance(plannerAddress);
  if (nativeBal < budgetWei + gasReserve) {
    console.error(chalk.red(
      `\n❌ Wallet ${plannerAddress} has ${Number(nativeBal) / 1e18} ${chain.nativeSymbol}, ` +
      `needs at least ${Number(budgetWei + gasReserve) / 1e18} (budget + gas reserve). Nothing was sent.\n`
    ));
    provider.destroy();
    return 2;
  }
  console.log(chalk.gray(`  Wallet ${plannerAddress}: ${(Number(nativeBal) / 1e18).toFixed(6)} ${chain.nativeSymbol}`));

  const keyResult = opts.allowTargetPoolBuy ? null : await getValidApiKey({ timeoutMs: 8_000, wallets: 1 }).catch(() => null);
  const apiKey = keyResult?.api_key ?? process.env.OPENSEA_API_KEY?.trim() ?? "";
  let osSupported = false;
  if (apiKey) {
    try { osSupported = await swapSupported(chain.key, apiKey); }
    catch (e: any) { console.log(chalk.yellow(`  OpenSea swap support unknown (${e?.message ?? e}) — on-chain routes only.`)); }
  }
  const ctx: QuoteContext = {
    chain, urls, readUrl, wallet: plannerAddress, slippageBps: opts.slippageBps,
    apiKey, osSupported, targetPool: pool.pool, opts, wrapped,
    otherToken: "", targetToken: "",
  };

  let plan: FundPlan;
  try {
    plan = await planGasFundedSupply({ ...ctx, pool }, budgetWei);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ REFUSED — ${e?.message ?? e} Nothing was sent.\n`));
    provider.destroy();
    return 2;
  }
  printFundPlan(ctx, plan, pool.meta0, pool.meta1);

  // Dry run: simulate leg calldata + final addLiquidity without signing.
  if (opts.dryRun) {
    const dummy = "0x0000000000000000000000000000000000000001";
    const checks: Array<{ label: string; to: string; data: string; value: bigint }> = [];
    if (plan.legOther.quote) checks.push({ label: "quote-side swap", to: plan.legOther.quote.to, data: plan.legOther.quote.data, value: plan.splitOther });
    if (plan.legTarget.quote) checks.push({ label: "target-side swap", to: plan.legTarget.quote.to, data: plan.legTarget.quote.data, value: plan.splitTarget });
    const a0 = plan.targetIs0 ? plan.amountTarget : plan.amountOther;
    const a1 = plan.targetIs0 ? plan.amountOther : plan.amountTarget;
    checks.push({
      label: "addLiquidity", to: plan.router,
      data: ROUTER_V2.encodeFunctionData("addLiquidity", [
        plan.token0, plan.token1, a0, a1,
        a0 * BigInt(10_000 - opts.slippageBps) / 10_000n,
        a1 * BigInt(10_000 - opts.slippageBps) / 10_000n,
        dummy, BigInt(Math.floor(Date.now() / 1000) + opts.deadlineSec),
      ]),
      value: 0n,
    });
    for (const c of checks) {
      const sim = await simulateTx(provider, { to: c.to, from: dummy, data: c.data, value: c.value });
      console.log(chalk.gray(`  ${c.label} simulation: ${sim.ok ? "ok" : `${sim.indeterminate ? "indeterminate" : "reverted"}: ${sim.reason ?? "unknown"}`}`));
    }
    console.log(chalk.gray("  Allowance-dependent steps are re-simulated with the funded signer after each receipt."));
    console.log(chalk.green("\n  ✓ Dry run — nothing was signed or sent.\n"));
    provider.destroy();
    return 0;
  }
  if (!opts.yes) {
    console.error(chalk.red("\n❌ Broadcast requires --yes (and --dry-run first).\n"));
    provider.destroy();
    return 2;
  }
  if (!signer) {
    console.error(chalk.red("\n❌ Broadcast requires a loaded wallet (or --dry-run with --quote-from).\n"));
    provider.destroy();
    return 2;
  }
  if (!(await askYesNo("Buy both sides with native and supply to this V2 pool?", false))) {
    console.log(chalk.gray("\n  Cancelled — nothing was sent."));
    provider.destroy();
    return 1;
  }

  const sendCtx = { chain, urls, provider, signer, rbf: opts.rbf };
  const execLeg = async (label: string, leg: FundLeg, spend: bigint) => {
    const to = leg.quote ? leg.quote.to : leg.token;
    const data = leg.quote ? leg.quote.data : WETH9.encodeFunctionData("deposit");
    const step = await sendLpStep(sendCtx, label, to, data, spend);
    console.log(chalk.gray(`  ✓ ${label}: ${step.status} ${step.hash}`));
    if (step.status !== "SUCCESS") throw new Error(`${label} ${step.status} (${step.hash}) — stopped.`);
  };
  try {
    const bal0Before = BigInt((await ethCall(readUrl, plan.token0, ERC20.encodeFunctionData("balanceOf", [signer.address]))));
    const bal1Before = BigInt((await ethCall(readUrl, plan.token1, ERC20.encodeFunctionData("balanceOf", [signer.address]))));
    await execLeg(`acquire quote side (${plan.legOther.source})`, plan.legOther, plan.splitOther);
    await execLeg(`acquire target side (${plan.legTarget.source})`, plan.legTarget, plan.splitTarget);

    // Use ACTUAL received amounts and fresh reserves — never the pre-trade quote
    // if price moved between legs.
    const bal0After = BigInt((await ethCall(readUrl, plan.token0, ERC20.encodeFunctionData("balanceOf", [signer.address]))));
    const bal1After = BigInt((await ethCall(readUrl, plan.token1, ERC20.encodeFunctionData("balanceOf", [signer.address]))));
    const got0 = bal0After > bal0Before ? bal0After - bal0Before : 0n;
    const got1 = bal1After > bal1Before ? bal1After - bal1Before : 0n;
    const resRaw = await ethCall(readUrl, plan.pool, V2_PAIR.encodeFunctionData("getReserves"));
    const [r0, r1] = AbiCoder.defaultAbiCoder().decode(["uint112", "uint112", "uint32"], resRaw).map(BigInt);
    if (got0 <= 0n || got1 <= 0n || r0 <= 0n || r1 <= 0n) {
      throw new Error("one leg delivered zero tokens or the pool has zero reserves — stopped before approvals.");
    }
    // Match the smaller side to the live reserve ratio; leave surplus idle.
    const want1ForGot0 = got0 * r1 / r0;
    const want0ForGot1 = got1 * r0 / r1;
    const amount0 = want1ForGot0 <= got1 ? got0 : want0ForGot1;
    const amount1 = want1ForGot0 <= got1 ? want1ForGot0 : got1;
    const planned = plan.targetIs0 ? [plan.amountTarget, plan.amountOther] : [plan.amountOther, plan.amountTarget];
    const drift0 = Number(planned[0] > amount0 ? planned[0] - amount0 : amount0 - planned[0]) / Number(planned[0]);
    const drift1 = Number(planned[1] > amount1 ? planned[1] - amount1 : amount1 - planned[1]) / Number(planned[1]);
    if (drift0 > 0.01 || drift1 > 0.01) {
      throw new Error(
        `live balances drifted >1% from the planned ratio after the buys (planned ${planned[0]}/${planned[1]}, ` +
        `usable ${amount0}/${amount1}) — stopped before approvals.`
      );
    }
    for (const [label, tokenAddr, amount] of [["token0", plan.token0, amount0], ["token1", plan.token1, amount1]] as const) {
      let allowance = 0n;
      try {
        const raw = await ethCall(readUrl, tokenAddr, ERC20.encodeFunctionData("allowance", [signer.address, plan.router]));
        allowance = BigInt(ERC20.decodeFunctionResult("allowance", raw)[0]);
      } catch (e) { swallow(e, "lp-fund.ts:execLeg");}
      if (allowance >= amount) continue;
      const step = await sendLpStep(sendCtx, `approve ${label}`, tokenAddr,
        ERC20.encodeFunctionData("approve", [plan.router, amount]));
      console.log(chalk.gray(`  ✓ approve ${label}: ${step.status} ${step.hash}`));
      if (step.status !== "SUCCESS") throw new Error(`approve ${label} ${step.status} — stopped.`);
    }
    const amount0Min = amount0 * BigInt(10_000 - opts.slippageBps) / 10_000n;
    const amount1Min = amount1 * BigInt(10_000 - opts.slippageBps) / 10_000n;
    const final = await sendLpStep(sendCtx, "addLiquidity", plan.router,
      ROUTER_V2.encodeFunctionData("addLiquidity", [
        plan.token0, plan.token1, amount0, amount1, amount0Min, amount1Min,
        signer.address, BigInt(Math.floor(Date.now() / 1000) + opts.deadlineSec),
      ]));
    if (final.status === "SUCCESS") console.log(chalk.green(`\n  ✓ Gas-funded supply landed: ${final.hash}`));
    else console.log(chalk.yellow(`\n  ⚠ addLiquidity ${final.status}: ${final.hash} — do not re-send blindly.`));
    provider.destroy();
    return final.status === "SUCCESS" ? 0 : 1;
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing further was sent.\n`));
    provider.destroy();
    return 1;
  }
}
