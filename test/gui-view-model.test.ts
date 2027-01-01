// The window's pure logic. It runs as a classic script in the app, so it is
// loaded here through its UMD shim — the same file, not a copy.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import VM from "../src/gui/app/renderer/view-model.js";
import { ACTIONS, actionById } from "../src/gui/actions";
import { parsePriceSpec } from "../src/price-protection";

const get = (id: string) => {
  const a = actionById(id);
  if (!a) throw new Error(`no action ${id}`);
  return a;
};

describe("exitWord", () => {
  it("calls a requested stop a stop, whatever number it exited with", () => {
    // 143 is what SIGTERM produces now that the CLI finishes its log first; 130 is
    // Ctrl-C in the shell. Neither is a failure when the operator asked for it.
    expect(VM.exitWord(143, true)).toBe("stopped");
    expect(VM.exitWord(130, true)).toBe("stopped");
    expect(VM.exitWord(0, true)).toBe("stopped");
  });

  it("keeps saying the number when nothing asked it to stop", () => {
    expect(VM.exitWord(0, false)).toBe("ok");
    expect(VM.exitWord(1, false)).toBe("exit 1");
    expect(VM.exitWord(143, false)).toBe("exit 143");
    expect(VM.exitWord(null, false)).toBe("running");
  });
});

describe("argvSegments", () => {
  it("colours the command by what each token is", () => {
    const segs = VM.argvSegments([
      "--mints", "0x2291D8128b1A5A4a4F0A9b1e1c9C6b3F1A2B3C4D", "--chain", "ink-sepolia", "--max-price", "0.001",
    ]);
    expect(segs[0]).toEqual({ text: "minter", cls: "t-bin" });
    expect(segs.slice(1).map((s: any) => `${s.text}=${s.cls}`)).toEqual([
      "--mints=t-flag",
      "0x2291D8128b1A5A4a4F0A9b1e1c9C6b3F1A2B3C4D=t-addr",
      "--chain=t-flag",
      "ink-sepolia=t-val",
      "--max-price=t-flag",
      "0.001=t-num",
    ]);
  });

  it("survives an empty or missing argv", () => {
    expect(VM.argvSegments([])).toEqual([{ text: "minter", cls: "t-bin" }]);
    expect(VM.argvSegments(undefined)).toEqual([{ text: "minter", cls: "t-bin" }]);
  });
});

describe("fmtAgo", () => {
  it("says how long ago a finished run was", () => {
    expect(VM.fmtAgo(3_000)).toBe("just now");
    expect(VM.fmtAgo(15 * 60_000)).toBe("15m ago");
    expect(VM.fmtAgo(2 * 3_600_000)).toBe("2h ago");
    expect(VM.fmtAgo(3 * 86_400_000)).toBe("3d ago");
    expect(VM.fmtAgo(-1)).toBe("—");
  });
});

describe("groupFields", () => {
  it("puts every visible field in exactly one section, in a fixed order", () => {
    for (const action of ACTIONS) {
      const groups = VM.groupFields(action as any, {});
      const keys = groups.flatMap((g: any) => g.fields.map((f: any) => f.key));
      expect(new Set(keys).size).toBe(keys.length);
      // same fields, re-ordered by section — nothing dropped, nothing invented
      expect(keys.slice().sort()).toEqual(VM.visibleFields(action as any, {}).map((f: any) => f.key).sort());
      const order = groups.map((g: any) => g.section);
      expect(order).toEqual(
        ["Trigger", "Details", "Limits", "Timing", "Advanced"].filter((s) => order.includes(s))
      );
    }
  });

  it("lets a field place itself, so a buying input is not filed as an override", () => {
    // `--slug` and `--token-id` are rare hints for a mint and the whole job for a
    // targeted buy. Filing both under "More options" is how a window ends up with no
    // visible way to answer the child's own refusal.
    const snipe: any = ACTIONS.find((a) => a.id === "snipe");
    const where = (key: string) =>
      VM.groupFields(snipe, {}).find((g: any) => g.fields.some((f: any) => f.key === key)).section;
    expect(where("tokenId")).toBe("Details");
    expect(where("slug")).toBe("Details");
    expect(where("target")).toBe("Details");
    // The rest of the collection-reading knobs stay where they were.
    expect(where("rarity")).toBe("Advanced");
    expect(where("gateway")).toBe("Advanced");
    // Reveal scan keeps its slug by key (folded): there it really is a hint. The
    // registry decides, so this is asserted on the registry rather than the render.
    const reveal: any = ACTIONS.find((a) => a.id === "reveal-scan");
    expect(reveal.fields.find((f: any) => f.key === "slug").section).toBeUndefined();
    expect(VM.sectionFor({ key: "slug" })).toBe("Advanced");
  });

  it("sends the ceiling to Limits and the rare overrides to Advanced", () => {
    const mints: any = ACTIONS.find((a) => a.id === "mints");
    const section = (key: string) => VM.groupFields(mints, {}).find((g: any) => g.fields.some((f: any) => f.key === key)).section;
    expect(section("maxPrice")).toBe("Limits");
    expect(section("target")).toBe("Details");
    expect(section("argsJson")).toBe("Advanced");
    expect(section("abiFile")).toBe("Advanced");
  });
});

