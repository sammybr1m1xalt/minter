// ── Create the first pool for an ERC-20 (`--lp-create`) ───────────────────────
//
// Deliberately NOT a "yield farmer". Creating an LP-less pool means SETTING THE
// INITIAL PRICE and taking the entire counterparty side until traders arrive.
// Every required datum is explicit; no address, price, fee tier or amount is
// guessed. Supported on every chain in src/chains.ts via live-verified registry
// deployments or an explicit --factory/--version/--npm/--router verified on-chain
// at run time. V2 has a fixed 0.30% fee; V3 supports factory-enabled fee tiers;
// V4 is refused (singleton PoolManager, no ERC-20 LP token).
//
// Execution is a receipt-gated sequence (never fire-and-forget):
//   factory.createPool/createPair -> [V3] pool.initialize
//   -> exact ERC-20 approvals -> NPM.mint / router.addLiquidity
// Each step is simulated, blasted to the chain's RPCs with opt-in --rbf, and
// polled for its receipt. PENDING/TIMEOUT stops the sequence with the hash;
// no blind retry, no second approval, no second mint.

import chalk from "chalk";
import { AbiCoder, Interface, JsonRpcProvider, Wallet } from "ethers";
import { resolveChain, type ChainProfile } from "./chains";
import { resolveRpcsForChain } from "./rpc-resolver";
import { rpcCall, CAPABILITY_SELECTORS } from "./token-hot";
import { simulateTx } from "./simulate";
import { promptWalletChoice } from "./wallet-pick";
import { sendLpStep } from "./lp-send";
import {
  SELECTORS, dexesForChain, resolveDex, parsePoolType,
  type DexDeployment, type LpVersion,
} from "./lp-dexes";
import { runLpV4Cli } from "./lp-v4-cli";
import { runLpSupplyCli } from "./lp-supply";
import { swallow } from "./swallow";
import { walletStopCode } from "./wallet-gate";
import { rpcProvider } from "./rpc-provider";

const FACTORY = new Interface([
  "function factory() view returns (address)",
  "function createPair(address tokenA, address tokenB) returns (address pair)",
  "function createPool(address tokenA, address tokenB, uint24 fee) returns (address pool)",
  "function getPair(address,address) view returns (address)",
  "function getPool(address,address,uint24) view returns (address)",
  "function feeAmountTickSpacing(uint24) view returns (int24)",
]);
const POOL_V3 = new Interface([
  "function initialize(uint160 sqrtPriceX96)",
]);
const ERC20 = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function owner() view returns (address)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const NPM = new Interface([
  "function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)",
]);
const ROUTER_V2 = new Interface([
  "function addLiquidity(address tokenA,address tokenB,uint256 amountADesired,uint256 amountBDesired,uint256 amountAMin,uint256 amountBMin,address to,uint256 deadline) returns (uint256 amountA,uint256 amountB,uint256 liquidity)",
]);

const ZERO = "0x0000000000000000000000000000000000000000";
const MIN_TICK = -887272;
const MAX_TICK = 887272;
const MIN_SQRT_RATIO = 4295048016n;
const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;
const STANDARD_TIERS = [100, 500, 2500, 3000, 10000];
const CALL_TIMEOUT_MS = Math.min(10_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));

export interface LpCreateArgs {
  token: string;
  chain: string | null;
  dex: string | null;
  version: LpVersion | null;
  factory: string | null;
  npm: string | null;
  router: string | null;
  pairToken: string | null;
  feePct: number | null;
  initialPrice: string | null;
  amount0: string | null;
  amount1: string | null;
  tickLower: number | null;
  tickUpper: number | null;
  /** V4 CL tick spacing (1..32767). */
  tickSpacing: number | null;
  /** V4 CL hooks contract (default zero = no hooks). */
  hooks: string | null;
  allowHooks: boolean;
  /** Supply liquidity to an already-existing pool instead of creating one. */
  supply: boolean;
  /** Explicit V4 CL poolId when supplying headlessly. */
  poolId: string | null;
  /** Explicit V2/V3 pool address when supplying. */
  pool: string | null;
  /** Blocks to scan for CL Initialize / Flap CL migration logs. */
  scanBlocks: number;
  /** Acquire both V2 pool sides from the loaded wallet's native gas token. */
  fundFromGas: boolean;
  /** Native budget to split across both legs (human decimal). */
  fundNative: string | null;
  /** Native amount reserved for gas across all transactions. */
  gasReserve: string | null;
  /** Read-only address used for --dry-run quote/balance planning. */
  quoteFrom: string | null;
  allowTargetPoolBuy: boolean;
  allowQuoteDisagreement: boolean;
  slippageBps: number;
  deadlineSec: number;
  rpc: string[];
  wallets: string | null;
  rbf: boolean;
  dryRun: boolean;
  yes: boolean;
}

