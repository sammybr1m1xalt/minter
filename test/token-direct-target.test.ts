// ── The token rails take the same shortcut, and the refusal names the door ───
//
// Two follow-ups to docs/tui-flow.md §9, both from the same rule: a pick acts on the
// contract it names.
//
//   1. `--tokens-hot` / `--tokens-ape` resolved `--target 0x…` through
//      `resolveTargetPicks` against the scan they had just run, so picking a token
//      re-ran the window and a token that had drifted out of it was refused. A token
//      address is cheap to answer without a scan: `findTokenPools` (the discovery
//      `--lp-inspect <ca>` uses) supplies the pool set the dossier needs.
//
//   2. A contract that declares ERC20 and no NFT standard is refused by the mint
//      path — correctly — but the refusal used to stop at "that is a token", leaving
//      the operator holding a 404 with no word about where tokens *are* handled.
//
// Structural where the fix is an order of events, since neither path can be driven
// without a chain: `directTargetAddresses` is the unit under test, and it is shared.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { directTargetAddresses } from "../src/hot-cli";

const ROOT = path.join(__dirname, "..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const TOKEN = "0xb65d92c3717badcfcdde18739a0a1e0875e46c5f";

describe("a named token skips the token scan", () => {
  const hot = src("src/token-hot.ts");

  it("reads the target as a name before scanning anything", () => {
    const decideAt = hot.indexOf("directTargetAddresses(opts.target");
    const scanAt = hot.indexOf("for (const window of opts.windows)");
    expect(decideAt).toBeGreaterThan(0);
    expect(scanAt).toBeGreaterThan(0);
    expect(decideAt).toBeLessThan(scanAt);
  });

  it("returns the pick without a ranking behind it", () => {
    // The direct branch returns before the scan loop, so no `scanTokenChain` runs.
    const direct = hot.slice(hot.indexOf("const named = directTargetAddresses"), hot.indexOf("for (const window of opts.windows)"));
    expect(direct).toContain("return { picks, resolved, apiKey, badChain: null };");
    expect(direct).not.toContain("scanTokenChain(");
  });

  it("finds the pools the dossier needs with the discovery a token CA deserves", () => {
    // `discoverPools` (the LP path) found nothing for a base token that
    // `findTokenPools` answers with one v2 pair — so this is not cosmetic.
    expect(hot).toContain("const found = await findTokenPools(address, chain, urls);");
    expect(hot).not.toContain("discoverPools(address");
  });

  it("says it did not scan, and does not invent what only a scan knows", () => {
    expect(hot).toContain("no scan: --target named it");
    // buyers/transfers come from a Transfer scan; a named pick has none to report.
    expect(hot).toMatch(/buyers: new Set<string>\(\),\s*\n\s*transfers: 0,/);
  });

  it("does not claim a lonely token has no pools", () => {
    expect(hot).toContain("no pool from the verified factories —");
  });

  it("both rails share it, because both go through scanHotTokens", () => {
    expect(src("src/token-ape.ts")).toMatch(/scanHotTokens\(opts\)/);
    expect(src("src/token-hot.ts")).toMatch(/scanHotTokens\(opts\)/);
  });

  it("and a rank still needs the scan it only means something against", () => {
    expect(directTargetAddresses("1,3")).toBeNull();
    expect(directTargetAddresses(TOKEN)).toEqual([TOKEN]);
  });
});

describe("the fungible-token refusal names the token door", () => {
  const generic = src("src/mint-generic.ts");

  it("keeps refusing — this is a wrong target, not a failed mint", () => {
    expect(generic).toContain('code: erc20 ? "erc20-not-nft" : "not-an-nft-standard"');
    expect(generic).toMatch(/level: "refuse"/);
  });

  it("and says where tokens are handled", () => {
    const detail = generic.slice(generic.indexOf("The contract declares ERC20"));
    expect(detail).toContain("--tokens-hot");
    expect(detail).toContain("--token-buy");
    expect(detail).toContain("DN404/ERC-404");
  });

  it("names doors that exist, rather than inventing one", () => {
    // A refusal that points at a flag nobody implemented is worse than no pointer:
    // the operator types it, fails, and trusts the next message less.
    const help = src("src/index.ts");
    for (const flag of ["--tokens-hot", "--token-buy", "--tokens-ape"]) {
      expect(help, `${flag} is advertised by the refusal`).toContain(flag);
    }
  });
});
