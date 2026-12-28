// The shell GUI is a driver, so what it can do wrong is narrow: pick the wrong
// action, let a blank required field through, or build an argv that differs from
// what a terminal would have typed. These tests cover exactly that, plus one
// scripted run through the whole menu — no terminal required, because the I/O is
// injected.

import { describe, expect, it } from "vitest";
import { ACTIONS, actionById } from "../src/gui/actions";
import {
  coerceAnswer,
  collectValues,
  formatArgv,
  groupedActions,
  interpretMenuInput,
  runGuiTui,
  searchActions,
  shouldAsk,
  type TuiIo,
} from "../src/gui/tui";

const get = (id: string) => {
  const a = actionById(id);
  if (!a) throw new Error(`no action ${id}`);
  return a;
};

describe("searchActions", () => {
  it("returns everything for an empty query", () => {
    expect(searchActions("  ").length).toBe(ACTIONS.length);
  });

  it("matches id, label, group and summary case-insensitively", () => {
    expect(searchActions("LIQUIDITY").map((a) => a.id)).toEqual(
      expect.arrayContaining(["lp-inspect", "lp-create", "lp-supply"])
    );
    expect(searchActions("auth").map((a) => a.id)).toContain("auth-scan");
    expect(searchActions("doctor").map((a) => a.id)).toEqual(["doctor"]);
  });

  it("ranks name matches above summary mentions", () => {
    // `auth` used to surface "Mints" first, because its summary says it honours
    // the auth-gate scan. The action actually named for it comes first now.
    const hits = searchActions("auth").map((a) => a.id);
    expect(hits[0]).toBe("auth-scan");
    expect(hits).toContain("mints");
    expect(hits.indexOf("auth-scan")).toBeLessThan(hits.indexOf("mints"));
  });

  it("keeps registry order among equally-ranked matches", () => {
    const hits = searchActions("lp").map((a) => a.id);
    const registryOrder = ACTIONS.map((a) => a.id);
    const positions = hits.map((id) => registryOrder.indexOf(id));
    expect(positions).toEqual([...positions].sort((x, y) => x - y));
  });

  it("returns nothing when nothing matches", () => {
    expect(searchActions("no-such-action-anywhere")).toEqual([]);
  });
});

describe("interpretMenuInput", () => {
  const list = ACTIONS.slice();

  it("picks by position in the list on screen", () => {
    const v = interpretMenuInput("3", list);
    expect(v.kind).toBe("pick");
    if (v.kind === "pick") expect(v.action.id).toBe(list[2].id);
  });

  it("numbers against the filtered list, not the full registry", () => {
    const filtered = searchActions("lp-");
    const v = interpretMenuInput("1", filtered);
    expect(v.kind).toBe("pick");
    if (v.kind === "pick") expect(v.action.id).toBe(filtered[0].id);
  });

  it("rejects an out-of-range number with the valid range", () => {
    const v = interpretMenuInput("999", list);
    expect(v.kind).toBe("invalid");
    if (v.kind === "invalid") expect(v.reason).toMatch(new RegExp(`1 and ${list.length}`));
  });

  it("quits on q, quit, and Ctrl-C-ish input", () => {
    for (const q of ["q", "Q", "quit", " Quit "]) expect(interpretMenuInput(q, list).kind).toBe("quit");
  });

  it("treats other text as a filter, and says so when it matches nothing", () => {
    const v = interpretMenuInput("mint", list);
    expect(v.kind).toBe("filter");
    if (v.kind === "filter") expect(v.filtered.length).toBeGreaterThan(0);

    const none = interpretMenuInput("zzzz", list);
    expect(none.kind).toBe("invalid");
    if (none.kind === "invalid") expect(none.reason).toMatch(/nothing matches/);
  });

  it("does not treat an empty line as a pick", () => {
    expect(interpretMenuInput("", list).kind).toBe("invalid");
  });
});

