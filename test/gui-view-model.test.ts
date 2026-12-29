// The window's pure logic. It runs as a classic script in the app, so it is
// loaded here through its UMD shim — the same file, not a copy.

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
      expect(order).toEqual(["Details", "Limits", "Timing", "Advanced"].filter((s) => order.includes(s)));
    }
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
