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
