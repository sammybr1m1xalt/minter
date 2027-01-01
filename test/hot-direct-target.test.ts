// ── A pick acts on the contract, not on the scanner that found it ────────────
//
// `--hot --target 0x…` used to fall through the whole scan and then look the
// address up in the table it had just built. Picking row 16 in the window meant
// paying for the 15-minute window again — 20-100s of RPC on xlayer, during which
// the window shows nothing at all — and if the contract had left the window in the
// meantime the pick was *refused*: "it may have left the window or never been
// reported". A contract the operator named does not need a ranking to exist.
//
// The argv the window sends is unchanged on purpose (no new flag): the difference
// is that a spec of nothing but addresses now goes straight to the contract.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { directTargetAddresses, resolveTargetPicks } from "../src/hot-cli";
import { actionById, buildArgv } from "../src/gui/actions";

const ROOT = path.join(__dirname, "..");
const A = "0x4a57dceb5f036d30705c61665d32a3b7390baaaa";
const B = "0x7ffec7a3f5e8ea9a693fd9974a36cd4586159755";

describe("which specs name a contract", () => {
  it("a lone address", () => {
    expect(directTargetAddresses(A)).toEqual([A]);
  });

  it("several addresses, in the order given and deduped", () => {
    expect(directTargetAddresses(`${B},${A},${B.toUpperCase().replace("0X", "0x")}`)).toEqual([B, A]);
  });

  it("an address with spaces or commas around it", () => {
    expect(directTargetAddresses(` ${A} , ${B} `)).toEqual([A, B]);
  });

  it("lowercases, because addresses are matched case-insensitively", () => {
    const upper = `0x${A.slice(2).toUpperCase()}`;
    expect(directTargetAddresses(upper)).toEqual([A]);
  });

  it("a rank, a range or all — these only mean something in a table", () => {
    expect(directTargetAddresses("1")).toBeNull();
    expect(directTargetAddresses("1,3")).toBeNull();
    expect(directTargetAddresses("1-3")).toBeNull();
    expect(directTargetAddresses("all")).toBeNull();
  });

  it("a mixed spec, rather than acting on half of itself", () => {
    expect(directTargetAddresses(`${A},2`)).toBeNull();
    expect(directTargetAddresses(`2 ${A}`)).toBeNull();
  });

  it("nothing at all", () => {
    expect(directTargetAddresses("")).toBeNull();
    expect(directTargetAddresses("   ")).toBeNull();
    expect(directTargetAddresses(undefined)).toBeNull();
    expect(directTargetAddresses(null)).toBeNull();
  });
});

describe("the two paths do not overlap", () => {
  it("a named address that is in no ranking is refused as a rank, and runs as a name", () => {
    // The refusal is still right for a rank — it is the *old* path, kept for spec
    // tokens that need a table. What changed is that a name never reaches it.
    expect(() => resolveTargetPicks(A, [])).toThrow(/not in this ranking/);
    expect(directTargetAddresses(A)).toEqual([A]);
  });

  it("the pick's command carries only what a named contract needs", () => {
    // No flag was added by the fix. What changed is the opposite: `--window` and
    // `--top` shape a scan, a named pick does not scan, so they are not part of its
    // command — the same argv a terminal menu produces, because it only asks the
    // fields that apply.
    const { argv } = buildArgv(actionById("hot")!, {
      chain: "xlayer",
      window: "15m",
      target: A,
      top: "20",
    });
    expect(argv).toEqual(["--hot", "--chain", "xlayer", "--target", A]);
    expect(argv.filter((a) => a.startsWith("--"))).toEqual(["--hot", "--chain", "--target"]);
  });

  it("a rank still gets the scan's knobs, because a rank is a scan", () => {
    const { argv } = buildArgv(actionById("hot")!, {
      chain: "xlayer",
      window: "15m",
      target: "1,3",
      top: "20",
    });
    expect(argv).toEqual(["--hot", "--window", "15m", "--chain", "xlayer", "--target", "1,3", "--top", "20"]);
  });

  it("and the token rails keep --window, which still shapes the dossier", () => {
    const { argv } = buildArgv(actionById("tokens-hot")!, {
      chain: "base",
      window: "45m",
      target: A,
      top: "10",
    });
    expect(argv).toContain("--window");
    expect(argv).not.toContain("--top");
  });
});

describe("the run takes the direct branch before any scan", () => {
  const src = fs.readFileSync(path.join(ROOT, "src/hot-cli.ts"), "utf8");

  it("decides from the target before the scan loop", () => {
    const decideAt = src.indexOf("directTargetAddresses(opts.target");
    const scanAt = src.indexOf("for (const window of opts.windows)");
    expect(decideAt).toBeGreaterThan(0);
    expect(scanAt).toBeGreaterThan(0);
    expect(decideAt).toBeLessThan(scanAt);
  });

  it("and the scan is the other branch, not the fall-through", () => {
    expect(src).toMatch(/\}\s*else\s+for \(const window of opts\.windows\)/);
  });

  it("says so, so a run can be told apart from a ranking", () => {
    expect(src).toContain("probed, not scanned or tabulated");
  });

  it("hands the pick to the core's probe instead of building a table row", () => {
    // `targetOne` is what the core runs on a target after a report: a fresh SeaDrop
    // cap, `probeHotLimit` for the wallet that will send, the pre-mint screen, then a
    // simulation (hot-cli.ts:1142-1171). A named pick needs nothing in front of it.
    // It used to call `enrich()` first — a report-style row (name, minters, limit for
    // a probe wallet) that the probe then re-read anyway, 11s of it on xlayer.
    const direct = src.slice(
      src.indexOf("const namedAddresses = directTargetAddresses"),
      src.indexOf("for (const window of opts.windows)")
    );
    expect(direct).not.toMatch(/await enrich\(/);
    expect(direct).toContain("const kept = opts.newHours !== null");
  });

  it("and the row it does build carries only what targetOne reads", () => {
    const direct = src.slice(
      src.indexOf("const namedAddresses = directTargetAddresses"),
      src.indexOf("for (const window of opts.windows)")
    );
    expect(direct).toMatch(/limit: UNKNOWN_HOT_LIMIT/);
    expect(direct).toMatch(/seadropCap: null/);
    expect(direct).toContain("candidate: namedCandidate(address)");
  });

  it("does not print a rank for a contract that was never ranked", () => {
    // The note and the outcome lines use the address for a named pick. The wording
    // lives where the picks are turned into `TargetPick`s (§16 moved the loop itself
    // into `runTargets`, so the noun is decided once, here).
    expect(src).toContain("label: namedAddresses ? `target ${hit.row.address}` : `target ${rank}`");
    expect(src).toContain("note: namedAddresses ? hit.row.address : `rank ${rank} (${hit.row.address})`");
  });
});