describe("searchActions", () => {
  it("returns everything for an empty query", () => {
    expect(VM.searchActions(ACTIONS, "  ").length).toBe(ACTIONS.length);
  });

  it("ranks a name match above a summary mention", () => {
    const hits = VM.searchActions(ACTIONS, "auth").map((a: any) => a.id);
    expect(hits[0]).toBe("auth-scan");
    expect(hits).toContain("mints");
    expect(hits.indexOf("auth-scan")).toBeLessThan(hits.indexOf("mints"));
  });

  it("does not let a word in the blurb outrank a group that is named for it", () => {
    // "Volume sweep — thin liquidity vs mcap" is in Trade; typing "liq" means the
    // Liquidity group, not that action's description.
    const hits = VM.searchActions(ACTIONS, "liq").map((a: any) => a.id);
    // …and among equals the registry order holds: inspect, create, supply.
    expect(hits.slice(0, 3)).toEqual(["lp-inspect", "lp-create", "lp-supply"]);
    expect(hits.indexOf("volume-sweep")).toBeGreaterThan(2);
  });

  it("keeps registry order among equals and returns nothing for no match", () => {
    const ids = VM.searchActions(ACTIONS, "lp").map((a: any) => a.id);
    const order = ACTIONS.map((a) => a.id);
    expect(ids).toEqual(ids.slice().sort((a: string, b: string) => order.indexOf(a) - order.indexOf(b)));
    expect(VM.searchActions(ACTIONS, "zzzz")).toEqual([]);
  });
});

describe("groupActions", () => {
  it("keeps each group's registry order and drops nothing", () => {
    const groups = VM.groupActions(ACTIONS);
    expect(groups.flatMap((g: any) => g.actions).length).toBe(ACTIONS.length);
    for (const g of groups) {
      expect(g.actions.map((a: any) => a.id)).toEqual(ACTIONS.filter((a) => a.group === g.group).map((a) => a.id));
    }
  });
});

describe("visibleFields / showWhen", () => {
  it("hides a conditional field until its trigger is set", () => {
    const action = {
      fields: [
        { key: "a", label: "A", flag: "--a", type: "text" },
        { key: "b", label: "B", flag: "--b", type: "text", showWhen: { key: "a" } },
      ],
    };
    expect(VM.visibleFields(action, {}).map((f: any) => f.key)).toEqual(["a"]);
    expect(VM.visibleFields(action, { a: "x" }).map((f: any) => f.key)).toEqual(["a", "b"]);
  });

  it("honours an equals condition", () => {
    const field = { key: "b", label: "B", flag: "--b", type: "text", showWhen: { key: "a", equals: "yes" } };
    expect(VM.shouldAsk(field, { a: "no" })).toBe(false);
    expect(VM.shouldAsk(field, { a: "yes" })).toBe(true);
  });
});

