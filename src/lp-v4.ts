// ── PancakeSwap Infinity CL (V4-style singleton) discovery + position math ─────
//
// Every contract and encoding here was verified LIVE on BNB mainnet against
// @pancakeswap/infinity-sdk and the deployed bytecode:
//   CLPoolManager     0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b
//   CLPositionManager 0x55f4c8abA71A1e923edC303eb4fEfF14608cC226
//   CLQuoter          0xd0737C9762912dD34c3271197E362Aa736Df0926
//   Vault             0x238a358808379702088667322f80aC48bAd5e6c4
//
// Rules: never guess a PoolKey, fee/hooks, or router. Every existing pool is
// resolved through CLPoolManager.poolIdToPoolKey(bytes32) and checked by
// recomputing keccak256(abi.encode(PoolKey)) == poolId. Non-zero hooks are
// refused unless explicitly allowed (hooks execute arbitrary code in callbacks).

import { AbiCoder, Interface, keccak256, ZeroAddress } from "ethers";
import { rpcCall } from "./token-hot";
import { SELECTORS, type DexDeployment } from "./lp-dexes";
import { swallow } from "./swallow";

const coder = AbiCoder.defaultAbiCoder();
const CALL_TIMEOUT_MS = Math.min(10_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));
const MIN_TICK = -887272;
const MAX_TICK = 887272;
const POOL_KEY_TUPLE = "(address currency0,address currency1,address hooks,address poolManager,uint24 fee,bytes32 parameters)";

export const FLAP_CURVE_PORTAL = "0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0";
export const FLAP_CL_POOL_CREATED = "FlapTokenCLPoolCreated(address,bytes32,uint160)";
const FLAP_CL_IFACE = new Interface([`event ${FLAP_CL_POOL_CREATED}`]);
export const FLAP_CL_POOL_CREATED_TOPIC = FLAP_CL_IFACE.getEvent("FlapTokenCLPoolCreated")!.topicHash;

