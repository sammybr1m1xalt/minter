# Fungible tokens (`--tokens-hot`, `--token-buy`)

Two layers, deliberately separate:

1. **Layer 1 — on-chain discovery (`--tokens-hot`)**, read-only, no API key.
2. **Layer 2 — swap execution (`--token-buy`)**, OpenSea swap quote, simulated before signing.

## Layer 1: `--tokens-hot`

```bash
npm start -- --tokens-hot --window 15m --chain ethereum
npm start -- --tokens-hot --window 1h --chain base,ethereum --top 20
```

Uses the same bounded, chunked `eth_getLogs` engine as `--hot`, with three on-chain signals:

- **ERC-20 `Transfer(address,address,uint256)` from the zero address** — same topic0 as ERC-721 `Transfer`, so logs with 4 topics are ignored; `topic2` is the buyer. Ranking is by **distinct buyers**, then transfers.
- **Uniswap V2 `PairCreated`** and **Uniswap V3 `PoolCreated`** — token addresses plus the pool, giving an early signal for tokens with fresh liquidity.

Known currencies and shared infrastructure are excluded with the same sentinels as the site scanner. The top rows are screened through a single Multicall3 `aggregate3` call per token, fanned out to all endpoints (highest block wins; `rpc:x/y answered` and `rpc-disagreement` are reported). `name()`, `symbol()`, `decimals()`, `totalSupply()`, `owner()` and pool `getReserves()` / `liquidity()` are read; any unreadable field stays `unknown`. A separate `eth_getCode` flags well-known capability selectors (`warn:mint-selector`, `warn:blacklist-selector`, `warn:owner-only-fee-selector`, …).

**Flags are observations, not safety verdicts.** A token can still be a honeypot or have a removable tax. `--tokens-hot` never signs or broadcasts.

Flags: `--window` (default `15m`; `5m`/`15m`/`30m`/`1h`/`4h`/`6h`/`12h`), `--chain` (repeatable, comma- or space-separated), `--top` (default `10`), `--rpc` (repeatable). Unreadable block timestamps, over-cap windows or dead log pages are reported as `UNKNOWN` / `partial`, never as an empty "no tokens" verdict.

## Layer 2: `--token-buy`

```bash
npm start -- --token-buy 0x… --amount 0.01 --chain ethereum --dry-run
npm start -- --token-buy 0x… --amount 0.01 --chain base --slippage-bps 50 \
  --min-out 950000000000000000000 --max-price 0.02 --yes --rbf
```

Requires an explicit `--chain` (never guessed), a positive `--amount`, and a usable OpenSea API key. Checks `/api/v2/chains` for `supports_swaps` on that chain at runtime — BNB, for example, is not in OpenSea's token-swap chain list.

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
