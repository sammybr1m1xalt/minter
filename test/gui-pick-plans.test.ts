// Every feature that reports pickable rows, and every pick it can become.
//
// The rule these tests hold the registry to: a menu may only write a field the CLI
// reads, and may only offer a destination that exists. Anything else is a control
// that produces an argv the CLI rejects — or accepts and means something else by.
import { describe, it, expect } from "vitest";
import { ACTIONS, actionById, type GuiAction } from "../src/gui/actions";
import { noTargetLine, windowDriven } from "../src/gui-driven";

const VM = require("../src/gui/app/renderer/view-model.js");

const A1 = "0x7dee0120739b7ec048b469939efb178adbbb19b2";
const A2 = "0x9761ddf8e79930b334f1be1bd93abe3695061cca";

// Copied from a real `--mints 0x646c… --chain ink` run.
const MINTS = [
  "Mint selectors on Ink (3 found)",
  "  # | selector | function | class | status | stage | price | note",
  "   1 | 0x5aa6fe17 | mintEarly(uint256,bytes32[])         | needs merkle proof     | GATED          | GATED                            | 100000.0 | needs a merkle proof (proof)",
  "   2 | 0xbce6d672 | openMint()                           | public-shaped (no pro… | UNKNOWN        | UNKNOWN                          | 100000.0 | missing revert data",
  "   3 | 0xa0712d68 | mint(uint256)                        | public-shaped (no pro… | UNKNOWN        | UNKNOWN                          | 100000.0 | missing revert data",
  "  Price source: shared getter PRICE (an estimate for other selectors)",
];

// Copied from a real `--scan http://127.0.0.1:8799/mint.html` run.
const SCAN = [
  "",
  "  scanning http://127.0.0.1:8799/mint.html (bundles off, 15000ms timeout)",
  "",
  "  3 distinct address(es), 3 ranked, 45ms",
  "",
  "   1. 0x646c6488da55233f0aab9e9061861ab6fffacd6d  score  52  mint button",
  "      seen 2x",
  `   2. ${A2}  score  10  script bundle`,
  "      seen 1x",
  "",
];

// From the printers in src/dropuri-cli.ts, src/volume-sweep.ts, src/snipe-cli.ts and
// src/reveal-scan-cli.ts. Those four need an explorer key, market data or OpenSea to
// run, so the strings are the printers' own format, not a captured session.
const DROPURI = [
  "",
  "DropURIUpdated — 2 event(s) read",
  "  contract                                    block      uri",
  `  ${A1} 1234567    ipfs://bafy/one.json`,
  `  ${A2} 1234000    ipfs://bafy/two.json`,
  "",
];
const SWEEP_TABLE = [
  "Thin-liquidity / high-volume sweep — liquidity <= 20% of mcap",
  "  #  token     contract (full CA)                        mcap       liq",
  `   1  SENTO     ${A1} 120000     900`,
  `   2  OTHER     ${A2} 40000      20`,
  "",
  "Discovered contract addresses (full CAs, copyable)",
  `  1) ${A1} · SENTO on ink · PASS · on-chain`,
];
const SNIPE = ["", "  probed tokens", "    token  12345  listed 0.01 ETH  a=b", "    token  12346  no listing"];
const REVEAL = ["   1. token  12345  score     10.0  a=b (1.0%)", "  rare + listed:", "    token  12346  score      2.0  listed 0.5 ETH"];

