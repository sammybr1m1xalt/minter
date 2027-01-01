import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveTargetPicks, noTargetLine, windowDriven, parseTargetRanks, parseHotArgs, PROMPT_PICK_LABEL } from "../src/hot-cli";

// A ranking is a list of addresses in rank order. The window sends addresses
// because a rank is only true for the report it came from: measured on a live
// chain, rank 1 and rank 2 swapped contracts inside 25 seconds.
const A = "0xdc7e6566ab2bce511ce7cb02faa8f865c8330919";
const B = "0xabe2eafc338fea0e3eb70e71d9b98100497ae7c2";
const C = "0x0582d40af3e2eba49ddb65e262ef695db5c759a6";
const RANKING = [A, B, C];

describe("--target takes the address the operator ticked", () => {
  it("resolves an address to its position in this ranking", () => {
    expect(resolveTargetPicks(B, RANKING)).toEqual([2]);
    expect(resolveTargetPicks(`${C},${A}`, RANKING)).toEqual([3, 1]);
  });

  it("is case-blind, because checksummed and lowercase forms are the same contract", () => {
    expect(resolveTargetPicks(A.toUpperCase().replace("0X", "0x"), RANKING)).toEqual([1]);
  });

  it("still takes ranks, ranges and all, so a terminal needs no change", () => {
    expect(resolveTargetPicks("3", RANKING)).toEqual([3]);
    expect(resolveTargetPicks("1-2", RANKING)).toEqual([1, 2]);
    expect(resolveTargetPicks("all", RANKING)).toEqual([1, 2, 3]);
    expect(resolveTargetPicks("2,1", RANKING)).toEqual([2, 1]);
  });

  it("mixes the two, because a person may type either", () => {
    expect(resolveTargetPicks(`${A},3`, RANKING)).toEqual([1, 3]);
  });

  it("refuses an address that is not in the ranking, by name, instead of skipping it", () => {
    const gone = "0x1111111111111111111111111111111111111111";
    expect(() => resolveTargetPicks(gone, RANKING)).toThrow(/not in this ranking/);
    expect(() => resolveTargetPicks(gone, RANKING)).toThrow(/nothing was sent/i);
    // A silent skip would look like a run that worked.
    expect(() => resolveTargetPicks(`${A},${gone}`, RANKING)).toThrow(gone);
  });

  it("keeps the rank rules a rank already had", () => {
    expect(() => resolveTargetPicks("4", RANKING)).toThrow(/outside 1\.\.3/);
    expect(() => resolveTargetPicks("0", RANKING)).toThrow(/≥ 1/);
    expect(() => resolveTargetPicks("", RANKING)).toThrow(/empty spec/);
    // The old parser is untouched for the callers that only ever take ranks.
    expect(parseTargetRanks("1,3", 3)).toEqual([1, 3]);
  });
});

describe("ranked with nobody to ask", () => {
  it("is a cue when the window is driving, and says the window holds the picker", () => {
    const cue = noTargetLine(3, true);
    expect(cue.refusal).toBe(false);
    expect(cue.line).toMatch(/pick them in the window/);
    expect(cue.line).not.toMatch(/No TTY/);
  });

  it("is a refusal when nothing is driving, and names the flag that works", () => {
    const cue = noTargetLine(3, false);
    expect(cue.refusal).toBe(true);
    expect(cue.line).toMatch(/No TTY/);
    expect(cue.line).toMatch(/--target/);
    expect(cue.line).toMatch(/Nothing was sent/);
  });

  it("reads the mark the driver sets, and nothing else", () => {
    expect(windowDriven({ MINTER_GUI_DRIVEN: "1" })).toBe(true);
    expect(windowDriven({})).toBe(false);
    expect(windowDriven({ MINTER_GUI_DRIVEN: "0" })).toBe(false);
    // A shell that happens to export something similar is not the window.
    expect(windowDriven({ MINTER_GUI: "1" })).toBe(false);
  });
});

describe("the flag itself takes either spelling", () => {
  it("accepts the addresses a window sends", () => {
    const opts = parseHotArgs(["--chain", "ink", "--target", `${A},${C}`]);
    expect(opts.target).toBe(`${A},${C}`);
  });

  it("still accepts every terminal spelling", () => {
    expect(parseHotArgs(["--target", "1,3"]).target).toBe("1,3");
    expect(parseHotArgs(["--target", "1-3"]).target).toBe("1-3");
    expect(parseHotArgs(["--target", "all"]).target).toBe("all");
    expect(parseHotArgs(["--target", `1,${B}`]).target).toBe(`1,${B}`);
  });

  it("refuses what is neither, before a scan is spent on it", () => {
    expect(() => parseHotArgs(["--target", "0xdeadbeef"])).toThrow(/must be a rank/);
    expect(() => parseHotArgs(["--target", "first"])).toThrow(/must be a rank/);
  });
});

// Seen in a real terminal (docs/tui-flow.md §13): typing `9` at the picker after a
// report printed
//
//     ✗ invalid --target "9": rank 9 is outside 1..3
//
// naming a flag the person never typed. The message built by parseTargetRanks is
// `invalid <label> "<spec>": …` and the label defaulted to `--target`, so the prompt
// inherited the command line's vocabulary. Three surfaces prompt for a pick and each
// had answered that question differently: `--target`, `--select`, `"rank"`.
describe("a refusal at a prompt names the answer, not a flag", () => {
  it("calls a bad pick a bad pick, and says what was wrong with it", () => {
    let message = "";
    try {
      parseTargetRanks("9", 3, PROMPT_PICK_LABEL);
    } catch (e: any) {
      message = e.message;
    }
    expect(message).toBe('invalid pick "9": rank 9 is outside 1..3');
    expect(message).not.toMatch(/--/); // no flag was typed, so no flag is named
    // The detail still uses the word the table uses, so the fix is not a loss of clarity.
    expect(() => parseTargetRanks("0", 3, PROMPT_PICK_LABEL)).toThrow(/rank "0" must be ≥ 1/);
  });

  it("is what every surface that asks a person passes", () => {
    // The flag-driven calls keep their flag name (`--target`, `--select`): there the
    // operator did type it. Only the prompted ones share PROMPT_PICK_LABEL.
    const prompted = [
      ["src/hot-cli.ts", "parseTargetRanks(raw, targets.length, PROMPT_PICK_LABEL)"],
      ["src/mint-inspect.ts", "parseTargetRanks(raw, reports.length, PROMPT_PICK_LABEL)"],
      ["src/token-ape.ts", "parseTargetRanks(spec, picks.length, PROMPT_PICK_LABEL)"],
    ] as const;
    for (const [file, expected] of prompted) {
      const text = fs.readFileSync(path.resolve(__dirname, "..", file), "utf8");
      expect(text).toContain(expected);
      // A prompted answer — the trimmed string the prompt returned, always named
      // `raw` — is never labelled with a flag. (`if (spec) … "--select"` keeps its
      // flag: there the operator did type it.)
      for (const line of text.split("\n")) {
        if (!/parseTargetRanks\(raw,/.test(line)) continue;
        expect(line).not.toContain('"--');
      }
    }
  });
});
