// Which contract a custom site's scan should actually target.
//
// The bug this pins down: mathglyphs.xyz ranks 0x28a2… (Mathglyphs, on Ink) first.
// The resolver asked each candidate "do you have code on Base?" — and 0x265bb2…
// said yes, because a contract called ToolRegistry sits at that address on Base
// and Ethereum too. Addresses are independent per chain; a deterministic singleton
// is at an unrelated address on many of them at once. The old code called that
// "verified contract" and aimed the run at a stranger.
//
// chooseSiteContract() is the decision, extracted so it can be tested without a
// chain in the loop.

import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { chooseSiteContract, type SiteCandidate } from "../src/target-resolver";
import { chainsWithCode } from "../src/contract-verify";

const require_ = createRequire(import.meta.url);

const MATHGLYPHS = "0x28a236ddaf9408ab030173190c569f4799c4499d";
const TOOLREGISTRY = "0x265bb2dbfc0a8165c9a1941eb1372f349bad2cf1";
const SIGNER = "0x9932dfd18db4270bf16a81ac5ece3e4f8b320859";

const ranked: SiteCandidate[] = [
  { address: MATHGLYPHS, score: 30 },
  { address: SIGNER, score: 28 },
  { address: TOOLREGISTRY, score: 22 },
];

describe("chooseSiteContract", () => {
  it("uses the top-ranked address when it is a contract on the chosen chain", () => {
    const d = chooseSiteContract({
      ranked,
      preferredChain: "ink",
      foundOnPreferred: ranked[0],
      topCodeElsewhere: [],
      substituteLooksMintable: true,
    });
    expect(d.action).toBe("use");
    expect(d.address).toBe(MATHGLYPHS);
    expect(d.chainKey).toBe("ink");
    expect(d.switched).toBeFalsy();
  });

  it("follows the top-ranked address to the one chain it lives on, and says so", () => {
    // The reported failure: site on Ink, wizard on Base, and Base had a
    // same-address stranger waiting to be picked instead.
    const d = chooseSiteContract({
      ranked,
      preferredChain: "base",
      foundOnPreferred: { address: TOOLREGISTRY, score: 22 },
      topCodeElsewhere: ["ink"],
      substituteLooksMintable: false,
    });
    expect(d.action).toBe("use");
    expect(d.address).toBe(MATHGLYPHS);
    expect(d.chainKey).toBe("ink");
    expect(d.switched).toBe(true);
    expect(d.reason).toContain("no code on base");
    expect(d.reason).toContain("ink");
  });

  it("refuses to pick a chain when the top address lives on several", () => {
    const d = chooseSiteContract({
      ranked,
      preferredChain: "base",
      foundOnPreferred: null,
      topCodeElsewhere: ["ethereum", "bnb", "soneium"],
      substituteLooksMintable: false,
    });
    expect(d.action).toBe("refuse");
    expect(d.reason).toContain("ethereum, bnb, soneium");
  });

  it("refuses a same-address stranger that is not an NFT", () => {
    // ToolRegistry is a real contract with code on Base — and nothing to do with
    // this drop. "Has code" was the whole test, which is why it was chosen.
    const d = chooseSiteContract({
      ranked,
      preferredChain: "base",
      foundOnPreferred: { address: TOOLREGISTRY, score: 22 },
      topCodeElsewhere: [],
      substituteLooksMintable: false,
    });
    expect(d.action).toBe("refuse");
    expect(d.reason).toContain(TOOLREGISTRY);
    expect(d.reason).toMatch(/does not look like an NFT/);
  });

  it("accepts a lower-ranked candidate only when it looks mintable, naming what it skipped", () => {
    const d = chooseSiteContract({
      ranked,
      preferredChain: "base",
      foundOnPreferred: { address: SIGNER, score: 28 },
      topCodeElsewhere: [],
      substituteLooksMintable: true,
    });
    expect(d.action).toBe("use");
    expect(d.address).toBe(SIGNER);
    expect(d.chainKey).toBe("base");
    expect(d.skipped?.[0].address).toBe(MATHGLYPHS);
    expect(d.reason).toContain(MATHGLYPHS);
  });

  it("refuses when nothing on the page is a contract on the chain we were asked about", () => {
    const d = chooseSiteContract({
      ranked,
      preferredChain: "base",
      foundOnPreferred: null,
      topCodeElsewhere: [],
      substituteLooksMintable: false,
    });
    expect(d.action).toBe("refuse");
    expect(d.reason).toContain("no candidate from that page is a contract on base");
  });

  it("refuses an empty scan rather than inventing a target", () => {
    const d = chooseSiteContract({
      ranked: [],
      preferredChain: "base",
      foundOnPreferred: null,
      topCodeElsewhere: [],
      substituteLooksMintable: false,
    });
    expect(d.action).toBe("refuse");
    expect(d.reason).toContain("no address-shaped strings");
  });
});

describe("chainsWithCode", () => {
  it("answers [] for something that is not an address, without touching the network", async () => {
    expect(await chainsWithCode("not-an-address", [1, 8453])).toEqual([]);
    expect(await chainsWithCode("0x", [1])).toEqual([]);
    expect(await chainsWithCode(MATHGLYPHS, [])).toEqual([]);
  });
});

describe("the wiring", () => {
  it("asks the resolver to check other chains before trusting a same-address contract", () => {
    const src = require_("node:fs").readFileSync(
      require_("node:path").join(__dirname, "..", "src", "target-resolver.ts"),
      "utf8"
    ) as string;
    expect(src).toContain("chainsWithCode(");
    expect(src).toContain("chooseSiteContract(");
    // The chain a site's contract lives on is reported, not assumed.
    expect(src).toContain("chainFromContract");
  });

  it("lets the wizard confirm a chain it did not choose", () => {
    const src = require_("node:fs").readFileSync(
      require_("node:path").join(__dirname, "..", "src", "wizard.ts"),
      "utf8"
    ) as string;
    expect(src).toContain("chainFromContract");
    expect(src).toMatch(/Use \$\{landed\?\.name \?\? resolved\.chainKey\} for this run\?/);
  });

  it("annotates the scan list with the chain each candidate exists on", () => {
    const src = require_("node:fs").readFileSync(
      require_("node:path").join(__dirname, "..", "src", "scan-cli.ts"),
      "utf8"
    ) as string;
    expect(src).toContain("code on ");
    expect(src).toContain("--no-chains");
    expect(src).toContain("minter --chain ");
  });
});
