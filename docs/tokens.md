# Fungible tokens (`--tokens-hot`, `--token-buy`)

Two layers, with a safe handoff between them:

1. **Layer 1 — on-chain discovery (`--tokens-hot`)**, read-only until you pick a target and confirm a buy (use `--no-buy` to keep it strictly read-only).
2. **Layer 2 — swap execution (`--token-buy`)**, OpenSea swap quote, simulated before signing.

## Layer 1: `--tokens-hot` (discovery → wallet choice → dossier → buy)

```bash
npm start -- --tokens-hot --window 15m --chain ethereum
npm start -- --tokens-hot --no-buy --window 1h --chain base,ethereum --top 20
npm start -- --tokens-hot --window 15m --chain bnb --target 1 --wallets 2 --yes --dry-run
```

Uses the same bounded, chunked `eth_getLogs` engine as `--hot`, with three on-chain signals:

- **ERC-20 `Transfer(address,address,uint256)` from the zero address** — same topic0 as ERC-721 `Transfer`, so logs with 4 topics are ignored; `topic2` is the buyer. Ranking is by **distinct buyers**, then transfers.
- **Uniswap V2 `PairCreated`** and **Uniswap V3 `PoolCreated`** — token addresses plus the pool, giving an early signal for tokens with fresh liquidity.

Known currencies and shared infrastructure are excluded with the same sentinels as the site scanner, plus `ROUTINE_MINT_CURRENCIES` (`src/token-hot.ts`) — verified mainnet stablecoins (USDC, USDT, USDS, DAI, FDUSD, BUSD) whose constant zero-address mint/burn activity would otherwise dominate Ethereum rankings. Exclusion applies to discovery only; you can still `--token-buy` or `--lp-inspect` any of them directly. The top rows are screened through a single Multicall3 `aggregate3` call per token, fanned out to all endpoints (highest block wins; `rpc:x/y answered` and `rpc-disagreement` are reported). `name()`, `symbol()`, `decimals()`, `totalSupply()`, `owner()` and pool `getReserves()` / `liquidity()` are read; any unreadable field stays `unknown`. A separate `eth_getCode` flags well-known capability selectors (`warn:mint-selector`, `warn:blacklist-selector`, `warn:owner-only-fee-selector`, …).

**Log coverage (`src/log-caps.ts`, also used by `--hot` and `--volume-sweep`):** public RPCs vary wildly — Alchemy's free tier caps unaddressed `eth_getLogs` at **10 blocks**, Cloudflare at 800 but silently returns `[]` for unaddressed `Transfer` queries, publicnode refuses any query without an `address`, and other public endpoints rate-limit or lag a few blocks. A fixed 2000-block page used to let one empty answer masquerade as "no ERC-20 activity found" on Ethereum. Each scan now:

- probes gently in two stages: a small 10-block unaddressed witness query on every endpoint (clamped to that endpoint's own `eth_blockNumber`, with one retry on a transient refusal), then one larger page only on endpoints that passed, to learn their real cap;
- **never deletes a working endpoint** because a wide query hit a quota or a lagging head — a failed escalation only limits that endpoint's page size; endpoints that answer empty while another sees logs on the identical range are **demoted to last fallback**, and their `[]` is never accepted as page coverage;
- **partitions the window across endpoints by their own caps** (`planLogSlices`): a 10-block-rate-limited Alchemy key can no longer throttle a 2000-block-capable public RPC on the same chain (e.g. Robinhood 15m = 4 × 2000-block pages, not 750 × 10-block pages), with one bounded retry for transient rate limits/timeouts.

The page count and size are printed (`4 × 2000-block pages`). Windows that cannot be covered within 150 pages, or chains where every RPC refuses unaddressed logs, are reported as `UNKNOWN` with the endpoint reasons — never as an empty result.

**Address-scoped factory fallback (`--tokens-hot` on BNB / Base):** live probing of 15 public BNB RPCs showed that **none** serve unaddressed `eth_getLogs` (BNB's official dataseed nodes all answer `limit exceeded`, publicnode requires an `address`, others rate-limit anonymous traffic). When no RPC accepts unaddressed logs, `--tokens-hot` falls back to `PairCreated`/`PoolCreated` logs scoped to the verified DEX factories from `src/lp-dexes.ts` (plus live-verified Uni V3 factory where deployed), then recovers `Transfer`-from-zero buyer counts for the top discovered tokens with **address-scoped** queries on those same nodes. The output explicitly says `factory-only` — discovery is limited to tokens that just got a verified DEX pool, not every token minting on chain. Setting `RPC_URL_<CHAIN>` to a key that allows unaddressed `eth_getLogs` restores the full signal (and `--hot` NFT discovery on BNB requires such a key, or `ETHERSCAN_API_KEY` for its Etherscan V2 fallback).

**Base B20 (official native token standard):** B20 is Base's ERC-20-compatible precompile standard for RWA / stablecoins, created via the singleton `B20Factory` (`0xB20f000000000000000000000000000000000000`, live since Cobalt on 2026-09-30). Because B20 emits standard ERC-20 `Transfer` events, its mints and transfers are parsed by `--tokens-hot` and `--volume-sweep`; additionally `--tokens-hot` on Base watches `B20Created(address indexed token, B20Variant indexed variant, string name, string symbol, uint8 decimals, bytes variantEventParams)` directly on the factory and prints a dedicated **B20 creations** table (ASSET / STABLECOIN variant, name, symbol, decimals, block). Base's deterministic B20 address prefix contains a 16-zero nibble run, so `cleanToken` bypasses `isJunkAddress` for addresses coming from verified factory logs. `--classify <ca> --chain base` confirms B20 via `B20Factory.isB20()`, explains the `0xef` precompile code marker (not an EOA), and reads `pausedFeatures()` (explicitly warning when `TRANSFER` is paused) plus `supplyCap()`. Note this is distinct from the informal "B20" alias for BEP-20 on BNB Chain.

**Flags are observations, not safety verdicts.** A token can still be a honeypot or have a removable tax. Nothing is signed until you pick a target, choose a wallet, and confirm the broadcast.

Discovery flags: `--window` (default `15m`; `5m`/`15m`/`30m`/`1h`/`4h`/`6h`/`12h`), `--chain` (repeatable, comma- or space-separated), `--top` (default `10`), `--rpc` (repeatable), `--no-enrich` (skip OpenSea), `--no-buy` / `--read-only` (scan only; never load a wallet). Unreadable block timestamps, over-cap windows or dead log pages are reported as `UNKNOWN` / `partial`, never as an empty "no tokens" verdict.

**Richer enrichment (`src/token-hot.ts:enrichHotToken`):** each top row now adds **on-chain swap count and approximate USD volume** from its discovered pools' `Swap` logs over the scan window (bounded, 4-word V2 / signed V3 decoding), plus OpenSea market data when a key is available (auto-managed key pool if `.env` has none): `usd_price`, `market_cap_usd`, `volume_24h`, `liquidity`, `liquidity/mcap`, `1h price change`, `status`, `is_verified`, `holders_count`, multi-window volumes and last 1m candle drop. Any unreadable datum prints `unknown` — never a fabricated zero.

## Interactive ape flow (`--tokens-hot` / `--tokens-ape`)

```bash
npm start -- --tokens-hot --window 15m --chain bnb,ethereum --top 10 --max-price-impact 5
npm start -- --tokens-ape --window 15m --chain bnb,ethereum --top 10 --max-price-impact 5
```

`--tokens-ape` is an alias of the same interactive flow (`src/token-ape.ts:runTokenApePicks`). Like `--hot` for NFTs, `--tokens-hot` does **not** stop at a read-only table in an interactive terminal:

1. Runs the enriched scan and prints a numbered multi-chain table with distinct buyers, market cap, 24h volume, `liquidity/mcap` and OpenSea `status` (plus `[warn]` on dangerous capability selectors).
2. Asks which rank(s) to ape (`1,3` or `1-3`; max 3 per run). Headless runs pass `--target <rank>`; without it they stay read-only.
3. **Loads wallets through the wizard's own loader** (`src/wallet-pick.ts:promptWalletChoice` → `promptWalletPassphrase()` + `loadEnvKeys()`), so an encrypted `wallets.json` asks for its passphrase once and keys from `.env` or a pasted session work identically. Prints a numbered wallet list and asks **which wallet(s) should buy** (`1` = first wallet, `1,3`, `all`; strict on invalid choices). Multiple wallets are assigned round-robin to picks. Headless/flag runs use `--wallets <spec>` (shared selector: `all`, `N`, `1,3,4`).
4. Prints a **per-token dossier** and the chosen sending wallet: on-chain supply, owner, capability flags, discovered pools and swap volume; OpenSea price, mcap/FDV, liquidity, multi-window volumes, verified/status/holders; **1m OHLCV candles** for the last 30 minutes with 30m change (`src/token-profit.ts:fetchTokenOhlcv`); and the `--lp-inspect <pool>` command to dig deeper.
5. Refuses tokens with OpenSea `WARNING`/`SPAM`/`LOW_LIQUIDITY` status or `warn:*` capability selectors before any buy is prepared.
6. Asks the amount to spend **in that token's own chain native gas token** (ETH / BNB / USDC on Arc), then calls `--token-buy --dry-run` first with the chosen `--wallets` index, `--max-price-impact` and optional `--rbf`. Only after an explicit confirmation (or `--yes` for scripted runs) does it call `--token-buy --yes` — all Phase 2 quote/calldata/simulation gates and the Phase 3 risk gate remain active.

OHLCV and OpenSea market data are **indexed and can lag**; P&L comes from the live quote's own USD totals. Fresh, thin-liquidity tokens carry high price impact, sandwiching and rug risk. The same flow is available from the wizard's fungible-token menu.

## Layer 2: `--token-buy`

```bash
npm start -- --token-buy 0x… --amount 0.01 --chain ethereum --dry-run
npm start -- --token-buy 0x… --amount 0.01 --chain base --slippage-bps 50 \
  --min-out 950000000000000000000 --max-price 0.02 --yes --rbf
```

Requires an explicit `--chain` (never guessed) and a positive `--amount`. Loads wallets via the wizard's loader and prompts which wallet should sign in an interactive terminal (`--wallets <spec>` selects headlessly; encrypted `wallets.json` asks for its passphrase once).

**Swap backend (`src/token-buy.ts`, `src/pool-discover.ts`, `src/dex-quote.ts`):** prefers OpenSea's `/api/v2/swap/quote` when `/api/v2/chains` reports `supports_swaps`. OpenSea does **not** support token swaps on BNB, so on BNB it discovers and verifies the token's live pool on-chain — no OpenSea key needed for the quote:

- **Pool discovery (`src/pool-discover.ts`)** reads authoritative sources: Flap's Bonding Curve Portal `getTokenV8Safe(token)` (status, pool, buy/sell tax bps), Flap's Pool Launch Portal `getLaunchToken(token)`, a token's own `mainPool()`, plus verified factory getters (`PancakeSwap V2 getPair`, `PancakeSwap V3 getPool` across factory-enabled fee tiers, and live-verified Uni V3). Every candidate is proven by reading `token0()`, `token1()`, `factory()`, `fee()`/`getReserves()` and depth, ranked by depth. Nothing is trusted from a name or label.
- **V2 quotes**: verifies `router.factory()` and `router.WETH()` against the *discovered* pool's factory and quote at runtime, cross-checks `getAmountsOut` against the pair's constant-product math (0.25% fee, >2% disagreement refuses), and builds `swapExactETHForTokens` with `minOut` bound as a 32-byte ABI word. Works for Flap.sh V2 tax tokens (1–10% buy tax is reported from the portal) as well as ordinary V2 pairs.
- **V3 quotes**: live-verified PancakeSwap V3 SmartRouter (`0x13f4EA83…Dd4`, `factory()`/`WETH9()` checked at runtime) + QuoterV2 (`0xB048Bbc1…`). Quotes `exactInputSingle` at the discovered pool's factory-enabled fee tier (100/500/2500/10000 pips), binds `amountOutMinimum` as a 32-byte word, and estimates price impact from a scaled live micro-quote rather than hand-derived tick math.
- **Every quote** goes through the full existing gate chain: `minOut` calldata word, slippage floor, `--min-out`, `--max-price`, `simulateTx`, gas/balance checks, blast + RBF receipt polling, and the Phase 3 `--max-price-impact` gate. Chains with neither OpenSea swaps nor any verified pool/router are refused.

**V4 / CL and other caveats:** Uniswap V4 and PancakeSwap Infinity CL use singleton `PoolManager`s and require a full `PoolKey` (currency0/1, hooks, fee, parameters) plus a verified Universal Router; Flap's `FlapTokenCLPoolCreated` only exposes a `poolId` hash, so a bare token CA is not enough to reconstruct a safe swap. These are detected and **refused honestly** (never guessed). Only direct native-quoted single-hop V2/V3 pools are routed (no multi-hop or non-native quote pairs). A swap that reverts in simulation is refused before signing; BNB nodes check `eth_call` `value` against the sender's balance, so an unfunded wallet fails simulation before the balance check. Phase 3 USD profit gates and `--auto-sell` still need an OpenSea key for market data / sell quotes — without one they refuse or skip honestly rather than guessing prices.

Requests `GET /api/v2/swap/quote` with `single_transaction_only=true`, then applies independent safety gates **before** signing:

- exactly one executable EVM transaction, with a valid router `to`, hex `data`, native `value` and `gas_limit`;
- final route must end at the requested token;
- `min_to_quantity` is required and must be at least `to_quantity × (10000 − slippage_bps) / 10000`;
- the 32-byte ABI word of `min_to_quantity` must appear in the calldata — a provider-reported minimum that is not actually bound in calldata is refused;
- `--min-out` (token base units) and `--max-price` caps are enforced;
- `simulateTx` (`eth_call`) must succeed; an indeterminate result refuses;
- native balance must cover amount + gas; `autoGasBounded` and the quote's `gas_limit` are combined by taking the larger.

`--dry-run` prints the quote and all gate results without signing. After confirmation (`--yes` or interactive prompt), the signed transaction is blasted to the chain's RPCs and its receipt polled with the shared RBF monitor (`--rbf`), reporting `PENDING`/`TIMEOUT` with the hash so a failed poll never triggers a blind double-send.

**Caveats:** swap quotes expire (`refresh_after_ms`); hidden transfer taxes, honeypots, LP pulls and sandwiching are not eliminated by on-chain screening. Start with `--dry-run` and small amounts.

## Phase 3: profit gate and auto-exit

```bash
npm start -- --token-buy 0x… --amount 0.01 --chain ethereum --dry-run \
  --min-profit-usd 0.05 --min-roi 5 --max-price-impact 1 \
  --min-liquidity-usd 20000 --min-volume-usd 5000 --require-verified \
  --max-candle-drop 10 --auto-sell --target-roi 3
```

**Pre-buy gate (`--min-profit-usd`, `--min-roi`, `--max-price-impact`, `--min-liquidity-usd`, `--min-volume-usd`, `--require-verified`, `--max-candle-drop`):**

- P&L uses the swap quote's own same-instant USD figures (`total_cost_usd` = tokens received, `total_price_usd` = tokens sent), never a lagging OHLCV close. Market data from `/api/v2/chain/{chain}/token/{address}`, `/liquidity-pools`, `/activity/stats` and `/ohlcv` acts as a **filter** (trend, depth, volume, verification, OpenSea `status`).
- OpenSea's safety `status` (`WARNING`, `SPAM`, `LOW_LIQUIDITY`) is refused by default. Any required datum that cannot be read stays `unknown` and refuses the trade.

**Auto-exit (`--auto-sell`, opt-in only):**

- After the buy receipt lands, reads the **actual ERC-20 amount received** from `Transfer` logs in that receipt — never the quote estimate — and quotes the reverse swap (token → native) through the same single-transaction quote path.
- Approves only the exact amount to the router when allowance is short, confirms the approval, then **re-fetches the reverse quote** (never reuses a pre-approval quote) and re-runs every Phase-2 gate plus simulation.
- Exit profit gate: net native (received minus sell gas) must cover entry cost plus `--target-roi`, otherwise the tokens are held and reported (use `--allow-loss` to sell anyway).
- `PENDING`/`TIMEOUT` prints the hash and never triggers a blind re-buy or second sell.

**Honest limits:** `eth_call` simulation cannot detect hidden sell taxes or honeypots that depend on holding a balance, and public RPC blasts remain exposed to sandwiching. Tight slippage, `--max-price-impact` and private/protected RPC endpoints reduce but do not remove those risks.

## Liquidity provision: read-only inspection (`--lp-inspect`)

```bash
npm start -- --lp-inspect 0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc \
  --chain ethereum --window 1h --position-usd 1000 --price-move 20
npm start -- --lp-inspect 0xabc… on base --window 15m
# Pass a TOKEN CA instead of a pool CA to auto-discover and inspect its pools:
npm start -- --lp-inspect 0xA0b86991c6218b36c1d19d4a2e9eb0ce3606eb48 --chain ethereum --top 3
```

**Read-only** — no wallet is loaded, nothing is signed or broadcast. Detects Uniswap V2-style (`getReserves`) and V3-style (`slot0`/`fee`/`liquidity`) pools; v4 (singleton `PoolManager`, no ERC-20 LP token) and unrecognised contracts are refused as `UNKNOWN`.

**Token CA → pool discovery (`src/lp-find.ts`):** if the address is not a recognised v2/v3 pool, `--lp-inspect` treats it as an ERC-20/BEP-20 CA and finds its pools on-chain (no API key):
- **Factory getters** in one Multicall3 call: `getPair(token, quote)` (V2) and `getPool(token, quote, fee)` (V3) across the live-verified factories in `src/lp-dexes.ts` × wrapped native + known stable probe tokens × enabled fee tiers.
- **Creation logs** (`PairCreated` / `PoolCreated`) with the CA in topic1 **or** topic2, over a bounded block window (`--scan-blocks`, default `50,000`, max `25 × 2000` blocks scanned), catching pools paired with *any* token. Truncation or failed pages are reported as `PARTIAL`, never as a complete history.
- Discovered pools are ranked by an on-chain depth signal (V2 `reserve0×reserve1`, V3 active `liquidity` — **not** USD) and the deepest `--top` (default `3`, max `10`) are inspected serially. If none are found, the command prints `UNKNOWN` and points to `--lp-create`.

How the numbers are produced:

- All pool getters and both tokens' `symbol`/`decimals`/`owner`/`balanceOf(pool)` go through one Multicall3 `aggregate3` call fanned out to the chain's RPCs (highest block wins; `rpc:x/y answered` and `rpc-disagreement` reported).
- USD prices come from OpenSea (`/api/v2/chain/{chain}/token/{address}`) when `OPENSEA_API_KEY` is set. If one side is priced, the other is **implied from the pool's own spot price** and labelled as such (manipulable in thin pools). With neither price, TVL, volume, APR and the risk tier are `unknown` — never zero or fabricated.
- Window volume is read from bounded `Swap` logs (`eth_getLogs`, max 15 pages of 2000 blocks; over-cap windows refuse rather than truncate) and halved from the two-sided token sums as an approximation.
- Fee APR is trailing window volume × fee rate ÷ TVL, annualised. It is noisy and **excludes divergence loss and gas**. V2's 0.30% fee tier is assumed and labelled; V3 reads `fee()`.
- Dangerous token/pool capability selectors (`warn:*`) force `HIGH`; common proxy/admin patterns (`notice:owner-privileges`, `notice:upgrade-selector`, e.g. USDC's proxy) are reported separately without being conflated with a malicious token.

**Full-range scenario:** `--position-usd <n>` and `--price-move <pct>` print divergence (impermanent) loss vs simply holding (`2√r/(1+r) − 1`), expected fee income over the window, and the **break-even pool turnover** needed for fees to cover that loss. Break-even turnover is `|IL| × TVL / feeRate` — independent of position size for a passive full-range position.

**Risk screen (not a yield target):**

| Tier | Criteria | Still exposed to |
|---|---|---|
| `low` | stable-to-stable pair, TVL ≥ $250k, daily turnover ≥ 100%, no `warn:*` flags | depeg, smart-contract failure |
| `medium` | both USD prices known, TVL ≥ $100k, daily turnover ≥ 25%, no `warn:*` flags | directional IL, emission-token dump |
| `high` | thin liquidity / low turnover / `warn:*` capability flags | capped upside, full downside |
| `unknown` | any required price, TVL, volume or fee tier missing | **refuse to rank or provide liquidity** |

**Why LP is not free yield:** a constant-product LP only beats holding when price chops in a range with high volume. In a strong uptrend holding wins (LP sells winners along the way); in a dump cash wins and LP catches the falling knife. Providing liquidity on a token you just sniped is doubling down, not hedging — you cap your upside at fee income while taking full inventory downside, and on a fresh launch you are usually the exit liquidity for insiders. Displayed "APR" on DEX UIs is typically a short trailing fee window and/or emissions paid in a volatile token, net of neither IL nor gas.

**Full-range baseline only:** v3 concentrated positions earn a larger fee share *in range* but suffer larger IL and stop earning entirely once price exits their tick bounds. `--lp-inspect` does not model a specific tick range; it will never present a concentrated-range return as a fact.

## Creating the first pool (`--lp-create`)

```bash
# Always dry-run first
npm start -- --lp-create 0xabc… --chain ethereum --dex uniswap-v3 --fee 0.05 \
  --initial-price 3200 --amount0 0.1 --pair-token 0xC02aaA… --dry-run

# Broadcast (receipt-gated sequence)
npm start -- --lp-create 0xabc… --chain bnb --dex pancakeswap-v2 \
  --initial-price 0.0003 --amount0 1000 --pair-token 0xbb4CdB… --rbf --yes
```

**This is market making, not yield farming.** For an LP-less token there is no
market price: `--initial-price` (amount1 per 1 amount0) **sets the starting
price** via exact integer `sqrtPriceX96` math, and you take the entire
counterparty side until traders arrive. Price too high → arbitrageurs dump into
your pool; too low → insiders buy it cheap. Broadcast requires an explicit
`--initial-price`, `--amount0` or `--amount1`, and `--yes`.

**Custom fee reality:**
- **V2:** fixed 0.30% (`--fee` other than 0.3 is refused).
- **V3:** only factory-enabled tiers — `--fee <pct>` is checked live with
  `feeAmountTickSpacing(fee)`; disabled tiers are refused with the enabled list.
  Arbitrary fees need owner-only `enableFeeAmount`.
- **V4:** refused (singleton `PoolManager`, no ERC-20 LP token).

**Verified deployments** (all addresses checked live on-chain: bytecode,
`createPool`/`createPair`, `mint`/`addLiquidity`, and `spender.factory()` ==
factory):

| Chain | Verified DEXes |
|---|---|
| `ethereum` | `uniswap-v3` (0.01/0.05/0.3/1%), `pancakeswap-v3` (0.01/0.05/0.25/1%), `uniswap-v2` (0.3%) |
| `base` | `pancakeswap-v3`, `uniswap-v2` (factory `0x8909dc15…`, matched to router `factory()`) |
| `bnb` | `pancakeswap-v3`, `pancakeswap-v2` |
| `robinhood` | `pancakeswap-v3` |
| `arc`, `ink`, `soneium`, `longyu` | none recorded — pass `--factory <0x…> --version v2\|v3` plus `--npm` / `--router`; no address is ever invented |

**Gates before anything is signed:** chain-ID checked RPC; factory and
position manager / router bytecode + `factory()` identity; live fee tier; token
decimals/symbol/owner; refusal on dangerous capability selectors (`mint`,
`blacklist`, `pause`, tax selectors) while administrative `owner()` is reported
as a `notice:`; `getPool`/`getPair` existence check (points to `--lp-inspect`);
exact ratio check if both `--amount0` and `--amount1` are supplied.

**Execution** (each step simulated, blasted with opt-in `--rbf`, and polled for
its receipt; `PENDING`/`TIMEOUT` stops with the hash and never blind-retries):
`createPool`/`createPair` → pool address from the creation log → `[v3] initialize`
→ exact `approve` only if allowance is short → `NPM.mint` (full-range tick
bounds by default, `--tick-lower`/`--tick-upper` to narrow) or
`router.addLiquidity`. `--dry-run` simulates `createPool`/`createPair` and prints
the exact plan; later steps can only be simulated after their preceding receipt.

## Thin-liquidity / high-volume sweep (`--volume-sweep`)

```bash
npm start -- --volume-sweep --chain ethereum --window 15m --top 20
npm start -- --volume-sweep --chain base --tokens 0xabc…,0xdef… \
  --max-liquidity-mcap-pct 15 --min-volume-mcap-pct 20 --all-windows
```

**Read-only** — no wallet, no signing. Spots actively traded ERC-20s whose
liquidity is **at most 10–20% of market cap** (thin float) with high volume
across `5m` / `1h` / `4h` / `24h`:

- Candidates come from `--tokens-hot`'s on-chain discovery (`Transfer`-from-zero,
  `PairCreated`, `PoolCreated`), or an explicit `--tokens <addr,…>` list.
- OpenSea provides `stats.market_cap_usd`, `activity/stats?windows=5m,1h,4h,24h`
  and `liquidity-pools` (`max(total_reserve_usd)`). The pure screen
  (`screenVolumeSweep`) computes `liquidity / mcap`, `volume / mcap` per window
  and `24h volume / liquidity` (daily liquidity turnover multiple).
- Flags: `--max-liquidity-mcap-pct` (default `20`), `--min-volume-mcap-pct`
  (default `10`; satisfied by **any** window, or **every** window with
  `--all-windows`), `--min-volume-usd` (24h absolute floor), `--top` (default
  `15`, max `50`), `--chain` (repeatable/comma-separated), `--window` (discovery
  window), `--rpc`. Ranked by `volume/mcap ÷ liquidity/mcap`.
- Missing market cap, reserves or stats stay `unknown` and are skipped, never
  zero or fabricated. An *omitted requested activity window* is the documented
  exception: OpenSea defines it as zero trades in that window.

**What this signal actually is:** thin float with high turnover means high price
impact for buyers, high potential fee APR for LPs, and elevated sandwiching,
oracle-manipulation and rug risk. It is a **screen, not a buy signal** — OpenSea's
indexed volume/mcap/liquidity can lag. Follow up with `--lp-inspect` on the
pool before any trade.