export function parseLpCreateArgs(argv: string[]): LpCreateArgs {
  const out: LpCreateArgs = {
    token: "", chain: null, dex: null, version: null, factory: null,
    npm: null, router: null, pairToken: null, feePct: null,
    initialPrice: null, amount0: null, amount1: null,
    tickLower: null, tickUpper: null, tickSpacing: null, hooks: null,
    allowHooks: false, supply: false, poolId: null, pool: null, scanBlocks: 20_000,
    fundFromGas: false, fundNative: null, gasReserve: null, quoteFrom: null,
    allowTargetPoolBuy: false, allowQuoteDisagreement: false,
    slippageBps: 50, deadlineSec: 600,
    rpc: [], wallets: null, rbf: false, dryRun: false, yes: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (flag: string): string => {
      const raw = argv[++i];
      if (raw === undefined || raw === "" || raw.startsWith("-")) {
        throw new Error(`${flag} requires a value.`);
      }
      return raw;
    };
    if (a === "--chain") out.chain = value(a);
    else if (a === "--dex") out.dex = value(a).toLowerCase();
    else if (a === "--version" || a === "--pool-type") {
      const v = parsePoolType(value(a));
      if (!v) {
        throw new Error(`${a} must be v2, v3 or v4 (v4-cl / v4-infinity also accepted for v4).`);
      }
      out.version = v;
    }
    else if (a === "--supply") out.supply = true;
    else if (a === "--pool-id") {
      const raw = value(a).toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(raw)) throw new Error("--pool-id must be a 0x + 64 hex CL poolId.");
      out.poolId = raw;
    }
    else if (a === "--tick-spacing") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 1 || n > 32767) throw new Error("--tick-spacing must be an integer in 1..32767.");
      out.tickSpacing = n;
    }
    else if (a === "--pool") out.pool = checkAddr(value(a), "--pool");
    else if (a === "--hooks") out.hooks = checkAddr(value(a), "--hooks");
    else if (a === "--allow-hooks") out.allowHooks = true;
    else if (a === "--fund-from-gas") out.fundFromGas = true;
    else if (a === "--fund-native") out.fundNative = value(a);
    else if (a === "--gas-reserve") out.gasReserve = value(a);
    else if (a === "--quote-from") out.quoteFrom = checkAddr(value(a), "--quote-from");
    else if (a === "--allow-target-pool-buy") out.allowTargetPoolBuy = true;
    else if (a === "--allow-quote-disagreement") out.allowQuoteDisagreement = true;
    else if (a === "--scan-blocks") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 1000 || n > 50_000) throw new Error("--scan-blocks must be 1000..50000.");
      out.scanBlocks = n;
    }
    else if (a === "--factory") out.factory = checkAddr(value(a), "--factory");
    else if (a === "--npm") out.npm = checkAddr(value(a), "--npm");
    else if (a === "--router") out.router = checkAddr(value(a), "--router");
    else if (a === "--pair-token") out.pairToken = checkAddr(value(a), "--pair-token");
    else if (a === "--fee") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n <= 0 || n > 100) throw new Error("--fee must be a percentage in (0, 100].");
      out.feePct = n;
    }
    else if (a === "--initial-price" || a === "--price") out.initialPrice = value(a);
    else if (a === "--amount0") out.amount0 = value(a);
    else if (a === "--amount1") out.amount1 = value(a);
    else if (a === "--tick-lower") {
      const n = Number(value(a));
      if (!Number.isInteger(n)) throw new Error("--tick-lower must be an integer.");
      out.tickLower = n;
    }
    else if (a === "--tick-upper") {
      const n = Number(value(a));
      if (!Number.isInteger(n)) throw new Error("--tick-upper must be an integer.");
      out.tickUpper = n;
    }
    else if (a === "--slippage-bps") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 0 || n > 5000) throw new Error("--slippage-bps must be 0..5000.");
      out.slippageBps = n;
    }
    else if (a === "--deadline-sec") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 30 || n > 86400) throw new Error("--deadline-sec must be 30..86400.");
      out.deadlineSec = n;
    }
    else if (a === "--rpc") out.rpc.push(value(a));
    else if (a === "--wallets" || a === "-w") out.wallets = value(a);
    else if (a === "--rbf") out.rbf = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--yes" || a === "-y") out.yes = true;
    else if (a.startsWith("-") && a.length > 1) throw new Error(`Unknown --lp-create option: ${a}`);
    else positional.push(a);
  }
  if (positional.length >= 3 && positional[1].toLowerCase() === "on") {
    out.chain ??= positional[2];
    positional.splice(1, 2);
  }
  out.token = positional[0] ? checkAddr(positional[0], "token address") : (out.pool ? "" : checkAddr("", "token address"));
  out.chain ??= process.env.CHAIN?.trim().toLowerCase() || null;
  if (!out.chain) throw new Error("--lp-create requires an explicit --chain <key> (or \"<token> on <chain>\").");
  if (out.fundFromGas && !out.supply) {
    throw new Error("--fund-from-gas is only valid with --supply (existing V2 pool).");
  }
  if (!out.supply) {
    if (!out.initialPrice) throw new Error("--lp-create requires --initial-price <amount1 per 1 amount0> — you set the pool's starting price.");
    if (!parseDecimal(out.initialPrice, 18)) throw new Error(`--initial-price "${out.initialPrice}" is not a positive decimal.`);
  }
  if (!out.fundFromGas && !out.amount0 && !out.amount1) {
    throw new Error("--lp-create requires --amount0 or --amount1 (the other side is derived from the pool price).");
  }
  for (const [label, raw] of [["--amount0", out.amount0], ["--amount1", out.amount1],
    ["--fund-native", out.fundNative], ["--gas-reserve", out.gasReserve]] as const) {
    if (raw && !parseDecimal(raw, 18)) throw new Error(`${label} "${raw}" is not a positive decimal.`);
  }
  if (out.fundFromGas && !out.supply) {
    throw new Error("--fund-from-gas is only valid with --supply (existing V2 pool).");
  }
  return out;
}

