const test = require("node:test");
const assert = require("node:assert/strict");
const { parseHotArgs, parseTargetRanks } = require("../dist/hot-cli.js");

test("--target resolves a single rank, lists, ranges and all", () => {
  assert.deepEqual(parseTargetRanks("2", 5), [2]);
  assert.deepEqual(parseTargetRanks("1,3,5", 5), [1, 3, 5]);
  assert.deepEqual(parseTargetRanks("1-3", 5), [1, 2, 3]);
  assert.deepEqual(parseTargetRanks("3-4,1", 5), [1, 3, 4]);
  assert.deepEqual(parseTargetRanks("2,2,1", 5), [1, 2]); // duplicates collapse
  assert.deepEqual(parseTargetRanks("all", 3), [1, 2, 3]);
  assert.deepEqual(parseTargetRanks("*", 2), [1, 2]);
  assert.deepEqual(parseTargetRanks("ALL", 2), [1, 2]);
});

test("--target rejects out-of-range and malformed specs", () => {
  const count = 3;
  assert.throws(() => parseTargetRanks("4", count), /outside 1\.\.3/);
  assert.throws(() => parseTargetRanks("1-4", count), /outside 1\.\.3/);
  assert.throws(() => parseTargetRanks("3-1", count), /invalid range/);
  assert.throws(() => parseTargetRanks("0", count), /must be ≥ 1/);
  assert.throws(() => parseTargetRanks("1,,2", count), /empty entry/);
  assert.throws(() => parseTargetRanks("nope", count), /unrecognised entry/);
});

test("parseHotArgs keeps the raw multi-target spec", () => {
  assert.equal(parseHotArgs(["--target", "1,3,5"]).target, "1,3,5");
  assert.equal(parseHotArgs(["--targets", "all"]).target, "all");
  assert.equal(parseHotArgs(["--target", "1-3"]).target, "1-3");
  assert.throws(() => parseHotArgs(["--target", "abc"]), /must be a rank, list/);
});