describe("coerce / validate / collect", () => {
  const action = {
    fields: [
      { key: "target", label: "Contract", flag: null, type: "text", required: true },
      { key: "chain", label: "Chain", flag: "--chain", type: "select", required: true, options: [] },
      { key: "qty", label: "Quantity", flag: "--quantity", type: "number" },
      { key: "yes", label: "Skip prompt", flag: "--yes", type: "bool" },
      { key: "args", label: "Args", flag: "--args-json", type: "json" },
    ],
  };

  it("treats a blank as unset, never as an empty flag", () => {
    expect(VM.collect(action, { target: "0xabc", chain: "base", qty: "  ", args: "" })).toEqual({
      target: "0xabc",
      chain: "base",
    });
  });

  it("reports a missing required field by its label", () => {
    const errors = VM.validate(action, { target: "", chain: "" });
    expect(errors.target).toBe("Contract is required");
    expect(errors.chain).toBe("Chain is required");
    expect(VM.isReady(action, {})).toBe(false);
    expect(VM.isReady(action, { target: "0xabc" })).toBe(false); // chain still missing
    expect(VM.isReady(action, { target: "0xabc", chain: "base" })).toBe(true);
  });

  it("validates numbers and json at the edge", () => {
    expect(VM.validate(action, { target: "0xabc", chain: "base", qty: "twelve" }).qty).toMatch(/must be a number/);
    expect(VM.validate(action, { target: "0xabc", chain: "base", args: "[1]" }).args).toMatch(/JSON object/);
    expect(VM.validate(action, { target: "0xabc", chain: "base", args: "{oops" }).args).toMatch(/Args/);
    expect(VM.validate(action, { target: "0xabc", chain: "base", args: '{"a":1}' })).toEqual({});
  });

  it("keeps a true boolean and drops a false one", () => {
    expect(VM.collect(action, { target: "0xabc", chain: "base", yes: true }).yes).toBe(true);
    expect(VM.collect(action, { target: "0xabc", chain: "base", yes: false }).yes).toBeUndefined();
  });
});

describe("formatArgv", () => {
  it("prefixes the binary and quotes what a shell would", () => {
    expect(VM.formatArgv(["--mints", "0xabc"])).toBe("minter --mints 0xabc");
    expect(VM.formatArgv(["--at", "in 5 minutes"])).toBe("minter --at 'in 5 minutes'");
    expect(VM.formatArgv(["--label", "it's"])).toBe("minter --label 'it'\\''s'");
  });
});

describe("ansiSegments", () => {
  it("splits colour runs and closes them", () => {
    const segs = VM.ansiSegments("\u001b[32mgreen\u001b[39m plain");
    expect(segs[0].text).toBe("green");
    expect(segs[0].cls).toContain("fg-green");
    expect(segs[1].text).toBe(" plain");
    expect(segs[1].cls).toBe("");
  });

  it("handles bold, dim and combined codes", () => {
    const segs = VM.ansiSegments("\u001b[1;33mwarn\u001b[22m");
    expect(segs[0].cls).toContain("fg-yellow");
    expect(segs[0].cls).toContain("a-bold");
  });

  it("maps bright and 256-colour codes onto classes", () => {
    expect(VM.ansiSegments("\u001b[91mhi\u001b[0m")[0].cls).toContain("fg-red-bright");
    // 196 is pure red in the xterm cube; 244 is a mid grey.
    expect(VM.ansiSegments("\u001b[38;5;196mhi\u001b[0m")[0].cls).toMatch(/fg-red/);
    expect(VM.ansiSegments("\u001b[38;5;244mhi\u001b[0m")[0].cls).toMatch(/fg-(white|black)/);
  });

  it("keeps only the last rewrite of a carriage-return progress line", () => {
    const segs = VM.ansiSegments("10%\r55%\r100% done");
    expect(segs.map((s: any) => s.text).join("")).toBe("100% done");
  });

  it("survives cursor-movement escapes and uncoloured text", () => {
    expect(VM.stripAnsi("\u001b[2K\u001b[1Ghello")).toBe("hello");
    expect(VM.ansiSegments("plain")[0]).toEqual({ text: "plain", cls: "" });
    expect(VM.ansiSegments("")).toEqual([{ text: "", cls: "" }]);
  });
});

describe("parseTable", () => {
  const block = [
    "intro text",
    "  # | selector   | function             | note",
    "  1 | 0x49c26d34 | buy(uint256,uint256) | price 0.0005 ETH",
    "  2 | 0xa0712d68 | mint(uint256)        | —",
    "trailing prose",
  ];

  it("finds the table, drops the row-number column and keeps the last one", () => {
    const t = VM.parseTable(block);
    expect(t).not.toBeNull();
    expect(t!.header).toEqual(["selector", "function", "note"]);
    expect(t!.rows.length).toBe(2);
    expect(t!.rows[0]).toEqual(["0x49c26d34", "buy(uint256,uint256)", "price 0.0005 ETH"]);
  });

  it("ignores output that is not a table", () => {
    expect(VM.parseTable(["just words", "no pipes here", "12 | 34"])).toBeNull();
    expect(VM.parseTable([])).toBeNull();
  });

  it("pads ragged rows to the widest row so columns line up", () => {
    const t = VM.parseTable(["a | b | c | d", "1 | x | y", "2 | p | q | r | extra"]);
    const width = 5; // the widest row wins; nothing is truncated to fit the header
    expect(t!.header.length).toBe(width);
    for (const row of t!.rows) expect(row.length).toBe(width);
  });

  it("sees through colour codes", () => {
    const t = VM.parseTable(["\u001b[32mh1 | h2 | h3 | h4\u001b[39m", "\u001b[32mv1 | v2 | v3 | v4\u001b[39m"]);
    expect(t!.header).toEqual(["h1", "h2", "h3", "h4"]);
  });
});

