// ── The window's trigger control ─────────────────────────────────────────────
//
// `--token-buy` grew two ways to wait (docs/tui-flow.md §17). The window could have
// offered them as a checkbox beside a number, and then the operator would have to know
// which flag wins; instead the form asks the question the CLI asks — when should this
// buy — and each answer contributes its own tokens.
//
// Three things are worth pinning, and each has bitten this window before:
//
//   1. The preview under the form and the argv the child receives are the SAME rule.
//      They were two implementations once, and `tokens-ape` previewed as
//      `minter --chain ink` while the run would have been correct.
//   2. "Now" is the default, so an operator who never touches the control gets exactly
//      the one-shot buy this action has always been.
//   3. The ceiling the window prints is the tolerance the sniper enforces. A window
//      that promised 5% while the CLI refused at 3% would be lying about the number
//      the whole decision rests on.
import { describe, expect, it } from "vitest";
import VM from "../src/gui/app/renderer/view-model.js";
import { actionsWithFlags, buildArgv } from "../src/gui/actions";
import { SNIPE_TOLERANCE_PCT } from "../src/token-snipe";

const buy = () => actionsWithFlags().find((a) => a.id === "token-buy")!;
const TOKEN = "0x532f27101965dd16442e59d40670faf5ebb142e4";

const values = (over: Record<string, unknown> = {}) => ({
  target: TOKEN,
  chain: "base",
  amount: "0.0002",
  yes: true,
  ...over,
});

/** What the window's own preview would show, built from the same field rule. */
function previewArgv(v: Record<string, unknown>): string[] {
  const action = buy();
  const collected = VM.collect(action as any, v);
  const argv: string[] = [];
  for (const field of VM.visibleFields(action as any, collected)) {
    for (const token of VM.argvFor(field as any, collected)) argv.push(token);
  }
  if (action.commandFlag) argv.unshift(action.commandFlag);
  return argv;
}

describe("the trigger control says when, and the command says it too", () => {
  it("offers exactly the answers the CLI has", () => {
    const field: any = buy().fields.find((f) => f.key === "mode")!;
    expect(field.type).toBe("choice");
    expect(field.choices.map((c: any) => c.label)).toEqual(["Now", "First pool", "At a market cap"]);
  });

  it("buys now when the operator never touches it", () => {
    expect(buildArgv(buy(), values()).argv).toEqual(previewArgv(values()));
    expect(buildArgv(buy(), values()).argv).not.toContain("--wait");
    expect(buildArgv(buy(), values()).argv).not.toContain("--mcap");
  });

  it("waits for the first pool", () => {
    const argv = buildArgv(buy(), values({ mode: "pool" })).argv;
    expect(argv).toContain("--wait");
    expect(argv).toEqual(previewArgv(values({ mode: "pool" })));
  });

  it("fires at a market cap", () => {
    const argv = buildArgv(buy(), values({ mode: "mcap", mcap: "250000" })).argv;
    expect(argv[argv.indexOf("--mcap") + 1]).toBe("250000");
    expect(argv).toEqual(previewArgv(values({ mode: "mcap", mcap: "250000" })));
  });

  it("refuses a market-cap mode with no number, rather than buying now", () => {
    // The dangerous failure: a form that silently dropped back to a one-shot buy
    // because the number was blank would spend at the wrong moment and look correct.
    expect(() => buildArgv(buy(), values({ mode: "mcap" }))).toThrow(/Market cap target/);
    expect(VM.isReady(buy() as any, values({ mode: "mcap" }))).toBe(false);
    expect(VM.isReady(buy() as any, values({ mode: "mcap", mcap: "250000" }))).toBe(true);
  });

  it("hides the market-cap number unless that is the chosen answer", () => {
    const keys = (v: Record<string, unknown>) =>
      VM.visibleFields(buy() as any, VM.collect(buy() as any, v)).map((f: any) => f.key);
    expect(keys(values())).not.toContain("mcap");
    expect(keys(values({ mode: "pool" }))).not.toContain("mcap");
    expect(keys(values({ mode: "mcap" }))).toContain("mcap");
  });
});

describe("the press says what it will do", () => {
  const facts = (v: Record<string, unknown>) => VM.triggerFacts(buy() as any, v);

  it("hold to snipe while something is being waited for", () => {
    expect(facts(values()).waiting).toBe(false);
    expect(facts(values()).runLabel).toBe(null);
    expect(facts(values({ mode: "pool" })).runLabel).toBe("hold to snipe");
    expect(facts(values({ mode: "mcap", mcap: "250000" })).runLabel).toBe("hold to snipe");
  });

  it("prints the ceiling the tolerance implies, in money", () => {
    const f = facts(values({ mode: "mcap", mcap: "250000" }));
    expect(f.waiting).toBe(true);
    expect(f.verdict).toContain("$250,000");
    expect(f.verdict).toContain("$262,500");
    expect(f.deadline).toBe("No deadline — Ctrl-C, or Stop, ends the wait.");
  });

  it("says there is nothing to wait for when the target is blank", () => {
    expect(facts(values({ mode: "mcap" })).verdict).toContain("Set a market cap target");
  });

  it("uses the sniper's own tolerance, not a second number", () => {
    expect(VM.SNIPE_TOLERANCE_PCT).toBe(SNIPE_TOLERANCE_PCT);
    // 250,000 × 1.05 = 262,500 — computed from the CLI's constant, so a change to one
    // side fails here rather than in the operator's head at the worst moment.
    const ceiling = 250_000 * (1 + SNIPE_TOLERANCE_PCT / 100);
    expect(facts(values({ mode: "mcap", mcap: "250000" })).verdict).toContain(
      "$" + Math.round(ceiling).toLocaleString("en-US")
    );
  });
});