export function checkAddr(raw: string, label: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) throw new Error(`Invalid ${label}: "${raw}" (expected 0x + 40 hex).`);
  return raw.toLowerCase();
}

/** Parse a positive decimal string into an exact scaled integer (no floats). */
export function parseDecimal(s: string, decimals: number): bigint | null {
  if (!/^\d+(\.\d+)?$/.test(s.trim())) return null;
  const [int, frac = ""] = s.trim().split(".");
  if (frac.length > decimals) return null;
  const v = BigInt(int) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals));
  return v > 0n ? v : null;
}

const isqrt = (n: bigint): bigint => {
  if (n < 0n) throw new Error("sqrt of negative");
  let x = n, y = (x + 1n) >> 1n;
  while (y < x) { x = y; y = (x + n / x) >> 1n; }
  return x;
};

/** Integer math for amounts and sqrtPriceX96. `p18` = price * 10^18 (token1 per token0). */
export function lpPriceMath(p18: bigint, d0: number, d1: number, amount0Raw?: bigint, amount1Raw?: bigint) {
  const scale0 = 10n ** BigInt(d0), scale1 = 10n ** BigInt(d1), Q = 10n ** 18n;
  const sqrtPriceX96 = isqrt(p18 * scale1 * (1n << 192n) / (Q * scale0));
  const amount1From0 = (a0: bigint) => a0 * p18 * scale1 / (Q * scale0);
  const amount0From1 = (a1: bigint) => a1 * Q * scale0 / (p18 * scale1);
  return { sqrtPriceX96, amount1From0, amount0From1 };
}

export async function ethCall(url: string, to: string, data: string): Promise<string> {
  const res = await rpcCall<string>(url, "eth_call", [{ to, data }, "latest"], CALL_TIMEOUT_MS);
  return res;
}