// #{rank} out of the `--hot` table, padded exactly the way src/hot-cli.ts prints it.
const hotLine = (rank: number, address: string, name: string, type: string, mints: number, minters: number, cost: string, limit: string) =>
  `  ${String(rank).padStart(2)} ${address.padEnd(44)} ${name.padEnd(20)} ` +
  `${type.padEnd(10)} ${String(mints).padStart(5)} ${String(minters).padStart(8)}  ` +
  `${cost.padEnd(18)} ${limit}`;

const A1 = "0x2291D8128b1A5A4a4F0A9b1e1c9C6b3F1A2B3C4D";
const A2 = "0x8f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a";
const A3 = "0x5f2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
const HEAD = "  #  contract                                        name                  type       mints  minters  cost                 limit";

describe("parseReport", () => {
  const block = [
    "",
    "\u001b[1m\u001b[37mink-sepolia — 30m — top 3 by distinct minters\u001b[39m\u001b[22m",
    HEAD,
    "     limit = cap only (no wallet loaded, so minted count cannot be read)",
    hotLine(1, A1, "Pulls by Toadz", "seadrop", 42, 18, "0.001 ETH", "0/5"),
    hotLine(2, A2, "Test contract", "erc721", 12, 7, "0.002 ETH", "3/10"),
    hotLine(3, A3, "", "erc20-like", 3, 2, "unknown", "\u001b[31mEXHAUSTED\u001b[39m"),
    "",
    "trailing prose that is not a row",
  ];

  it("reads the ranked table the CLI printed, rank for rank", () => {
    const rows = VM.parseReport(block);
    expect(rows.map((r: { rank: number }) => r.rank)).toEqual([1, 2, 3]);
    expect(rows.map((r: { address: string }) => r.address)).toEqual([A1, A2, A3]);
    expect(rows[0]).toEqual({
      rank: 1,
      localRank: 1,
      chain: "ink-sepolia",
      chainId: null,
      window: "30m",
      address: A1,
      name: "Pulls by Toadz",
      type: "seadrop",
      mints: 42,
      minters: 18,
      cost: "0.001 ETH",
      limit: "0/5",
    });
  });

  it("keeps a nameless contract's type, and an exhausted cap as words", () => {
    const third = VM.parseReport(block)[2];
    expect(third.name).toBe("");
    expect(third.type).toBe("erc20-like");
    expect(third.limit).toBe("EXHAUSTED");
    expect(third.cost).toBe("unknown");
  });

  it("stops at the end of the table and ignores everything around it", () => {
    // Only three rows exist even though prose follows; the note under the header
    // and the flags line the CLI may print are not rows either.
    expect(VM.parseReport(block).length).toBe(3);
    const withFlags = [HEAD, hotLine(1, A1, "Foo", "erc721", 9, 4, "0.001 ETH", "0/5"), "     flags: new"];
    expect(VM.parseReport(withFlags).length).toBe(1);
  });

  it("reads a token table too, so tokens-hot can be picked from the window", () => {
    // The shape tokens-hot prints, copied from a real run: one buyers column and
    // three more numbers after it. Requiring "minters" in the header gave the
    // picker to `hot` alone; reading the shape off the row turned xfers and
    // decimals into a mint/minter pair and printed "8 minters · 8" for a token
    // with 8 buyers.
    const blockToken = [
      "ink — 15m — top 4 by distinct buyers (91 \u00d7 10-block pages)",
      "  #  contract (full CA)                        sym    name                  buyers  xfers  decimals  flags",
      `   1 ${A1} sento\u2026 Advanced Strategies\u2026 8      8      8        `,
      "     supply 8280 \u00b7 reserves unknown \u00b7 liquidity unknown",
      `   2 ${A2} sento\u2026 Boosted Yield USDC   2      2      6        `,
      "  flags are observations, not safety verdicts \u2014 verify liquidity first.",
      "",
    ];
    const rows = VM.parseReport(blockToken);
    expect(rows.map((r: { rank: number }) => r.rank)).toEqual([1, 2]);
    expect(rows.map((r: { address: string }) => r.address)).toEqual([A1, A2]);
    // 8 buyers, not "8 minters", and the extra columns are not a cost and a cap.
    expect(rows[0].count).toBe(8);
    expect(rows[0].minters).toBeNull();
    expect(rows[0].mints).toBeNull();
    expect(rows[0].cost).toBe("");
    expect(rows[0].limit).toBe("");
    expect(rows[0].name).toMatch(/Advanced Strategies/);
  });

  it("keeps the NFT shape it already had, cost and limit included", () => {
    const blockNft = [
      "ink \u2014 15m \u2014 top 2 by distinct minters",
      "  #  contract                                        name                  type       mints  minters  cost                 limit",
      "     limit = cap only (no wallet loaded, so minted count cannot be read)",
      "   1 0x79ad509dde317148c50a7a887b9a891083acfa84 Wobbly Walruses       ERC721       369      369  free                 1111/1111",
      "   2 0x646c6488da55233f0aab9e9061861ab6fffacd6d INKTERNS             ERC721       119      103  100000.0 ETH (guess: PRICE())  ?",
    ];
    const rows = VM.parseReport(blockNft);
    expect(rows.map((r: { minters: number | null }) => r.minters)).toEqual([369, 103]);
    expect(rows.map((r: { cost: string }) => r.cost)).toEqual(["free", "100000.0 ETH (guess: PRICE())"]);
    expect(rows.map((r: { limit: string }) => r.limit)).toEqual(["1111/1111", "?"]);
    // No buyers count on an NFT row, so the menu must not invent one.
    expect(rows[0].count).toBeUndefined();
  });

  it("returns nothing rather than guessing when there is no table", () => {
    expect(VM.parseReport([])).toEqual([]);
    expect(VM.parseReport(["minter --hot --chain ink-sepolia", "Nothing minted in this window."])).toEqual([]);
    // A table with no rows under it is a report of zero contracts, not a crash.
    expect(VM.parseReport([HEAD, ""])).toEqual([]);
  });

  it("reads a captured report from the real CLI, byte for byte", () => {
    // test/fixtures/hot-report-ink-sepolia.txt is `node dist/index.js --hot --chain
    // ink-sepolia --window 1h --top 5` with FORCE_COLOR=1 and the no-TTY refusal.
    // It caught a parser that read `erc721` as the type `erc` with 721 mints, which
    // a hand-padded fixture had hidden — so the real bytes stay in the suite.
    const raw = readFileSync(join(__dirname, "fixtures/hot-report-ink-sepolia.txt"), "utf8");
    const rows = VM.parseReport(raw.split("\n"));
    expect(rows.length).toBe(5);
    expect(rows.map((r: { type: string }) => r.type)).toEqual([
      "erc20-like",
      "erc20-like",
      "erc721",
      "erc20-like",
      "erc20-like",
    ]);
    expect(rows.map((r: { mints: number }) => r.mints)).toEqual([48, 3, 40, 23, 6]);
    expect(rows.map((r: { minters: number }) => r.minters)).toEqual([48, 2, 1, 1, 1]);
    expect(rows[2]).toEqual({
      rank: 3,
      localRank: 3,
      chain: "ink-sepolia",
      chainId: null,
      window: "1h",
      address: "0x1ce27c412f1ee86c048729617de56e23b4122a1e",
      name: "Perple Seas Ships",
      type: "erc721",
      mints: 40,
      minters: 1,
      cost: "unknown",
      limit: "cap ? · no wallet",
    });
  });


  it("numbers ranks across every table in a multi-chain run, the way --target does", () => {
    // `--hot --chain xlayer --chains ethereum --top 2` prints two tables. In a
    // terminal the menu after them numbers the rows 1..4 across both (src/hot-cli.ts
    // flattens the groups), so the second chain's first row is rank 3 — not 1. A
    // window that read each table's own numbers would target the wrong contracts,
    // and one that stopped at the first blank line could not see the second chain
    // at all.
    const transcript = [
      "",
      "\u001b[1m\u001b[37mxlayer (196) — 5m — top 2 by distinct minters\u001b[39m\u001b[22m",
      HEAD,
      "     limit = cap only (no wallet loaded, so minted count cannot be read)",
      hotLine(1, A1, "Wrapped OKB", "erc20-like", 804, 51, "unknown", "cap ? · no wallet"),
      "     flags: screen:unknown, rpc:4/4 answered",
      hotLine(2, A2, "", "unknown", 15, 15, "unknown", "cap ? · no wallet"),
      "",
      "\u001b[1m\u001b[37methereum (1) — 5m — top 2 by distinct minters\u001b[39m\u001b[22m",
      HEAD,
      "     limit = remaining/cap for 0x2291d81… · EXHAUSTED = 0 left · unknown = no getter",
      hotLine(1, A3, "Pulls", "seadrop", 40, 12, "0.001 ETH", "0/5"),
      "",
      "\u001b[31m❌ No TTY: pass --target <rank> (or 1,3 / 1-3 / all) to target contracts headlessly. Nothing was sent.\u001b[39m",
    ];
    const rows = VM.parseReport(transcript);
    expect(rows.map((r: { rank: number }) => r.rank)).toEqual([1, 2, 3]);
    expect(rows.map((r: { localRank: number }) => r.localRank)).toEqual([1, 2, 1]);
    expect(rows.map((r: { chain: string }) => r.chain)).toEqual(["xlayer", "xlayer", "ethereum"]);
    expect(rows.map((r: { chainId: number | null }) => r.chainId)).toEqual([196, 196, 1]);
    // A tick on the third row is the number the CLI's own menu would have offered.
    expect(rows[2].rank).toBe(3);
  });

  it("says which actions take ranks, from the registry rather than an id list", () => {
    const hot: any = ACTIONS.find((a: any) => a.id === "hot");
    const mints: any = ACTIONS.find((a: any) => a.id === "mints");
    const discover: any = ACTIONS.find((a: any) => a.id === "reveal-scan");
    expect(VM.targetsByRank(hot)).toBe(true);
    // `mints --target` is a contract address, so the picker must fill the field.
    expect(VM.targetsByRank(mints)).toBe(false);
    expect(VM.targetsByRank(discover)).toBe(false);
    expect(VM.targetsByRank(null)).toBe(false);
  });

  it("skips lines whose address is not a 40-digit 0x address", () => {
    const rows = VM.parseReport([
      HEAD,
      "   1 0xdeadbeef                        Short           erc721         1        1  0.001 ETH          0/5",
      hotLine(2, A2, "Real", "erc721", 1, 1, "0.001 ETH", "0/5"),
    ]);
    expect(rows.map((r: { address: string }) => r.address)).toEqual([A2]);
  });
});

