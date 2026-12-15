const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveChain, chainKeyFromId, nativeDecimalsFor, formatNative } = require("../dist/chains.js");
const { isSupportedChainKey, chainSlug } = require("../dist/target-resolver.js");

test("BNB Chain resolves by key, numeric id and alias", () => {
  assert.equal(resolveChain("bnb")?.chainId, 56);
  assert.equal(resolveChain("bsc")?.key, "bnb");
  assert.equal(resolveChain(56)?.key, "bnb");
  assert.equal(chainKeyFromId(56), "bnb");
  assert.equal(chainSlug("bsc"), "bnb");
  assert.equal(isSupportedChainKey("bsc"), true);
  assert.equal(resolveChain("bnb")?.nativeSymbol, "BNB");
});

test("native token decimals are per chain", () => {
  assert.equal(nativeDecimalsFor(1), 18);
  assert.equal(nativeDecimalsFor(5042), 6); // Arc USDC
  assert.equal(formatNative(1234567n, 5042), "1.234567");
  assert.equal(formatNative(10n ** 18n, 56), "1.0");
});
