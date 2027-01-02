// ── The TUI is a third surface, and it does not get its own copy of the truth ──
//
// The menu reads ACTIONS and buildArgv from the same registry the window uses, so
// a new flag is expressible in both the moment it is a field. "It inherits it" is
// exactly the kind of claim that rots: the day a field type appears that the menu
// cannot ask, nothing fails until a user picks that action and the run goes out
// with the flag missing. So the invariant is asserted here, and the recent
// additions (challenge minting, discovery-vs-probe, clone probing, scan chain
// check) are each driven through the same builder the menu uses.

import { describe, expect, it } from "vitest";
import { ACTIONS, buildArgv, type GuiAction } from "../src/gui/actions";
import { coerceAnswer, groupedActions, shouldAsk } from "../src/gui/tui";

const action = (id: string): GuiAction => {
  const found = ACTIONS.find((a) => a.id === id);
  if (!found) throw new Error(`no action "${id}"`);
  return found;
};

describe("every field in the registry is a field the menu can ask", () => {
  const askable = new Set(["text", "number", "bool", "select", "json", "secret", "choice"]);

  it("uses no field type the menu would silently skip", () => {
    const used = new Map<string, string>();
    for (const a of ACTIONS) for (const f of a.fields) used.set(f.type, `${a.id}.${f.key}`);
    const unaskable = [...used].filter(([type]) => !askable.has(type));
    expect(unaskable, `menu cannot ask: ${unaskable.map(([t, where]) => `${t} (${where})`).join(", ")}`).toEqual([]);
  });

  it("reaches every action from the grouped menu, exactly once", () => {
    const seen = groupedActions(ACTIONS).flatMap((g) => g.actions.map((a) => a.id));
    expect(seen.sort()).toEqual(ACTIONS.map((a) => a.id).sort());
  });
});

describe("the recent flags, built the way the menu builds them", () => {
  it("challenge: URL is positional, count and dry-run are flags", () => {
    const { argv } = buildArgv(action("challenge"), {
      url: "https://nullsector.online",
      count: "2",
      dryRun: true,
    });
    expect(argv).toEqual(["--challenge", "https://nullsector.online", "--count", "2", "--dry-run"]);
  });

  it("challenge: a blank URL is refused rather than run", () => {
    expect(() => buildArgv(action("challenge"), { url: "" })).toThrow(/URL is required/);
  });

  it("selectors: probe rows and the probe target both reach argv", () => {
    const { argv } = buildArgv(action("selectors"), {
      target: "0x7d821f0eccadd5eaee4bcab6ddc5b51aa113601a",
      chain: "ink",
      probe: "4,0x18160ddd",
      probeVia: "implementation",
    });
    expect(argv).toEqual([
      "--selectors", "0x7d821f0eccadd5eaee4bcab6ddc5b51aa113601a",
      "--chain", "ink",
      "--probe", "4,0x18160ddd",
      "--probe-via", "implementation",
    ]);
  });

  it("selectors: an untouched probe field omits the flag, so discovery stays discovery", () => {
    const { argv } = buildArgv(action("selectors"), {
      target: "0x7d821f0eccadd5eaee4bcab6ddc5b51aa113601a",
      chain: "ink",
    });
    expect(argv.join(" ")).not.toContain("--probe");
  });

  it("selectors: a blank probe answer from the menu never starts a child waiting on stdin", () => {
    // The menu owns the terminal. A bare `--probe` makes the CLI ask which rows,
    // so an empty answer must vanish rather than travel as an empty argument.
    const typed = coerceAnswer({ key: "probe", label: "Probe", flag: "--probe", type: "text" }, "   ");
    expect(typed.value).toBe("");
    const { argv } = buildArgv(action("selectors"), { target: "0xabc", chain: "ink", probe: typed.value });
    expect(argv).not.toContain("--probe");
  });

  it("scan: the chain check can be turned off from the menu", () => {
    const { argv } = buildArgv(action("scan"), { target: "https://mathglyphs.xyz/", noChains: true, timeout: "15000" });
    expect(argv).toEqual(["--scan", "https://mathglyphs.xyz/", "--timeout", "15000", "--no-chains"]);
  });

  it("scan: the check is on unless it is asked to be off", () => {
    const { argv } = buildArgv(action("scan"), { target: "https://mathglyphs.xyz/" });
    expect(argv).toEqual(["--scan", "https://mathglyphs.xyz/"]);
  });
});