describe("fmtDuration", () => {
  it("reads like a clock, not a float", () => {
    expect(VM.fmtDuration(null)).toBe("—");
    expect(VM.fmtDuration(240)).toBe("240ms");
    expect(VM.fmtDuration(4300)).toBe("4.3s");
    expect(VM.fmtDuration(42000)).toBe("42s");
    expect(VM.fmtDuration(125000)).toBe("2m 5s");
  });
});

describe("the docket's arithmetic", () => {
  it("counts tokens the way the CLI will", () => {
    // Bare quantity applies to every wallet…
    expect(VM.planTotals({ quantity: "2", wallets: "all" }, 3).tokens).toBe(6);
    expect(VM.planTotals({ quantity: "2", wallets: "3" }, 5).tokens).toBe(6);
    // …unset means one each…
    expect(VM.planTotals({}, 4).tokens).toBe(4);
    // …and per-wallet pairs are already a total.
    expect(VM.planTotals({ quantity: "1:2,3:4", wallets: "1,3" }, 3).tokens).toBe(6);
  });

  it("resolves wallet specs, and refuses to guess", () => {
    expect(VM.resolveWallets("all", 7)).toEqual({ count: 7, label: "all 7" });
    expect(VM.resolveWallets("all", null).count).toBeNull();
    expect(VM.resolveWallets("2", 7).count).toBe(2);
    // "the first 5" on a 3-wallet file is 3.
    expect(VM.resolveWallets("5", 3).count).toBe(3);
    expect(VM.resolveWallets("1,3,4", 7).count).toBe(3);
    expect(VM.resolveWallets("nonsense", 7).count).toBeNull();
  });

  it("agrees with the CLI about the spend ceiling, spec for spec", () => {
    // The window must never disagree with src/price-protection.ts about money.
    const specs = ["0.001", "0.001eth", "0.001/unit", "0.05total", "free", "0", "any", "1"];
    for (const spec of specs) {
      for (const units of [1, 3, 6]) {
        const cli = parsePriceSpec(spec, units)!;
        const win = VM.priceCeiling(spec, units);
        if (cli.isUnlimited) {
          expect(win.kind, spec).toBe("unlimited");
          continue;
        }
        expect(win.kind, `${spec} × ${units}`).toBe(cli.maxPriceWei === 0n ? "free" : "capped");
        expect(Number(win.totalEth), `${spec} × ${units}`).toBeCloseTo(Number(cli.maxPriceEth), 12);
        expect(Number(win.unitEth), `${spec} × ${units}`).toBeCloseTo(Number(cli.unitPriceEth), 12);
      }
    }
  });

  it("says the cap as a total, and names the per-unit when they differ", () => {
    const plan = VM.planTotals({ quantity: "2", wallets: "all", maxPrice: "0.001" }, 3);
    expect(plan.capText).toBe("0.006 ETH");
    expect(plan.capUnitText).toBe("0.001 ETH/unit");
    expect(VM.planTotals({ maxPrice: "0.05total" }, 3).capText).toBe("0.05 ETH");
    expect(VM.planTotals({ maxPrice: "free" }, 3).capText).toBe("free");
    expect(VM.planTotals({ maxPrice: "any" }, 3).capText).toBe("no ceiling");
    expect(VM.planTotals({}, 3).capText).toBeNull();
  });

  it("reads every --at shape the CLI accepts", () => {
    const now = Date.parse("2026-12-24T12:00:00Z");
    expect(VM.parseAt("in 30s", now)!.getTime()).toBe(now + 30_000);
    expect(VM.parseAt("in 5m", now)!.getTime()).toBe(now + 300_000);
    expect(VM.parseAt("in 2h", now)!.getTime()).toBe(now + 7_200_000);
    expect(VM.parseAt("1800000000", now)!.getTime()).toBe(1_800_000_000_000);
    expect(VM.parseAt("2026-12-24T16:00:00Z", now)!.getTime()).toBe(Date.parse("2026-12-24T16:00:00Z"));
    // A clock time reads in this machine's zone, and rolls to tomorrow if it is past.
    const clock = VM.parseAt("06:00", now)!;
    expect(clock.getHours()).toBe(6);
    expect(clock.getMinutes()).toBe(0);
    expect(clock.getTime()).toBeGreaterThan(now);
    // Rubbish is null, not a guess.
    for (const bad of ["soon", "next tuesday", "25:00", "in 5", ""]) expect(VM.parseAt(bad, now)).toBeNull();
  });

  it("counts down, and calls it due when it is", () => {
    expect(VM.fmtCountdown(12_000)).toBe("12s");
    expect(VM.fmtCountdown(252_000)).toBe("4m 12s");
    expect(VM.fmtCountdown(7_320_000)).toBe("2h 02m");
    expect(VM.fmtCountdown(0)).toBe("due");
    expect(VM.fmtCountdown(-5000)).toBe("due");
    expect(VM.fmtEth(0.0045)).toBe("0.0045");
    expect(VM.fmtEth(0)).toBe("0");
    expect(VM.fmtEth(12)).toBe("12");
  });

  it("carries the whole plan for one action", () => {
    const plan = VM.planTotals({ quantity: "2", wallets: "all", maxPrice: "0.001", at: "in 90s" }, 3);
    expect(plan).toMatchObject({ wallets: 3, tokens: 6, capText: "0.006 ETH", firesText: "1m 30s" });
    // "when it opens" has no clock, so no countdown to lie about.
    const open = VM.planTotals({ whenOpen: true }, 3);
    expect(open.firesText).toBe("when it opens");
    expect(open.firesInMs).toBeNull();
  });
});