describe("a report is parsed as what that feature reports", () => {
  it("reads a mint-selector table, ranks and signatures intact", () => {
    const rows = VM.parseSelectorRows(MINTS);
    expect(rows.map((r: any) => r.rank)).toEqual([1, 2, 3]);
    expect(rows.map((r: any) => r.selector)).toEqual(["0x5aa6fe17", "0xbce6d672", "0xa0712d68"]);
    expect(rows[0].signature).toBe("mintEarly(uint256,bytes32[])");
    // The columns beside the signature are what the row has to say about it.
    expect(rows[0].cols[1]).toBe("needs merkle proof");
    expect(rows[2].signature).toBe("mint(uint256)");
  });

  it("reads only the mint-targetable table when a run prints two", () => {
    // `--mints` prints the full selector report first and then its mint subset, and
    // `--select` numbers the SUBSET. Reading both together gave 53 rows for a 3-row
    // menu, and because ranks 1 and 3 existed in both tables, two ticks wrote
    // `--select 1,3,1,3` — a menu that cannot name the rows it showed.
    const both = [
      "All selectors on Ink (ink) · 0x646c6488da55233f0aab9e9061861ab6fffacd6d",
      "  # | selector   | function | bucket | source | probe | note",
      "   1 | 0x01ffc9a7 | supportsInterface(bytes4) | matched | verified-abi | ok | x",
      "   2 | 0x5aa6fe17 | mintEarly(uint256,bytes32[]) | matched | verified-abi | ok | x",
      "",
      ...MINTS,
    ];
    const rows = VM.parseSelectorRows(both);
    expect(rows.length).toBe(3);
    expect(rows.map((r: any) => r.rank)).toEqual([1, 2, 3]);
    expect(rows[0].signature).toBe("mintEarly(uint256,bytes32[])");
  });

  it("reads a site scan's candidate list, which has no '#' header at all", () => {
    const rows = VM.parseReport(SCAN);
    expect(rows.map((r: any) => r.address)).toEqual([
      "0x646c6488da55233f0aab9e9061861ab6fffacd6d",
      A2,
    ]);
    expect(rows[0].name).toMatch(/mint button/);
  });

  it("reads drop-uri's contract/block/uri rows", () => {
    const rows = VM.parseReport(DROPURI);
    expect(rows.map((r: any) => r.address)).toEqual([A1, A2]);
    expect(rows[0].name).toBe("ipfs://bafy/one.json");
    expect(rows[0].cost).toBe("1234567");
  });

  it("reads volume-sweep's copyable list, which supersedes its table", () => {
    // The sweep prints the same contracts twice: a table whose symbol is truncated
    // INTO the address column (so half its rows cannot be read at all), then
    // "Discovered contract addresses (full CAs, copyable)". The last list wins, the
    // earlier ranks die with the discarded table, and a contract appears once —
    // two rows with one key would make one tick count twice.
    const rows = VM.parseReport(SWEEP_TABLE);
    expect(rows.map((r: any) => r.address)).toEqual([A1]);
    expect(rows.map((r: any) => r.rank)).toEqual([1]);
    expect(rows[0].name).toMatch(/SENTO on ink/);
  });

  it("reads token-id tables, numbered (reveal-scan) and unnumbered (snipe)", () => {
    const sniped = VM.parseTokenRows(SNIPE);
    expect(sniped.map((r: any) => r.tokenId)).toEqual(["12345", "12346"]);
    expect(sniped.map((r: any) => r.rank)).toEqual([1, 2]);
    const revealed = VM.parseTokenRows(REVEAL);
    expect(revealed.map((r: any) => r.tokenId)).toEqual(["12345", "12346"]);
    expect(revealed[0].name).toMatch(/score/);
  });
});

