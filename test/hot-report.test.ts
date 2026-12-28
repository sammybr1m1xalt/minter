// What `--hot` reports, and what it will let you aim at.
//
// The report this pins: a GUI run of `hot` printed
//   "excluded 2 definite ERC-20 mint(s) from the NFT target list"
// and those two rows were not in the table at all. A ranking that silently drops
// rows is not a ranking — the operator cannot see what was found, cannot see the
// type that explained the drop, and cannot aim at it. Every row the scan finds is
// now reported with its type, and every reported row is targetable; whether a mint
// can be *built* is the pre-mint contract screen's answer, with findings, later.
//
// Same code path for the window and the shell menu: both drive the CLI, so the
// note and the rows are identical in both.

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { describeTokenMints } from "../src/hot-cli";

const repo = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(repo, "src/hot-cli.ts"), "utf8");
/** Comments explain the history; only the code decides. */
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");

const row = (type: string, tokenLike: boolean) => ({ type, tokenLike });

describe("describeTokenMints", () => {
  it("says nothing when every row is an NFT", () => {
    expect(describeTokenMints([row("erc721", false), row("721/1155", false)])).toBeNull();
    expect(describeTokenMints([])).toBeNull();
  });

  it("names the type it found, in the singular and the plural", () => {
    const one = describeTokenMints([row("erc20-like", true), row("erc721", false)]);
    expect(one).toMatch(/1 row here is an erc20-like mint/);
    const two = describeTokenMints([row("erc20-like", true), row("unknown", true)]);
    expect(two).toMatch(/2 rows here are erc20-like\/unknown mints/);
  });

  it("says they are targetable, and who decides — not that they were dropped", () => {
    const note = describeTokenMints([row("erc20-like", true)])!;
    expect(note).toMatch(/targetable like any other row/);
    expect(note).toMatch(/pre-mint screen decides/);
    // The old sentence, and the behaviour behind it, are gone.
    expect(note).not.toMatch(/excluded/i);
    expect(note).not.toMatch(/will not send/i);
    // And it points at the tool that ranks these on purpose.
    expect(note).toMatch(/--tokens-hot/);
  });
});

describe("--hot reports every row it found", () => {
  it("does not filter the table by mint type", () => {
    // The bug: `rows = rows.filter((r) => !r.exclude)` before printing.
    expect(code).not.toMatch(/rows\s*=\s*rows\.filter\([^)]*tokenLike/);
    expect(code).not.toMatch(/rows\s*=\s*rows\.filter\([^)]*exclude/);
    // The label exists, is set at enrich time, and is read when printing — nothing else.
    expect(code).toMatch(/tokenLike = isToken/);
    expect(code).toMatch(/describeTokenMints\(rows\)/);
  });

  it("keeps the type on the row, so the table states it", () => {
    // `erc20-like` in the type column is what makes a token row self-describing.
    expect(code).toMatch(/type = "erc20-like"/);
    expect(code).toMatch(/flags\.push\("info:erc20-mint"\)/);
    expect(code).not.toMatch(/info:erc20-mint-excluded/);
  });

  it("aims at a token row like any other, and lets the screen answer", () => {
    // No skip in the send loop: the only thing a token row changes is one printed
    // note, and the target is then sent to the same screen as every other row.
    expect(code).not.toMatch(/nonTargetReason/);
    expect(code).toMatch(/is \$\{kindArticle\(t\.row\.type\)\} mint — the pre-mint screen decides/);
    expect(code).toMatch(/await targetOne\(t\.row, t\.chain, t\.rpc, opts, wallet, rbfOpts\)/);
  });
});