export async function readTokenMeta(url: string, addr: string) {
  let symbol: string | null = null, decimals = 18, owner: string | null = null;
  try {
    const s = await ethCall(url, addr, ERC20.encodeFunctionData("symbol"));
    const d = ERC20.decodeFunctionResult("symbol", s)[0];
    if (typeof d === "string" && d.trim()) symbol = d.trim().slice(0, 16);
  } catch (e) { swallow(e, "lp-create.ts:readTokenMeta");}
  try {
    const raw = await ethCall(url, addr, ERC20.encodeFunctionData("decimals"));
    decimals = Number(ERC20.decodeFunctionResult("decimals", raw)[0]);
  } catch (e) { swallow(e, "lp-create.ts:readTokenMeta"); throw new Error(`could not read decimals() for ${addr} — refusing to guess`); }
  try {
    const raw = await ethCall(url, addr, ERC20.encodeFunctionData("owner"));
    const o = String(ERC20.decodeFunctionResult("owner", raw)[0]).toLowerCase();
    if (o !== ZERO) owner = o;
  } catch (e) { swallow(e, "lp-create.ts:readTokenMeta");}
  let code = "0x";
  try { code = await rpcCall<string>(url, "eth_getCode", [addr, "latest"], CALL_TIMEOUT_MS); } catch (e) { swallow(e, "lp-create.ts:readTokenMeta");}
  const flags: string[] = [];
  if (owner) flags.push("notice:owner-privileges");
  const lower = code.toLowerCase();
  for (const [label, sel] of Object.entries(CAPABILITY_SELECTORS)) {
    if (lower.includes(sel.slice(2))) flags.push(`warn:${label}-selector`);
  }
  return { symbol, decimals, owner, flags };
}

const sendStep = sendLpStep;

