// ── The rarity cache is a file two runs can write at once ───────────────────
//
// `saveRarityCache` and `saveRarityIndex` hand-rolled temp+rename with a fixed
// `.tmp` suffix. Two scans of the same collection — the common case, since the
// gateways throttle hard and a table is usually several runs' worth — wrote to the
// same temp path, so one could rename the other's half-written JSON into place and
// the cache would come back as "no tokens cached" forever after.
//
// They now use src/atomic-write.ts like everything else. This checks the promise
// that matters to the reader: what came back is what went in, and nothing is left
// behind.

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadRarityCache, loadRarityIndex, saveRarityCache, saveRarityIndex } from "../src/rarity";

// A CID that no real collection uses, so the test cannot collide with a cache a
// developer already has. RARITY_CACHE_DIR is fixed, so this cleans up after itself.
const CID = `test-${process.pid}-${Math.random().toString(36).slice(2)}`;

afterAll(() => {
  const dir = path.resolve(__dirname, "..", ".minter-cache", "rarity");
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.includes(CID)) fs.rmSync(path.join(dir, f), { force: true });
    }
  } catch {
    /* the test never wrote anything */
  }
});

describe("the rarity cache round-trips", () => {
  it("gives back the tokens it was given", () => {
    const tokens = [
      { tokenId: 1, traits: [{ trait: "Background", value: "Red" }] },
      { tokenId: 2, traits: [{ trait: "Background", value: "Blue" }] },
    ] as any;
    saveRarityCache(CID, tokens);
    const back = loadRarityCache(CID);
    expect(back.map((t) => t.tokenId)).toEqual([1, 2]);
  });

  it("merges with what was already there instead of replacing it", () => {
    saveRarityCache(CID, [{ tokenId: 7, traits: [] }] as any);
    const back = loadRarityCache(CID);
    expect(back.map((t) => t.tokenId)).toEqual([1, 2, 7]);
  });

  it("reads back an empty cache as an empty list, not a crash", () => {
    expect(loadRarityCache(`absent-${CID}`)).toEqual([]);
    expect(loadRarityIndex(`absent-${CID}`)).toEqual([]);
  });

  it("leaves no temp file behind", () => {
    const dir = path.resolve(__dirname, "..", ".minter-cache", "rarity");
    const strays = fs.readdirSync(dir).filter((f) => f.includes(CID) && f.endsWith(".tmp"));
    expect(strays).toEqual([]);
  });

  it("keeps the index in its own file", () => {
    saveRarityIndex(CID, ["a.json", "b.json"]);
    expect(loadRarityIndex(CID)).toEqual(["a.json", "b.json"]);
    // The tokens written above must not have been overwritten by the index.
    expect(loadRarityCache(CID).length).toBeGreaterThan(0);
  });
});