describe("every feature that reports pickable rows declares what a pick means", () => {
  const expected: Record<string, { kind: string; writes?: string; many?: boolean; then?: string[] }> = {
    // `then` on a scanner is the whole point of the direct flow: the rows carry to
    // the action that starts from an address, so the window neither re-ranks the
    // market nor spends a scan to arrive at a contract it already had.
    hot: { kind: "contract", writes: "target", many: true, then: ["mints"], primary: "fill" },
    "tokens-hot": { kind: "contract", writes: "target", many: true, then: ["token-buy"] },
    mints: { kind: "selector", writes: "select", many: true },
    snipe: { kind: "tokenId", writes: "tokenId", many: false },
    selectors: { kind: "selector", then: ["mints"] },
    "volume-sweep": { kind: "contract", then: ["token-buy", "tokens-hot"] },
    scan: { kind: "contract", then: ["classify", "selectors", "mints", "hot"] },
    "drop-uri": { kind: "contract", then: ["mints", "selectors", "hot"] },
    "reveal-scan": { kind: "tokenId", then: ["snipe"] },
  };

  it("declares the plan each feature actually needs", () => {
    for (const [id, plan] of Object.entries(expected)) {
      const action = actionById(id);
      expect(action, id).toBeTruthy();
      expect(VM.pickPlan(action), id).toEqual(plan);
    }
  });

  // ── What the pick bar's primary press does ────────────────────────────────
  //
  // The TUI continues with the rows it already probed. A window starts a fresh
  // process per press, so "continue" has to be spelled as the narrowest command
  // that acts on the address — not as a re-run of the discovery that produced the
  // rows. `--hot --target 1,3` re-ranks the market and then takes ranks 1 and 3 of
  // the NEW ranking: a different contract is possible, and a whole scan is spent
  // finding out.
  describe("pickPrimary", () => {
    it("acts in place where the field no longer re-derives the rows", () => {
      // `--hot --target 0x…` probes that contract and runs no scan (§15), so the press
      // that fills hot's own field is the one a terminal's continuation corresponds to.
      // The hand-off to Mints is still offered, second.
      const hot = VM.pickPrimary(actionById("hot"));
      expect(hot).toEqual({ kind: "fill", dest: "mints", alsoFills: true });
    });

    it("carries a scanner's pick to the action that starts from an address", () => {
      const tokensHot = VM.pickPrimary(actionById("tokens-hot"));
      expect(tokensHot).toEqual({ kind: "carry", dest: "token-buy", alsoFills: true });
    });

    it("acts in place where the action's own field is the next step", () => {
      // `--mints <ca> --select 1,3` mints the pick; `--snipe --token-id 42` snipes
      // the pick. Neither re-derives its rows, so neither needs carrying.
      expect(VM.pickPrimary(actionById("mints"))).toEqual({ kind: "fill", dest: null, alsoFills: true });
      expect(VM.pickPrimary(actionById("snipe"))).toEqual({ kind: "fill", dest: null, alsoFills: true });
    });

    it("carries a scanner that has no field of its own", () => {
      expect(VM.pickPrimary(actionById("scan"))).toEqual({ kind: "carry", dest: "classify", alsoFills: false });
      expect(VM.pickPrimary(actionById("volume-sweep"))).toEqual({ kind: "carry", dest: "token-buy", alsoFills: false });
    });

    it("says nothing about an action with no menu", () => {
      expect(VM.pickPrimary(actionById("doctor"))).toBeNull();
    });

    it("every scanner's direct destination can actually receive its rows", () => {
      for (const id of ["hot", "tokens-hot"]) {
        const primary = VM.pickPrimary(actionById(id));
        const dest = actionById(primary.dest);
        const takes = VM.pickTarget(dest);
        expect(takes, `${id} → ${primary.dest}`).toBeTruthy();
        expect(takes.kind, `${id} → ${primary.dest}`).toBe("contract");
        expect(dest.fields.some((f: any) => f.key === takes.field)).toBe(true);
      }
    });
  });

  it("only writes a field the action's own form builds an argv from", () => {
    for (const action of ACTIONS as GuiAction[]) {
      const plan = action.pick;
      if (!plan || !plan.writes) continue;
      const field = action.fields.find((f) => f.key === plan.writes);
      expect(field, `${action.id}.${plan.writes}`).toBeTruthy();
      // A pick that writes a flagless field is fine only when the field IS the
      // positional target (`--mints <contract>`), never for a selection.
      if (plan.writes !== "target") expect(field!.flag, `${action.id}.${plan.writes}`).toBeTruthy();
    }
  });

  it("only offers destinations that exist and can receive what is carried", () => {
    for (const action of ACTIONS as GuiAction[]) {
      const then = action.pick && action.pick.then;
      if (!then) continue;
      const carries = action.pick!.kind;
      for (const id of then) {
        const dest = actionById(id);
        expect(dest, `${action.id} → ${id}`).toBeTruthy();
        // The destination must name a field it can receive, and the kind must match:
        // a token id is not a contract.
        const takes = VM.pickTarget(dest);
        expect(takes, `${action.id} → ${id} accepts`).toBeTruthy();
        expect(takes.field, `${action.id} → ${id}`).toBeTruthy();
        expect(dest!.fields.some((f) => f.key === takes.field), `${action.id} → ${id}.${takes.field}`).toBe(true);
        if (carries === "tokenId") expect(takes.kind).toBe("tokenId");
        if (carries === "contract") expect(takes.kind).toBe("contract");
      }
    }
  });

  it("leaves features that report nothing pickable alone", () => {
    for (const id of ["doctor", "update", "logger", "wallet", "confirm"]) {
      expect(VM.pickPlan(actionById(id)), id).toBeNull();
    }
  });
});

describe("a window's last word is a cue, not a crash", () => {
  it("names the flag that would have worked when nothing is driving", () => {
    const cue = noTargetLine(3, false, "selectors", "--select <ranks>");
    expect(cue.refusal).toBe(true);
    expect(cue.line).toMatch(/No TTY/);
    expect(cue.line).toMatch(/--select/);
    expect(cue.line).toMatch(/Nothing was sent/);
  });

  it("is a cue when the window is up, whichever feature asked", () => {
    for (const [what, flag] of [
      ["contracts", "--target <rank|0x…>"],
      ["selectors", "--select <ranks>"],
      ["listed tokens", "--token-id <id>"],
    ]) {
      const cue = noTargetLine(3, true, what, flag);
      expect(cue.refusal).toBe(false);
      expect(cue.line).toMatch(/pick them in the window/);
      expect(cue.line).not.toMatch(/No TTY/);
    }
  });

  it("reads the driver's mark, and nothing else", () => {
    expect(windowDriven({ MINTER_GUI_DRIVEN: "1" })).toBe(true);
    expect(windowDriven({})).toBe(false);
    expect(windowDriven({ MINTER_GUI: "1" })).toBe(false);
  });
});