export async function runLpCreateCli(args: string[]): Promise<number> {
  let opts: LpCreateArgs;
  try {
    opts = parseLpCreateArgs(args);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`));
    return 2;
  }
  const chain = resolveChain(opts.chain);
  if (!chain) {
    console.error(chalk.red(`❌ Unknown chain "${opts.chain}".\n`));
    return 2;
  }
  const urls = resolveRpcsForChain(chain.key, opts.rpc).urls;
  if (!urls.length) {
    console.error(chalk.red(`❌ No RPC endpoints for ${chain.key}.\n`));
    return 2;
  }
  // Pick a readable, chain-id-verified endpoint for every read.
  let readUrl: string | null = null;
  let lastErr = "no RPC answered";
  for (const u of urls.slice(0, 4)) {
    try {
      const idHex = await rpcCall<string>(u, "eth_chainId", [], CALL_TIMEOUT_MS);
      if (Number(BigInt(idHex)) === chain.chainId) { readUrl = u; break; }
      lastErr = "wrong chain id";
    } catch (e: any) { lastErr = e?.message ?? String(e); }
  }
  if (!readUrl) {
    console.error(chalk.red(`\n❌ No RPC served ${chain.name} (chain id ${chain.chainId}): ${lastErr}. Nothing was sent.\n`));
    return 2;
  }

  console.log(chalk.bold.white(`\nLP create — ${chain.name} (${chain.key})`));
  if (opts.factory && !opts.version) {
    console.error(chalk.red("\n❌ --factory requires --version v2 or v3.\n"));
    return 2;
  }
  const dex = resolveDex({
    chain: chain.key, dex: opts.dex, version: opts.version,
    factory: opts.factory, spender: opts.npm ?? opts.router,
  });
  if (!dex) {
    const known = dexesForChain(chain.key);
    console.error(chalk.red(
      `\n❌ UNKNOWN — no verified ${opts.dex ?? ""} deployment for ${chain.key}. ` +
      `Pass --factory <0x…> --version v2|v3 and --npm/--router <0x…>; ` +
      `every address is verified on-chain before anything is signed.`
    ));
    if (known.length) console.error(chalk.gray(`   Verified here: ${known.map((d) => `${d.dex} (${d.version})`).join(", ")}`));
    console.error(chalk.gray("   Nothing was sent.\n"));
    return 2;
  }
  if (opts.npm && opts.router) {
    console.error(chalk.red("\n❌ Use either --npm (v3) or --router (v2), not both.\n"));
    return 2;
  }
  const version: LpVersion = dex.version;
  if (opts.npm && version !== "v3" || opts.router && version !== "v2") {
    console.error(chalk.red(`\n❌ --npm is for v3 and --router is for v2; selected ${version}.\n`));
    return 2;
  }
  const spender = opts.npm ?? opts.router ?? dex.spender;
  if (!spender) {
    console.error(chalk.red(
      `\n❌ ${dex.dex} on ${chain.key} has no verified position manager / router. ` +
      `Pass --npm <0x…> (v3) or --router <0x…> (v2); it will be verified on-chain.\n`
    ));
    return 2;
  }
  if (version === "v4") return runLpV4Cli({ opts, chain, urls, readUrl, dex });
  if (opts.supply) return runLpSupplyCli({ opts, chain, urls, readUrl, dex, spender });

  // ── On-chain verification of EVERY contract we are about to use ─────────
  const v = (label: string, ok: boolean, detail: string) => {
    if (!ok) throw new Error(`${label} verification failed: ${detail}`);
    console.log(chalk.gray(`  ✓ ${label}: ${detail}`));
  };
  try {
    const fCode = await rpcCall<string>(readUrl, "eth_getCode", [dex.factory, "latest"], CALL_TIMEOUT_MS);
    v("factory", typeof fCode === "string" && fCode.length > 2 &&
      fCode.toLowerCase().includes((version === "v3" ? SELECTORS.createPool : SELECTORS.createPair).slice(2)),
      `${dex.factory} (${version} bytecode)`);
    const sCode = await rpcCall<string>(readUrl, "eth_getCode", [spender, "latest"], CALL_TIMEOUT_MS);
    v(version === "v3" ? "position manager" : "router", typeof sCode === "string" && sCode.length > 2 &&
      sCode.toLowerCase().includes((version === "v3" ? SELECTORS.npmMint : SELECTORS.addLiquidity).slice(2)),
      spender);
    // Identity check: a real V3 NPM or V2 router reports its factory. This
    // catches mismatched factory/router pairs and non-NPM proxies.
    const linked = await ethCall(readUrl, spender, FACTORY.encodeFunctionData("factory"));
    v("router/NPM factory()", "0x" + linked.slice(-40).toLowerCase() === dex.factory.toLowerCase(),
      `matches ${dex.factory}`);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.\n`));
    return 2;
  }

  // Fee tier (pips) and V3 tick spacing — always read live, authority = factory.
  let feePips: number;
  let tickSpacing: number | null = null;
  if (version === "v2") {
    feePips = 3000; // 0.30%, hardcoded in V2 pairs
    if (opts.feePct != null && Math.abs(opts.feePct - 0.3) > 1e-9) {
      console.error(chalk.red("\n❌ V2 pairs have a fixed 0.30% fee; a custom fee requires V3 (factory-enabled tiers) or V4.\n"));
      return 2;
    }
  } else {
    if (opts.feePct == null) {
      console.error(chalk.red("\n❌ V3 requires --fee <pct> (e.g. 0.05, 0.3, 1) — never guessed.\n"));
      return 2;
    }
    // V3 fee is in pips of 1e-6 (1 pip = 0.0001%), so 0.05% = 500 pips.
    feePips = Math.round(opts.feePct * 10_000);
    if (feePips <= 0 || feePips > 65535) {
      console.error(chalk.red("\n❌ --fee must map to a uint24 pip value (0.0001% .. 6.5535%).\n"));
      return 2;
    }
    try {
      const raw = await ethCall(readUrl, dex.factory,
        FACTORY.encodeFunctionData("feeAmountTickSpacing", [feePips]));
      tickSpacing = Number(FACTORY.decodeFunctionResult("feeAmountTickSpacing", raw)[0]);
    } catch (e) { swallow(e, "lp-create.ts:v"); tickSpacing = 0; }
    if (!tickSpacing || tickSpacing <= 0) {
      const enabled: Record<number, number> = {};
      for (const f of STANDARD_TIERS) {
        try {
          const r = await ethCall(readUrl, dex.factory, FACTORY.encodeFunctionData("feeAmountTickSpacing", [f]));
          const ts = Number(FACTORY.decodeFunctionResult("feeAmountTickSpacing", r)[0]);
          if (ts > 0) enabled[f / 10_000] = ts;
        } catch (e) { swallow(e, "lp-create.ts:v");}
      }
      console.error(chalk.red(
        `\n❌ Fee ${opts.feePct}% (${feePips} pips) is NOT enabled on factory ${dex.factory}. ` +
        `Custom fees need owner-only enableFeeAmount on V3.`
      ));
      if (Object.keys(enabled).length) {
        console.error(chalk.gray(`   Enabled fee tiers (% -> tickSpacing): ${JSON.stringify(enabled)}`));
      }
      console.error(chalk.gray("   Nothing was sent.\n"));
      return 2;
    }
    console.log(chalk.gray(`  ✓ fee tier: ${feePips} pips (${feePips / 10_000}%) · tickSpacing ${tickSpacing}`));
  }

  // ── Token metadata & safety screen ──────────────────────────────────────
  const userToken = opts.token;
  const pairToken = (opts.pairToken ?? dex.wrappedNative ?? "").toLowerCase();
  if (!/^0x[0-9a-fA-F]{40}$/.test(pairToken)) {
    console.error(chalk.red(`\n❌ No known wrapped-native address for ${chain.key}; pass --pair-token <0x…>.\n`));
    return 2;
  }
  if (pairToken === userToken) {
    console.error(chalk.red("\n❌ --pair-token must differ from the token being seeded.\n"));
    return 2;
  }
  let m0, m1;
  try {
    const [a, b] = await Promise.all([readTokenMeta(readUrl, userToken), readTokenMeta(readUrl, pairToken)]);
    const sorted = userToken < pairToken ? [a, b] : [b, a];
    m0 = { address: userToken < pairToken ? userToken : pairToken, ...sorted[0] };
    m1 = { address: userToken < pairToken ? pairToken : userToken, ...sorted[1] };
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e} Nothing was sent.\n`));
    return 2;
  }
  const dangerous = [...new Set([...m0.flags, ...m1.flags].filter((f) => f.startsWith("warn:")))];
  if (dangerous.length) {
    console.error(chalk.red(
      `\n❌ REFUSED — privileged / dangerous capability selectors on the pair tokens: ${dangerous.join(", ")}. ` +
      `An owner-mintable or blacklistable token can mint or dump directly into a pool you create.\n`
    ));
    return 2;
  }
  const notices = [...new Set([...m0.flags, ...m1.flags].filter((f) => f.startsWith("notice:")))];
  if (notices.length) console.log(chalk.gray(`  Notices: ${notices.join(", ")}`));
  console.log(chalk.gray(`  ✓ token0 ${m0.symbol ?? "unknown"} (${m0.address}, ${m0.decimals} dec)`));
  console.log(chalk.gray(`  ✓ token1 ${m1.symbol ?? "unknown"} (${m1.address}, ${m1.decimals} dec)`));

  // ── Pool must not already exist ─────────────────────────────────────────
  try {
    const data = version === "v3"
      ? FACTORY.encodeFunctionData("getPool", [m0.address, m1.address, feePips])
      : FACTORY.encodeFunctionData("getPair", [m0.address, m1.address]);
    const raw = await ethCall(readUrl, dex.factory, data);
    const existing = "0x" + raw.slice(-40);
    if (existing !== ZERO) {
      console.log(chalk.yellow(`\n  Pool already exists: ${existing}. Use --lp-inspect instead of creating another.\n`));
      return 1;
    }
  } catch (e) {
    swallow(e, "lp-create.ts:pairToken");
    console.log(chalk.yellow("  ⚠ Could not read existing-pool getter — continuing with create simulation only."));
  }

  // ── Exact integer price / amount math ───────────────────────────────────
  const p18 = parseDecimal(opts.initialPrice!, 18)!;
  const math = lpPriceMath(p18, m0.decimals, m1.decimals);
  if (version === "v3" && (math.sqrtPriceX96 < MIN_SQRT_RATIO || math.sqrtPriceX96 > MAX_SQRT_RATIO)) {
    console.error(chalk.red("\n❌ --initial-price is outside Uniswap V3's valid tick range.\n"));
    return 2;
  }
  const a0 = opts.amount0 ? parseDecimal(opts.amount0, m0.decimals)! : null;
  const a1 = opts.amount1 ? parseDecimal(opts.amount1, m1.decimals)! : null;
  let amount0: bigint, amount1: bigint;
  if (a0 != null && a1 != null) {
    const expected = math.amount1From0(a0);
    const diff = expected > 0n
      ? Number(expected > a1 ? (expected - a1) : (a1 - expected)) / Number(expected) : 1;
    if (diff > 0.01) {
      console.error(chalk.red(
        `\n❌ --amount0 / --amount1 ratio disagrees with --initial-price by ${(diff * 100).toFixed(2)}% ` +
        `(expected amount1 ≈ ${expected.toString()} raw units). Refusing to set an unintended price.\n`
      ));
      return 2;
    }
    amount0 = a0; amount1 = a1;
  } else if (a0 != null) { amount0 = a0; amount1 = math.amount1From0(a0); }
  else { amount1 = a1!; amount0 = math.amount0From1(a1!); }
  if (amount0 <= 0n || amount1 <= 0n) {
    console.error(chalk.red("\n❌ Derived amount rounds to zero — raise --amount0/--amount1.\n"));
    return 2;
  }
  const amount0Min = amount0 * BigInt(10_000 - opts.slippageBps) / 10_000n;
  const amount1Min = amount1 * BigInt(10_000 - opts.slippageBps) / 10_000n;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + opts.deadlineSec);

  let tickLower = -887272, tickUpper = 887272;
  if (version === "v3") {
    const s = tickSpacing!;
    // V3 requires MIN_TICK <= tickLower < tickUpper <= MAX_TICK AND multiples
    // of tickSpacing. Rounding inward (ceil for lower, floor for upper) keeps
    // full-range ticks inside the valid bound; rounding outward would revert.
    tickLower = Math.ceil(MIN_TICK / s) * s;
    tickUpper = Math.floor(MAX_TICK / s) * s;
    if (opts.tickLower != null) {
      if (opts.tickLower % s !== 0 || opts.tickLower < tickLower || opts.tickUpper != null && opts.tickLower >= opts.tickUpper) {
        console.error(chalk.red(`\n❌ --tick-lower must be a multiple of ${s} and >= ${tickLower}.\n`));
        return 2;
      }
      tickLower = opts.tickLower;
    }
    if (opts.tickUpper != null) {
      if (opts.tickUpper % s !== 0 || opts.tickUpper > tickUpper || opts.tickUpper <= tickLower) {
        console.error(chalk.red(`\n❌ --tick-upper must be a multiple of ${s} and <= ${tickUpper}, and > tickLower.\n`));
        return 2;
      }
      tickUpper = opts.tickUpper;
    }
  }

  const createData = version === "v3"
    ? FACTORY.encodeFunctionData("createPool", [m0.address, m1.address, feePips])
    : FACTORY.encodeFunctionData("createPair", [m0.address, m1.address]);
  const initializeData = version === "v3"
    ? POOL_V3.encodeFunctionData("initialize", [math.sqrtPriceX96]) : null;
  // Mint/addLiquidity calldata needs the signer's address, so it is built after
  // wallet load.

  console.log(chalk.bold.white("\nPlan"));
  console.log(`  Dex:          ${dex.dex} (${version}) · factory ${dex.factory}`);
  console.log(`  Fee:          ${feePips / 10_000}%${version === "v2" ? " (fixed)" : ` (${feePips} pips, tickSpacing ${tickSpacing})`}`);
  console.log(`  Initial price: 1 ${m0.symbol ?? "token0"} = ${opts.initialPrice} ${m1.symbol ?? "token1"}  [YOU set this price]`);
  console.log(`  sqrtPriceX96: ${math.sqrtPriceX96.toString()}`);
  console.log(`  Seed:         ${amount0.toString()} raw token0 / ${amount1.toString()} raw token1 (min ${amount0Min} / ${amount1Min})`);
  if (version === "v3") console.log(`  Range:        tick [${tickLower}, ${tickUpper}] (full-range unless overridden)`);
  console.log(chalk.yellow("  ⚠ Creating the first pool = SETTING THE PRICE with no market reference and taking"));
  console.log(chalk.yellow("    the entire counterparty side. Arbitrageurs/insiders can dump into it immediately."));

  if (opts.dryRun) {
    const sim = await simulateTx(
      rpcProvider(readUrl, chain.chainId, { staticNetwork: true }),
      { to: dex.factory, from: "0x0000000000000000000000000000000000000001", data: createData, value: 0n }
    );
    console.log(chalk.gray(`\n  factory.${version === "v3" ? "createPool" : "createPair"} simulation: ${sim.ok ? "ok" : `${sim.indeterminate ? "indeterminate" : "reverted"}: ${sim.reason ?? "unknown"}`}`));
    console.log(chalk.gray("  Subsequent steps (initialize, approvals, mint/addLiquidity) are simulated only"));
    console.log(chalk.gray("  at execution time, after each preceding receipt — eth_call has no pending state."));
    console.log(chalk.green("\n  ✓ Dry run — nothing was signed or sent.\n"));
    return sim.ok ? 0 : 1;
  }
  if (!opts.yes) {
    console.error(chalk.red("\n❌ Broadcast requires --yes (and an explicit --initial-price). Use --dry-run first.\n"));
    return 2;
  }

  const choice = await promptWalletChoice(opts.wallets);
  if (!choice) return walletStopCode();
  const signer = new Wallet(
    choice.wallets[0].privateKey,
    rpcProvider(readUrl, chain.chainId, { staticNetwork: true })
  );
  const provider = signer.provider as JsonRpcProvider;
  const ctx = { chain, urls, provider, signer, rbf: opts.rbf };

  const first = await sendStep(ctx, `create ${version === "v3" ? "pool" : "pair"}`, dex.factory, createData);
  console.log(chalk.gray(`  ✓ create: ${first.status} ${first.hash}`));
  if (first.status !== "SUCCESS") {
    console.error(chalk.red(`\n❌ Pool creation ${first.status} (${first.hash}) — stopped, no approvals or mint sent.\n`));
    return 1;
  }
  const createdLog = first.logs.find(
    (l) => l.topics[0]?.toLowerCase() === (version === "v3" ? SELECTORS.poolCreated : SELECTORS.pairCreated).toLowerCase()
  );
  if (!createdLog) {
    console.error(chalk.red(`\n❌ Creation receipt ${first.hash} had no ${version === "v3" ? "PoolCreated" : "PairCreated"} log — pool address unknown, stopped.\n`));
    return 1;
  }
  const decoded = version === "v3"
    ? AbiCoder.defaultAbiCoder().decode(["int24", "address"], createdLog.data)
    : AbiCoder.defaultAbiCoder().decode(["address", "uint256"], createdLog.data);
  const poolAddress = String(version === "v3" ? decoded[1] : decoded[0]).toLowerCase();
  console.log(chalk.bold.white(`  Pool: ${poolAddress}`));

  if (version === "v3") {
    const init = await sendStep(ctx, "initialize", poolAddress, initializeData!);
    console.log(chalk.gray(`  ✓ initialize: ${init.status} ${init.hash}`));
    if (init.status !== "SUCCESS") {
      console.error(chalk.red(`\n❌ initialize ${init.status} (${init.hash}) — stopped, no approvals or mint sent.\n`));
      return 1;
    }
  }

  // Exact approvals only when allowance is short.
  for (const [label, tokenAddr, amount] of [
    ["token0", m0.address, amount0], ["token1", m1.address, amount1],
  ] as const) {
    let allowance = 0n;
    try {
      const raw = await ethCall(readUrl, tokenAddr, ERC20.encodeFunctionData("allowance", [signer.address, spender]));
      allowance = BigInt(ERC20.decodeFunctionResult("allowance", raw)[0]);
    } catch (e) { swallow(e, "lp-create.ts:pairToken");}
    if (allowance >= amount) continue;
    const step = await sendStep(ctx, `approve ${label}`, tokenAddr,
      ERC20.encodeFunctionData("approve", [spender, amount]));
    console.log(chalk.gray(`  ✓ approve ${label}: ${step.status} ${step.hash}`));
    if (step.status !== "SUCCESS") {
      console.error(chalk.red(`\n❌ approval ${step.status} (${step.hash}) — stopped, no mint sent.\n`));
      return 1;
    }
  }

  const finalData = version === "v3"
    ? NPM.encodeFunctionData("mint", [{
      token0: m0.address, token1: m1.address, fee: feePips,
      tickLower, tickUpper, amount0Desired: amount0, amount1Desired: amount1,
      amount0Min, amount1Min, recipient: signer.address, deadline,
    }])
    : ROUTER_V2.encodeFunctionData("addLiquidity", [
      m0.address, m1.address, amount0, amount1, amount0Min, amount1Min, signer.address, deadline,
    ]);
  const final = await sendStep(ctx, version === "v3" ? "NPM.mint" : "addLiquidity", spender, finalData);
  if (final.status === "SUCCESS") {
    console.log(chalk.green(`\n  ✓ ${version === "v3" ? "Position minted" : "Liquidity added"}: ${final.hash}`));
  } else {
    console.log(chalk.yellow(`\n  ⚠ ${version === "v3" ? "Mint" : "addLiquidity"} ${final.status}: ${final.hash} — do not re-send blindly.`));
  }
  console.log(chalk.gray(`  Inspect the pool: npm start -- --lp-inspect ${poolAddress} --chain ${chain.key}\n`));
  provider.destroy();
  return final.status === "SUCCESS" ? 0 : 1;
}
