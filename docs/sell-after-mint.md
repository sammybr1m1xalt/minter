# Sell-after-mint

[← Back to the README](../README.md)

---

Optional, offered at step 15b (and at the equivalent point of the universal
mint path, for a plain contract with no OpenSea phases). After a successful
mint, the tool sells the minted tokens into the best OpenSea offer automatically.
It needs a resolvable collection slug and an OpenSea API key; without either,
the option is shown as unavailable rather than silently skipped. The universal
path waits for a receipt before selling whenever this option is enabled, so a
broadcast that later reverts is never sold against.

**The design, and why it's shaped that way:**

- **The plan is made before the mint, and reads no offers.** An offer book read
  now is stale by T-0. Only the gas cost is quoted, for all three gas modes, and
  a per-token cost floor is shown: `mint unit price + estimated sell gas`.
- **Offers are re-read after the mint, per wallet, before every single token.**
- **A sale never happens below cost.** Net proceeds per token must exceed the
  cost floor, or the token is skipped. The guard is applied twice — once on the
  listing order and again on the full fulfillment order.
- **Wallets are sold sequentially, in order.** Parallel wallets race into the
  same criteria offer; `remaining_quantity` means one fills and the others revert.
- **A failed mint sells nothing.** No sale and no token approval is sent for a
  wallet whose mint did not succeed.
- **A failed approval stops the sale.** The fulfillment pulls the NFT through
  the order's own conduit, so the approval target is resolved first and the sale
  is skipped if it cannot be — broadcasting anyway can only revert and burn gas.
- **A book that could not be read is not an empty book.** A 401, a 5xx or a
  timed-out offer read is reported as a read failure; only a successful read with
  no rows reads as "no offer clears the cost floor".
- **The full fulfillment order sets the net, for every entrypoint.**
  `fulfillOrder` names one order (`order`), the `match*` entrypoints name a list
  (`orders`); both are read, so the authoritative net re-derivation and the
  conduit lookup work for a single-order sale too.

Gas modes are rational multipliers of the live base fee and tip:
`slow` = 1.1×base + 1×tip, `fast` = 1.5×base + 2×tip, `ultra` = 2×base + 4×tip.

**Not yet verified live:** the broadcast path. Selling needs a funded wallet
holding a freshly minted token with a live offer, so the sign-and-send leg has
never run against the real chain. Everything up to and including the encoded
transaction is verified against the live API, and the decision logic
(offer ranking, cost guard, approval gate, conduit resolution, receipt verdict)
is exercised against a scripted chain and API.

---