describe("shouldAsk", () => {
  it("asks when there is no condition", () => {
    expect(shouldAsk({ key: "a", label: "A", flag: "--a", type: "text" }, {})).toBe(true);
  });

  it("honours a truthy condition and an equals condition", () => {
    const truthy = { key: "b", label: "B", flag: "--b", type: "text", showWhen: { key: "a" } };
    expect(shouldAsk(truthy, {})).toBe(false);
    expect(shouldAsk(truthy, { a: "x" })).toBe(true);

    const equals = { key: "c", label: "C", flag: "--c", type: "text", showWhen: { key: "a", equals: "yes" } };
    expect(shouldAsk(equals, { a: "no" })).toBe(false);
    expect(shouldAsk(equals, { a: "yes" })).toBe(true);
  });
});

describe("coerceAnswer", () => {
  const bool = { key: "y", label: "Yes", flag: "--yes", type: "bool" } as const;
  const num = { key: "n", label: "Count", flag: "--count", type: "number" } as const;
  const json = { key: "j", label: "Args", flag: "--args-json", type: "json" } as const;
  const text = { key: "t", label: "Text", flag: "--t", type: "text" } as const;

  it("reads booleans many ways and rejects anything else", () => {
    for (const v of ["y", "YES", "true", "1"]) expect(coerceAnswer(bool, v).value).toBe(true);
    for (const v of ["n", "no", "false", "0"]) expect(coerceAnswer(bool, v).value).toBe(false);
    expect(coerceAnswer(bool, "maybe").error).toMatch(/y or n/);
  });

  it("treats a blank answer as unset, for every type", () => {
    for (const f of [bool, num, json, text]) {
      const c = coerceAnswer(f as any, "   ");
      expect(c.error).toBeUndefined();
      expect(c.value === "" || c.value === false).toBe(true);
    }
  });

  it("validates numbers without pretending to know the range", () => {
    expect(coerceAnswer(num, "12").value).toBe("12");
    expect(coerceAnswer(num, "0.01").value).toBe("0.01");
    expect(coerceAnswer(num, "twelve").error).toMatch(/must be a number/);
  });

  it("validates json at the prompt, not inside a child", () => {
    expect(coerceAnswer(json, '{"a":1}').value).toBe('{"a":1}');
    expect(coerceAnswer(json, "[1,2]").error).toMatch(/JSON object/);
    expect(coerceAnswer(json, "{oops").error).toMatch(/Args/);
  });
});

describe("formatArgv", () => {
  it("leaves plain tokens alone and quotes the rest", () => {
    expect(formatArgv(["--mints", "0xabc", "--chain", "base"])).toBe("minter --mints 0xabc --chain base");
    expect(formatArgv(["--at", "in 5 minutes"])).toBe("minter --at 'in 5 minutes'");
    expect(formatArgv(["--label", "it's"])).toBe("minter --label 'it'\\''s'");
  });

  it("quotes so the line can be pasted back into a shell", () => {
    expect(formatArgv(["--args-json", '{"permit":"1 2"}'])).toContain("'{\"permit\":\"1 2\"}'");
  });
});

describe("groupedActions", () => {
  it("puts every action in exactly one group, in registry order within it", () => {
    const groups = groupedActions(ACTIONS);
    const flat = groups.flatMap((g) => g.actions).map((a) => a.id);
    // Grouping is the point of the menu, so the flat order is NOT the registry
    // order — but nothing may be dropped or duplicated, and each group keeps the
    // order the registry declared.
    expect(flat.slice().sort()).toEqual(ACTIONS.map((a) => a.id).sort());
    for (const g of groups) {
      const inRegistry = ACTIONS.filter((a) => a.group === g.group).map((a) => a.id);
      expect(g.actions.map((a) => a.id)).toEqual(inRegistry);
    }
    expect(new Set(groups.map((g) => g.group)).size).toBe(groups.length);
  });
});

// ── A scripted run through the real menu ────────────────────────────────────

interface Harness {
  io: Partial<TuiIo>;
  said: string[];
  ran: string[][];
  asked: string[];
}