describe("conditions the menu honours", () => {
  it("asks every field of the challenge action that has no condition", () => {
    const challenge = action("challenge");
    for (const field of challenge.fields) {
      expect(shouldAsk(field, {}), `${field.key} should be asked`).toBe(true);
    }
  });

  it("marks the challenge run as one that can send", () => {
    // A form that cannot say "yes, send" is a form that cannot finish the run.
    const challenge = action("challenge");
    expect(challenge.canSend).toBe(true);
    expect(challenge.needsWalletPass).toBe(true);
  });
});

// ── A scripted pass through the menu's own collector ────────────────────────
//
// collectValues is what the menu uses to turn typed answers into a form, so this
// is the closest thing to "a user picked Challenge mint in the TUI" that needs no
// terminal: same function, injected I/O, real registry.
import { collectValues, type TuiIo } from "../src/gui/tui";

interface Harness {
  io: Partial<TuiIo>;
  asked: string[];
  chosen: string[];
}

function harness(
  answers: [RegExp, string][],
  picks: Record<string, unknown> = {}
): Harness {
  const asked: string[] = [];
  const chosen: string[] = [];
  return {
    asked,
    chosen,
    io: {
      isTty: () => true,
      say: () => {},
      // Matched by prompt text, never by position: the selectors form asks ABI
      // file/URL before probe, and a positional stub fills the wrong field while
      // the test still passes.
      ask: async (prompt: string) => {
        asked.push(prompt);
        const hit = answers.find(([re]) => re.test(prompt));
        return hit ? hit[1] : "";
      },
      yesNo: async () => false,
      choose: async <T,>(title: string, choices: { value: T }[]) => {
        chosen.push(title.trim());
        // Pick the option that matches a scripted value, else the first.
        const wanted = Object.entries(picks).find(([k]) => title.includes(k))?.[1];
        const hit = choices.find((c) => c.value === wanted);
        return (hit ?? choices[0]).value;
      },
      run: async () => 0,
    },
  };
}

describe("the menu asks the new fields, and builds the same argv", () => {
  // Answers are matched by prompt text, not by position: the selectors form asks
  // ABI file/URL before probe, and a sequence-based stub would silently fill the
  // wrong field while the test still passed.
  it("challenge: URL, count and chain reach argv exactly as typed", async () => {
    const h = harness(
      // The count field is per-wallet now (a fleet run gives each wallet its own
      // goal), so the label the menu prints changed with the behaviour.
      [[/Site or API URL/, "https://nullsector.online"], [/Mints per wallet/, "2"]],
      { "Chain": "ink" }
    );
    const values = await collectValues(action("challenge"), h.io as TuiIo);
    expect(h.asked[0]).toContain("Site or API URL");
    expect(buildArgv(action("challenge"), values).argv).toEqual([
      "--challenge", "https://nullsector.online", "--count", "2", "--chain", "ink",
    ]);
    // The fleet fields exist and stay out of argv when untouched: an empty form
    // must not invent --parallel or --for.
    expect(h.asked.some((q) => /wallets at once/i.test(q))).toBe(true);
    expect(h.asked.some((q) => /keep firing/i.test(q))).toBe(true);
  });

  it("selectors: probe rows and the implementation as call target", async () => {
    const h = harness(
      [[/Contract \*/, "0x7d821f0eccadd5eaee4bcab6ddc5b51aa113601a"], [/Probe \(call\)/, "4,0x18160ddd"]],
      { "Chain": "ink", "Send the probes to": "implementation" }
    );
    const values = await collectValues(action("selectors"), h.io as TuiIo);
    // The select is really offered — with an empty first option, so an untouched
    // form says nothing rather than "--probe-via address".
    expect(h.chosen).toContain("Send the probes to");
    expect(buildArgv(action("selectors"), values).argv).toEqual([
      "--selectors", "0x7d821f0eccadd5eaee4bcab6ddc5b51aa113601a",
      "--chain", "ink",
      "--probe", "4,0x18160ddd",
      "--probe-via", "implementation",
    ]);
  });

  it("selectors: an untouched form emits no probe at all", async () => {
    const h = harness([[/Contract/, "0x7d821f0eccadd5eaee4bcab6ddc5b51aa113601a"]], { "Chain": "ink" });
    const values = await collectValues(action("selectors"), h.io as TuiIo);
    const argv = buildArgv(action("selectors"), values).argv.join(" ");
    expect(argv).not.toContain("--probe");
  });

  it("scan: the chain check is on unless the switch is ticked", async () => {
    const h = harness([[/URL/, "https://mathglyphs.xyz/"]]);
    const values = await collectValues(action("scan"), h.io as TuiIo);
    expect(buildArgv(action("scan"), values).argv).toEqual(["--scan", "https://mathglyphs.xyz/"]);
  });
});
