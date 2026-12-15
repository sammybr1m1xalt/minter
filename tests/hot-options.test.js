const test = require("node:test");
const assert = require("node:assert/strict");
const { parseHotArgs } = require("../dist/hot-cli.js");

test("--wallets and --rbf are parsed for the hot path", () => {
  const o = parseHotArgs([
    "--chain", "bnb,ethereum",
    "--target", "1,3",
    "--wallets", "1,3",
    "--rbf",
    "--yes",
  ]);
  assert.deepEqual(o.chains, ["bnb", "ethereum"]);
  assert.equal(o.target, "1,3");
  assert.equal(o.wallets, "1,3");
  assert.equal(o.rbf, true);
  assert.equal(o.yes, true);
});

test("--wallets also accepts -w and is null by default", () => {
  assert.equal(parseHotArgs(["-w", "all"]).wallets, "all");
  assert.equal(parseHotArgs([]).wallets, null);
  assert.equal(parseHotArgs([]).rbf, null);
});

test("a missing --wallets value is refused", () => {
  assert.throws(() => parseHotArgs(["--wallets"]), /requires a value/);
  assert.throws(() => parseHotArgs(["-w"]), /requires a value/);
});