const PM = new Interface([
  "function vault() view returns (address)",
  "function paused() view returns (bool)",
  "function getSlot0(bytes32 id) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)",
  "function getLiquidity(bytes32 id) view returns (uint128 liquidity)",
  `function poolIdToPoolKey(bytes32 id) view returns (address currency0,address currency1,address hooks,address poolManager,uint24 fee,bytes32 parameters)`,
  "function initialize((address,address,address,address,uint24,bytes32) key,uint160 sqrtPriceX96) returns (int24 tick)",
  `event Initialize(bytes32 indexed id,address indexed currency0,address indexed currency1,address hooks,uint24 fee,bytes32 parameters,uint160 sqrtPriceX96,int24 tick)`,
]);
const CPM = new Interface([
  "function clPoolManager() view returns (address)",
  "function WETH9() view returns (address)",
  "function permit2() view returns (address)",
  "function nextTokenId() view returns (uint256)",
  `function initializePool(${POOL_KEY_TUPLE} key,uint160 sqrtPriceX96) payable returns (int24)`,
  "function modifyLiquidities(bytes payload,uint256 deadline) payable",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);
const QUOTER = new Interface([
  "function poolManager() view returns (address)",
  `function quoteExactInputSingle((${POOL_KEY_TUPLE} poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256 amountOut,uint256 gasEstimate)`,
]);
const PERMIT2 = new Interface([
  "function approve(address token,address spender,uint160 amount,uint48 expiration)",
  "function allowance(address owner,address spender,address token) view returns (uint160 amount,uint48 expiration,uint48 nonce)",
]);
const ERC20 = new Interface([
  "function approve(address spender,uint256 amount) returns (bool)",
  "function allowance(address owner,address spender) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);

export interface ClPoolKey {
  currency0: string;
  currency1: string;
  hooks: string;
  poolManager: string;
  /** uint24 fee on the 1e6 = 100% scale (same pips as V3: 500 = 0.05%). */
  fee: number;
  /** int24 tick spacing extracted from parameters. */
  tickSpacing: number;
  /** uint16 hook registration flags extracted from parameters. */
  hooksRegistration: number;
  parameters: string;
}

export interface ClPoolInfo {
  key: ClPoolKey;
  poolId: string;
  sqrtPriceX96: bigint;
  tick: number;
  lpFee: number;
  liquidity: bigint;
  source: string;
}

export interface ClVerification {
  permit2: string;
  weth9: string;
  vault: string;
  nextTokenId: bigint;
}

/** parameters' low 40 bits = (int24 tickSpacing << 16) | uint16 hooksRegistration. */
export function encodeClParameters(tickSpacing: number, hooksRegistration = 0): string {
  if (!Number.isInteger(tickSpacing) || tickSpacing < 1 || tickSpacing > 32767) {
    throw new Error("CL tickSpacing must be an integer in 1..32767.");
  }
  if (!Number.isInteger(hooksRegistration) || hooksRegistration < 0 || hooksRegistration > 0xffff) {
    throw new Error("invalid CL hooks registration flags.");
  }
  const low = (BigInt(tickSpacing) << 16n) | BigInt(hooksRegistration);
  return "0x" + low.toString(16).padStart(64, "0");
}

export function decodeClParameters(parameters: string): { tickSpacing: number; hooksRegistration: number } {
  const low = BigInt(parameters) & ((1n << 40n) - 1n);
  const ts = Number(low >> 16n);
  const flags = Number(low & 0xffffn);
  // int24 signed interpretation for negative spacing (invalid for live pools).
  const tickSpacing = ts >= 0x800000 ? ts - 0x1000000 : ts;
  return { tickSpacing, hooksRegistration: flags };
}

export function buildClPoolKey(opts: {
  currency0: string; currency1: string; hooks?: string; poolManager: string;
  fee: number; tickSpacing: number; hooksRegistration?: number;
}): ClPoolKey {
  const currency0 = opts.currency0.toLowerCase(), currency1 = opts.currency1.toLowerCase();
  const hooks = (opts.hooks ?? ZeroAddress).toLowerCase();
  const poolManager = opts.poolManager.toLowerCase();
  if (currency0 >= currency1) throw new Error("CL PoolKey requires currency0 < currency1 (native address(0) is always currency0).");
  if (hooks !== ZeroAddress && !opts.hooksRegistration) {
    throw new Error("non-zero CL hooks require verified hook registration flags — refusing to guess.");
  }
  if (hooks === ZeroAddress && opts.hooksRegistration) {
    throw new Error("zero CL hooks cannot have hook registration flags.");
  }
  if (!Number.isInteger(opts.fee) || opts.fee < 0 || opts.fee > 0xffffff) {
    throw new Error("CL fee must be a uint24 on the 1e6 = 100% scale.");
  }
  const hooksRegistration = opts.hooksRegistration ?? 0;
  return {
    currency0, currency1, hooks, poolManager, fee: opts.fee,
    tickSpacing: opts.tickSpacing, hooksRegistration,
    parameters: encodeClParameters(opts.tickSpacing, hooksRegistration),
  };
}

const KEY_ENCODE_TYPES = ["address", "address", "address", "address", "uint24", "bytes32"];
export function encodeClPoolKey(k: ClPoolKey): string {
  return coder.encode(KEY_ENCODE_TYPES, [k.currency0, k.currency1, k.hooks, k.poolManager, k.fee, k.parameters]);
}
/** PoolId = keccak256(abi.encode(PoolKey)) (192-byte preimage, 6 words). */
export function clPoolId(k: ClPoolKey): string {
  return keccak256(encodeClPoolKey(k));
}

async function ethCall(url: string, to: string, data: string, value?: bigint): Promise<string | null> {
  try {
    const tx: Record<string, string> = { to, data };
    if (value && value > 0n) tx.value = "0x" + value.toString(16);
    return await rpcCall<string>(url, "eth_call", [tx, "latest"], CALL_TIMEOUT_MS);
  } catch (e) { swallow(e, "lp-v4.ts:ethCall"); return null; }
}
function hasCode(code: string | null, selector: string): boolean {
  return typeof code === "string" && code.length > 2 && code.toLowerCase().includes(selector.slice(2));
}
const cleanAddr = (hex: string): string => "0x" + hex.slice(-40).toLowerCase();

/** Live-verify every Infinity CL contract identity and getter before any step. */
export async function verifyInfinityDeployment(
  readUrl: string, dex: DexDeployment
): Promise<ClVerification> {
  const [pmCode, cpmCode, quoterCode] = await Promise.all([
    rpcCall<string>(readUrl, "eth_getCode", [dex.factory, "latest"], CALL_TIMEOUT_MS).catch(() => null),
    rpcCall<string>(readUrl, "eth_getCode", [dex.spender!, "latest"], CALL_TIMEOUT_MS).catch(() => null),
    rpcCall<string>(readUrl, "eth_getCode", [dex.quoter!, "latest"], CALL_TIMEOUT_MS).catch(() => null),
  ]);
  if (!hasCode(pmCode, SELECTORS.poolIdToPoolKey) || !hasCode(pmCode, SELECTORS.getSlot0)) {
    throw new Error(`CLPoolManager ${dex.factory} missing poolIdToPoolKey/getSlot0 bytecode`);
  }
  if (!hasCode(cpmCode, SELECTORS.initializePool) || !hasCode(cpmCode, SELECTORS.modifyLiquidities) ||
      !hasCode(cpmCode, SELECTORS.clPoolManager) || !hasCode(cpmCode, SELECTORS.permit2)) {
    throw new Error(`CLPositionManager ${dex.spender} missing initializePool/modifyLiquidities/clPoolManager/permit2 bytecode`);
  }
  if (!hasCode(quoterCode, SELECTORS.quoterPoolManager)) {
    throw new Error(`CLQuoter ${dex.quoter} missing poolManager bytecode`);
  }
  const [cpmPm, quoterPm, pmVault, permit2, weth9] = await Promise.all([
    ethCall(readUrl, dex.spender!, CPM.encodeFunctionData("clPoolManager")),
    ethCall(readUrl, dex.quoter!, QUOTER.encodeFunctionData("poolManager")),
    ethCall(readUrl, dex.factory, PM.encodeFunctionData("vault")),
    ethCall(readUrl, dex.spender!, CPM.encodeFunctionData("permit2")),
    ethCall(readUrl, dex.spender!, CPM.encodeFunctionData("WETH9")),
  ]);
  if (!cpmPm || cleanAddr(cpmPm) !== dex.factory.toLowerCase()) {
    throw new Error("CLPositionManager.clPoolManager() does not match the PoolManager");
  }
  if (!quoterPm || cleanAddr(quoterPm) !== dex.factory.toLowerCase()) {
    throw new Error("CLQuoter.poolManager() does not match the PoolManager");
  }
  if (!pmVault || !dex.vault || cleanAddr(pmVault) !== dex.vault.toLowerCase()) {
    throw new Error("CLPoolManager.vault() does not match the verified Vault");
  }
  if (!permit2 || cleanAddr(permit2) === ZeroAddress) throw new Error("CLPositionManager.permit2() is zero");
  if (!weth9 || cleanAddr(weth9) !== dex.wrappedNative.toLowerCase()) {
    throw new Error("CLPositionManager.WETH9() does not match the chain's wrapped native");
  }
  const nextRaw = await ethCall(readUrl, dex.spender!, CPM.encodeFunctionData("nextTokenId"));
  return {
    permit2: cleanAddr(permit2),
    weth9: cleanAddr(weth9),
    vault: cleanAddr(pmVault),
    nextTokenId: nextRaw ? BigInt(nextRaw) : 0n,
  };
}

/** Resolve and PROVE an existing CL pool from its poolId via the PoolManager. */
export async function readClPool(
  readUrl: string, dex: DexDeployment, poolId: string, source: string
): Promise<ClPoolInfo | null> {
  if (!/^0x[0-9a-f]{64}$/i.test(poolId)) return null;
  const [keyRaw, slotRaw, liqRaw] = await Promise.all([
    ethCall(readUrl, dex.factory, PM.encodeFunctionData("poolIdToPoolKey", [poolId])),
    ethCall(readUrl, dex.factory, PM.encodeFunctionData("getSlot0", [poolId])),
    ethCall(readUrl, dex.factory, PM.encodeFunctionData("getLiquidity", [poolId])),
  ]);
  if (!keyRaw || !slotRaw || !liqRaw) return null;
  try {
    const [c0, c1, hooks, pm, fee, parameters] = PM.decodeFunctionResult("poolIdToPoolKey", keyRaw);
    const { tickSpacing, hooksRegistration } = decodeClParameters(parameters);
    const key: ClPoolKey = {
      currency0: c0.toLowerCase(), currency1: c1.toLowerCase(), hooks: hooks.toLowerCase(),
      poolManager: pm.toLowerCase(), fee: Number(fee), tickSpacing, hooksRegistration, parameters,
    };
    if (key.poolManager !== dex.factory.toLowerCase()) return null;
    if (key.currency0 >= key.currency1) return null;
    if (clPoolId(key).toLowerCase() !== poolId.toLowerCase()) return null; // proof
    const slot = PM.decodeFunctionResult("getSlot0", slotRaw);
    const sqrtPriceX96 = BigInt(slot[0]);
    if (sqrtPriceX96 <= 0n) return null; // not initialized
    return {
      key, poolId: poolId.toLowerCase(), sqrtPriceX96,
      tick: Number(slot[1]), lpFee: Number(slot[3]),
      liquidity: BigInt(liqRaw), source,
    };
  } catch (e) { swallow(e, "lp-v4.ts:readClPool"); return null; }
}

/** Bounded, address-scoped log reader for CL pool creation events.
 *  Individual failed pages are reported as partial coverage, never as "no pools". */
async function readBoundedLogs(
  urls: string[], address: string, topic: string, head: number, scanBlocks: number
): Promise<{ logs: any[]; partial: boolean }> {
  const page = 2000;
  const wanted = Math.max(0, Math.min(scanBlocks, 25 * page));
  const from = Math.max(0, head - wanted + 1);
  const truncated = head - from + 1 < wanted;
  const out: any[] = [];
  let failed = 0;
  for (let start = from; start <= head; start += page) {
    const end = Math.min(head, start + page - 1);
    let logs: any[] | null = null;
    for (const url of urls.slice(0, 4)) {
      try {
        logs = await rpcCall<any[]>(url, "eth_getLogs", [{
          address, fromBlock: `0x${start.toString(16)}`,
          toBlock: `0x${end.toString(16)}`, topics: [topic],
        }], CALL_TIMEOUT_MS);
        break;
      } catch (e) { swallow(e, "lp-v4.ts:readBoundedLogs"); /* next endpoint */ }
    }
    if (!logs) { failed++; continue; }
    out.push(...logs);
  }
  return { logs: out, partial: failed > 0 || truncated };
}

/** Discover CL pools quoting `token` from Flap's CL event and CLPoolManager.Initialize. */
export async function discoverClPools(
  chainKey: string, urls: string[], token: string, dex: DexDeployment,
  scanBlocks = 50_000
): Promise<{ pools: ClPoolInfo[]; notes: string[]; partial: boolean }> {
  const notes: string[] = [];
  if (!urls.length) return { pools: [], notes: ["no RPC configured"], partial: true };
  const headRaw = await rpcCall<string>(urls[0], "eth_blockNumber", [], CALL_TIMEOUT_MS).catch(() => null);
  if (!headRaw) return { pools: [], notes: ["could not read chain head"], partial: true };
  const head = Number(BigInt(headRaw));
  const target = token.toLowerCase();
  const poolIds: Array<{ id: string; source: string }> = [];
  let partial = false;

  const flap = await readBoundedLogs(urls, FLAP_CURVE_PORTAL, FLAP_CL_POOL_CREATED_TOPIC, head, scanBlocks);
  if (flap.partial) { partial = true; notes.push("Flap CL migration log scan partial"); }
  for (const l of flap.logs) {
    try {
      const a = FLAP_CL_IFACE.decodeEventLog("FlapTokenCLPoolCreated", l.data, l.topics.slice(1));
      if (a.token.toLowerCase() === target) poolIds.push({ id: a.poolId.toLowerCase(), source: "flap-cl-migration" });
    } catch (e) { swallow(e, "lp-v4.ts:discoverClPools");}
  }

  const init = await readBoundedLogs(urls, dex.factory, PM.getEvent("Initialize")!.topicHash, head, scanBlocks);
  if (init.partial) { partial = true; notes.push("CLPoolManager.Initialize log scan partial"); }
  for (const l of init.logs) {
    try {
      // Initialize(bytes32 indexed id, address indexed currency0,
      //            address indexed currency1, address hooks, uint24 fee,
      //            bytes32 parameters, uint160 sqrtPriceX96, int24 tick)
      const id = l.topics[1]?.toLowerCase();
      const c0 = l.topics[2] ? "0x" + l.topics[2].slice(-40).toLowerCase() : "";
      const c1 = l.topics[3] ? "0x" + l.topics[3].slice(-40).toLowerCase() : "";
      if (c0 === target || c1 === target) poolIds.push({ id, source: "cl-manager-initialize" });
    } catch (e) { swallow(e, "lp-v4.ts:discoverClPools");}
  }

  const seen = new Set<string>();
  const pools: ClPoolInfo[] = [];
  for (const p of poolIds) {
    if (!/^0x[0-9a-f]{64}$/i.test(p.id) || seen.has(p.id)) continue;
    seen.add(p.id);
    const info = await readClPool(urls[0], dex, p.id, p.source);
    if (info) pools.push(info);
  }
  pools.sort((a, b) => (b.liquidity > a.liquidity ? 1 : b.liquidity < a.liquidity ? -1 : 0));
  return { pools, notes, partial };
}

// ── CL tick / liquidity math (exact integer, Q64.96) ──────────────────────────

const Q96 = 1n << 96n;
const Q128 = 1n << 128n;
const Q256 = 1n << 256n;
const TWO256 = 1n << 256n;

function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("sqrt of negative");
  let x = n, y = (x + 1n) >> 1n;
  while (y < x) { x = y; y = (x + n / x) >> 1n; }
  return x;
}

/** Q256 fixed-point power of 1.0001 (or its inverse), exponentiation by squaring.
 *  Q256 keeps >100 bits of precision even at MIN_TICK, where 1.0001^tick ≈ 3.4e-39. */
function powBaseQ256(tickAbs: number, inverse: boolean): bigint {
  const base = inverse ? (10_000n * Q256) / 10_001n : (10_001n * Q256) / 10_000n;
  let result = Q256, b = base, e = tickAbs;
  while (e > 0) {
    if (e & 1) result = (result * b) >> 256n;
    b = (b * b) >> 256n;
    e >>= 1;
  }
  return result;
}

/** sqrtPriceX96 = floor(sqrt(1.0001^tick) * 2^96), verified against V3/V4 bounds. */
export function sqrtRatioAtTick(tick: number): bigint {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) {
    throw new Error(`CL tick ${tick} outside [${MIN_TICK}, ${MAX_TICK}]`);
  }
  if (tick === 0) return Q96;
  const p = powBaseQ256(Math.abs(tick), tick < 0);
  // p = value * 2^256 -> isqrt(p) = sqrt(value) * 2^128 -> >>32 = Q96.
  return isqrt(p) >> 32n;
}

export function clTickBounds(tickSpacing: number, lower?: number | null, upper?: number | null): {
  tickLower: number; tickUpper: number;
} {
  const min = Math.ceil(MIN_TICK / tickSpacing) * tickSpacing;
  const max = Math.floor(MAX_TICK / tickSpacing) * tickSpacing;
  let tickLower = lower ?? min, tickUpper = upper ?? max;
  if (!Number.isInteger(tickLower) || !Number.isInteger(tickUpper)) {
    throw new Error("CL tick bounds must be integers.");
  }
  if (tickLower % tickSpacing !== 0 || tickUpper % tickSpacing !== 0) {
    throw new Error(`CL tick bounds must be multiples of tickSpacing ${tickSpacing}.`);
  }
  if (tickLower < min || tickUpper > max || tickLower >= tickUpper) {
    throw new Error(`CL tick bounds must satisfy ${min} <= tickLower < tickUpper <= ${max}.`);
  }
  return { tickLower, tickUpper };
}

function liquidityForAmount0(sqrtA: bigint, sqrtB: bigint, amount0: bigint): bigint {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  return amount0 * ((sqrtA * sqrtB) / Q96) / (sqrtB - sqrtA);
}
function liquidityForAmount1(sqrtA: bigint, sqrtB: bigint, amount1: bigint): bigint {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  return (amount1 * Q96) / (sqrtB - sqrtA);
}
export function amount0ForLiquidity(sqrtA: bigint, sqrtB: bigint, L: bigint): bigint {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  return (L * Q96 * (sqrtB - sqrtA)) / (sqrtA * sqrtB);
}
export function amount1ForLiquidity(sqrtA: bigint, sqrtB: bigint, L: bigint): bigint {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  return (L * (sqrtB - sqrtA)) / Q96;
}

/** Exact Uniswap V4 / Infinity `getLiquidityForAmounts` + consumed amounts. */
export function clLiquidityForAmounts(opts: {
  sqrtPriceX96: bigint; tickLower: number; tickUpper: number;
  amount0Desired: bigint; amount1Desired: bigint;
}): { liquidity: bigint; amount0: bigint; amount1: bigint } {
  const sqrtP = opts.sqrtPriceX96;
  const sqrtA = sqrtRatioAtTick(opts.tickLower);
  const sqrtB = sqrtRatioAtTick(opts.tickUpper);
  let L: bigint;
  if (sqrtP <= sqrtA) L = liquidityForAmount0(sqrtA, sqrtB, opts.amount0Desired);
  else if (sqrtP < sqrtB) {
    L = liquidityForAmount0(sqrtP, sqrtB, opts.amount0Desired) <
      liquidityForAmount1(sqrtA, sqrtP, opts.amount1Desired)
      ? liquidityForAmount0(sqrtP, sqrtB, opts.amount0Desired)
      : liquidityForAmount1(sqrtA, sqrtP, opts.amount1Desired);
  } else L = liquidityForAmount1(sqrtA, sqrtB, opts.amount1Desired);
  // Uniswap V3/V4 getAmountsForLiquidity at the CURRENT price:
  // token0 is only needed from max(sqrtP, sqrtA) up to sqrtB;
  // token1 is only needed from sqrtA up to min(sqrtP, sqrtB).
  let amount0: bigint, amount1: bigint;
  if (sqrtP <= sqrtA) {
    amount0 = amount0ForLiquidity(sqrtA, sqrtB, L);
    amount1 = 0n;
  } else if (sqrtP < sqrtB) {
    amount0 = amount0ForLiquidity(sqrtP, sqrtB, L);
    amount1 = amount1ForLiquidity(sqrtA, sqrtP, L);
  } else {
    amount0 = 0n;
    amount1 = amount1ForLiquidity(sqrtA, sqrtB, L);
  }
  return { liquidity: L, amount0, amount1 };
}

// ── Calldata encoding (live-verified SDK ActionsPlanner encodings) ──────────────

const MINT_POSITION_TUPLE =
  `(${POOL_KEY_TUPLE} poolKey,int24 tickLower,int24 tickUpper,uint128 liquidity,uint128 amount0Max,uint128 amount1Max,address owner,bytes hookData)`;

export interface ClMintPlan {
  key: ClPoolKey;
  tickLower: number;
  tickUpper: number;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  amount0: bigint;
  amount1: bigint;
  /** Permit2/ERC20 approvals required (zero-address native needs msg.value instead). */
  approvals: Array<{ token: string; spender: string; permit2: string; amount: bigint }>;
  /** Native value to attach when currency0 == address(0). */
  value: bigint;
}

export function buildClInitializeCalldata(key: ClPoolKey, sqrtPriceX96: bigint): string {
  return CPM.encodeFunctionData("initializePool", [key, sqrtPriceX96]);
}

/** CL_MINT_POSITION (0x02) + SETTLE_PAIR (0x0d) [+ SWEEP (0x14) for native currency0]. */
export function buildClMintCalldata(plan: ClMintPlan, recipient: string, deadline: bigint): string {
  const native0 = plan.key.currency0 === ZeroAddress;
  const actions = "0x02" + "0d" + (native0 ? "14" : "");
  const params = [
    coder.encode([MINT_POSITION_TUPLE], [{
      poolKey: {
        currency0: plan.key.currency0, currency1: plan.key.currency1,
        hooks: plan.key.hooks, poolManager: plan.key.poolManager,
        fee: plan.key.fee, parameters: plan.key.parameters,
      },
      tickLower: plan.tickLower, tickUpper: plan.tickUpper,
      liquidity: plan.liquidity,
      amount0Max: plan.amount0, amount1Max: plan.amount1,
      owner: recipient, hookData: "0x",
    }]),
    coder.encode(["address", "address"], [plan.key.currency0, plan.key.currency1]),
  ];
  if (native0) params.push(coder.encode(["address", "address"], [ZeroAddress, recipient]));
  const payload = coder.encode(["bytes", "bytes[]"], [actions, params]);
  return CPM.encodeFunctionData("modifyLiquidities", [payload, deadline]);
}

export function buildClMulticall(calls: string[]): string {
  if (calls.length === 1) return calls[0];
  return CPM.encodeFunctionData("multicall", [calls]);
}

export const CL_ABIS = { PM, CPM, QUOTER, PERMIT2, ERC20 };
export { TWO256 };