// The phase menu: the report's blocks, read back as rows a person can tick.
// Copied from a real `--scatter pilk` run — free mint is sold out, public can mint.
const SCATTER_PHASES = [
  "All phases for pilk (Scatter)",
  "  Chain:      Ethereum",
  "  Phase 1: free mint",
  "  ──────────────────────────────────────────────────────────────",
  "    Window:      01/01/2027, 11:00:00 AM UTC → open-ended",
  "    Status:      SOLD OUT — window open, 500/500 claimed",
  "    Price:       free × 5 per wallet",
  "    Allocation:  500/500 used — 0 left",
  "    You can mint: 0 — this phase's allocation is used up",
  "  Phase 2: public",
  "  ──────────────────────────────────────────────────────────────",
  "    Window:      01/01/2027, 11:20:00 AM UTC → open-ended",
  "    Status:      LIVE — 1424 of 1427 left, 15 for this wallet",
  "    Price:       0.00306 ETH × 15 per wallet",
  "    Allocation:  3/1427 used — 1424 left",
  "    You can mint: 15",
  "  1 of 2 phase(s) can mint right now.",
];

describe("the Scatter phase menu", () => {
  it("reads every phase, with the status the run printed", () => {
    const rows = VM.parsePhaseRows(SCATTER_PHASES);
    expect(rows.map((r: any) => r.index)).toEqual([1, 2]);
    expect(rows[0].name).toBe("free mint");
    expect(rows[0].status).toBe("SOLD OUT — window open, 500/500 claimed");
    expect(rows[1].status).toBe("LIVE — 1424 of 1427 left, 15 for this wallet");
    expect(rows[1].price).toBe("0.00306 ETH × 15 per wallet");
  });

  it("decides can-mint from the run's own `You can mint`, never by re-deriving", () => {
    const rows = VM.parsePhaseRows(SCATTER_PHASES);
    expect(rows[0].usable).toBe(false);
    expect(rows[1].usable).toBe(true);
  });

  it("keeps a phase that cannot mint on the menu, marked — it answers 'why not?'", () => {
    const rows = VM.parsePhaseRows(SCATTER_PHASES);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveProperty("status");
  });

  it("is what the registry's Scatter action reports", () => {
    const rows = VM.reportRows(actionById("scatter"), SCATTER_PHASES);
    expect(rows.map((r: any) => r.name)).toEqual(["free mint", "public"]);
  });

  it("is the field --phase reads, so a tick becomes the command", () => {
    const plan = actionById("scatter").pick!;
    expect(plan.kind).toBe("phase");
    expect(plan.writes).toBe("phase");
    // A field that takes one value cannot hold two phases.
    expect(plan.many).toBe(false);
    expect(plan.primary).toBe("fill");
  });
});

