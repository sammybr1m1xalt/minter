const test = require("node:test");
const assert = require("node:assert/strict");
const { parseHotArgs, resolveHotChains } = require("../dist/hot-cli.js");
const { CHAINS } = require("../dist/chains.js");

test("--chain accepts comma lists, space-separated values and repeats", () => {
  assert.deepEqual(parseHotArgs(["--chain", "bnb,ethereum"]).chains, ["bnb", "ethereum"]);
  assert.deepEqual(parseHotArgs(["--chain", "bnb", "ethereum"]).chains, ["bnb", "ethereum"]);
  assert.deepEqual(parseHotArgs(["--chain", "bnb", "--chain", "ethereum"]).chains, ["bnb", "ethereum"]);
  assert.deepEqual(parseHotArgs(["--chains", "bnb,ethereum"]).chains, ["bnb", "ethereum"]);
  assert.deepEqual(parseHotArgs(["--chain", "all"]).chains, ["all"]);
  assert.throws(() => parseHotArgs(["--chain"]), /requires a value/);
});

test("resolveHotChains dedupes aliases and expands all", () => {
  const pair = resolveHotChains(["bnb", "bsc", "ethereum"]);
  assert.equal(pair.unknown, null);
  assert.deepEqual(pair.chains.map((c) => c.key), ["bnb", "ethereum"]);

  const all = resolveHotChains(["all", "bnb"]);
  assert.equal(all.unknown, null);
  assert.equal(all.chains.length, CHAINS.length);
  assert.equal(new Set(all.chains.map((c) => c.chainId)).size, all.chains.length);
});

test("resolveHotChains reports an unknown key without resolving later ones", () => {
  const r = resolveHotChains(["bnb", "not-a-chain", "ethereum"]);
  assert.equal(r.unknown, "not-a-chain");
  assert.deepEqual(r.chains.map((c) => c.key), ["bnb"]);
});