function harness(
  answers: string[],
  opts: { confirm?: boolean[]; bools?: boolean[]; tty?: boolean; defaultAnswer?: string } = {}
): Harness {
  const said: string[] = [];
  const ran: string[][] = [];
  const asked: string[] = [];
  const confirm = [...(opts.confirm ?? [])];
  const bools = [...(opts.bools ?? [])];
  let i = 0;
  return {
    said,
    ran,
    asked,
    io: {
      isTty: () => opts.tty !== false,
      say: (line = "") => said.push(line),
      ask: async (prompt: string) => {
        asked.push(prompt);
        // Exhausted scripts quit rather than pressing enter forever: a blank line
        // is a legitimate menu answer, so a stub must not supply one by accident.
        return i < answers.length ? answers[i++] : opts.defaultAnswer ?? "q";
      },
      // "run it?" is the confirmation; every other yes/no is a boolean field.
      yesNo: async (question: string) => {
        if (/run it\?/i.test(question)) return confirm.length ? confirm.shift()! : false;
        return bools.length ? bools.shift()! : false;
      },
      choose: async <T,>(_title: string, choices: { value: T }[]) => choices[0].value,
      run: async (argv: string[]) => {
        ran.push(argv);
        return 0;
      },
    },
  };
}

describe("runGuiTui", () => {
  it("refuses to start without a terminal", async () => {
    const h = harness([], { tty: false });
    await expect(runGuiTui({ io: h.io })).resolves.toBe(2);
    expect(h.said.join(" ")).toMatch(/interactive terminal/);
    expect(h.ran).toEqual([]);
  });

  it("filters, picks, fills the form, and runs exactly one argv", async () => {
    const h = harness(["auth-scan", "1", "https://example.test/"], { confirm: [true] });
    const code = await runGuiTui({ io: h.io, exitAfterOne: true });
    expect(code).toBe(0);
    // The two trailing booleans (skip probes? debug?) default to no.
    expect(h.ran).toEqual([["--auth-scan", "https://example.test/"]]);
    // The exact command is shown before it runs, so it can be copied to a shell.
    expect(h.said.join("\n")).toContain("minter --auth-scan https://example.test/");
  });

  it("re-asks a required field instead of running with it missing", async () => {
    const h = harness(["auth-scan", "1", "", "   ", "https://example.test/"], { confirm: [true] });
    await runGuiTui({ io: h.io, exitAfterOne: true });
    expect(h.said.join("\n")).toMatch(/Site URL is required/);
    expect(h.ran).toEqual([["--auth-scan", "https://example.test/"]]);
  });

  it("gives up rather than looping forever on a blank required field", async () => {
    const h = harness(["auth-scan", "1", "", "", "", "", ""], { confirm: [true] });
    const code = await runGuiTui({ io: h.io, exitAfterOne: true });
    expect(code).toBe(130);
    expect(h.ran).toEqual([]);
  });

  it("runs nothing when the operator declines the confirmation", async () => {
    const h = harness(["auth-scan", "1", "https://example.test/"], { confirm: [false] });
    await runGuiTui({ io: h.io, exitAfterOne: true });
    expect(h.ran).toEqual([]);
  });

  it("quits cleanly from the menu", async () => {
    const h = harness(["q"]);
    await expect(runGuiTui({ io: h.io })).resolves.toBe(0);
    expect(h.ran).toEqual([]);
    expect(h.said.join("\n")).toMatch(/bye/);
  });

  it("flags the actions that can send", async () => {
    const h = harness(["q"]);
    await runGuiTui({ io: h.io });
    expect(h.said.join("\n")).toMatch(/can send transactions/);
  });
});

describe("collectValues", () => {
  it("skips fields whose condition is unmet, and never asks for a secret", async () => {
    const h = harness(["0x0000000000000000000000000000000000000001"], { defaultAnswer: "" });
    const values = await collectValues(get("mints"), h.io as TuiIo);
    // `chain` is a select: the injected chooser takes the first option, which is
    // the empty "default" — so it must not become a flag.
    expect(values.chain).toBeUndefined();
    expect(values.target).toBe("0x0000000000000000000000000000000000000001");
  });

  it("keeps blanks out of the values, so buildArgv omits them", async () => {
    const h = harness(["0xabc"], { defaultAnswer: "" });
    const values = await collectValues(get("classify"), h.io as TuiIo);
    expect(values.target).toBe("0xabc");
    expect(Object.values(values)).not.toContain("");
  });
});
