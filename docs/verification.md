# Verification scripts

[← Back to the README](../README.md)

---

All test harnesses live on the `test` branch, not on `main`: the `node:test`
suite in `tests/` (chain resolution, RBF fee math and the `--hot` option
specs) and the larger latency/fire harnesses in `scripts/verify`:

    git checkout test
    npm run build
    node --test tests/*.test.js
    cd scripts/verify && ./run-all.sh

`tests/rbf.test.js` runs a mock JSON-RPC server and asserts that a replacement
uses the same nonce, the last-ten tip average, a cap of `max(1.1×old, 2×baseFee
+ tip)`, and that no replacement is sent once the nonce is consumed. The hot
tests cover multi-chain keys and multi-target rank specs. The `test` branch is
maintained separately and may lag `main`; a test for a newer feature fails
there until that branch is synced.

`.github/workflows/ci.yml` runs `npm ci`, `npm run build` and
`npm audit --omit=dev` on every push to `main` and every pull request, on Node
20 and 22, so a build break or a reintroduced vulnerable dependency fails CI.

Each script prints its own PASS/FAIL; `run.js` is the mock JSON-RPC server and
the fire-path harness. Three latency probes sit outside
the default run because they print timings rather than verdicts and need a real
endpoint: `t0-cost.js`, `rpc-floor.js`, `cold-start.js` (all take `MEASURE_RPC`).

Keep the harnesses on `test` and the shipping code on `main`; do not merge
`test` into `main` just to restore the folder.