// Two selector tables, numbered independently — and only one of them `--select`
// can address.
//
// The bug: `--mints` on a contract with no mint catalog still printed the 53-row
// dispatch surface, the window parsed it as the menu, and a tick wrote `--select 3`
// — which means the third row of the CATALOG, a table that was empty. A control that
// produces an argv the CLI reads as something else.
describe("selector tables in the window", () => {
  const SURFACE = [
    "All selectors on Ink (ink) · 0x28a2…",
    "  # | selector   | function | bucket | source | probe | note",
    "    1 | 0x095ea7b3 | approve(address,uint256) | deployed-unnamed | bytecode-push4 | revert-data |",
    "    2 | 0x18160ddd | totalSupply() | deployed-unnamed | bytecode-push4 | ok |",
  ];
  const CATALOG = [
    "Mint selectors on Ink (2 found)",
    "  # | selector | function | class | status | stage | price | note",
    "   1 | 0x5aa6fe17 | mintEarly(uint256,bytes32[]) | needs merkle proof | GATED | GATED | 0 | needs a proof",
    "   2 | 0xbce6d672 | openMint() | public-shaped (no pr…) | UNKNOWN | UNKNOWN | 0 | missing revert data",
  ];

  it("offers nothing to --select when the run found no mint catalog", () => {
    expect(VM.reportRows(actionById("mints"), SURFACE)).toHaveLength(0);
  });

  it("offers the catalog, and only the catalog, when there is one", () => {
    const rows = VM.reportRows(actionById("mints"), [...SURFACE, "", ...CATALOG]);
    expect(rows.map((r: any) => r.rank)).toEqual([1, 2]);
    expect(rows[0].signature).toBe("mintEarly(uint256,bytes32[])");
  });

  it("still offers the dispatch surface for the action that reports it", () => {
    const rows = VM.reportRows(actionById("selectors"), SURFACE);
    expect(rows.map((r: any) => r.selector)).toEqual(["0x095ea7b3", "0x18160ddd"]);
  });
});

