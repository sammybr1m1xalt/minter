// ── One rule decides what a field contributes ───────────────────────────────
//
// The terminal menu always sent only the fields that apply — `collectValues` asks
// what `shouldAsk` allows. The argv builder did not: it emitted any field that had a
// value, whether or not it applied, so a pick carried the scan's `--window 15m` and
// `--top 20` into a run that would never scan. Two spellings of "does this field
// apply" is how that happened.
//
// Now `fieldApplies` in the registry is the rule, the menu delegates to it, and the
// window keeps an evaluator over the same data the payload carries (it has to answer
// as the operator types). The last test here is the one that matters: the two must
// agree, or the form and the command drift apart again.
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

import {
  actionById,
  buildArgv,
  fieldApplies,
  targetShape,
  type ActionField,
} from "../src/gui/actions";
import { shouldAsk as menuShouldAsk } from "../src/gui/tui";

const require = createRequire(import.meta.url);
const VM = require("../src/gui/app/renderer/view-model.js");

const A = "0xc8113a5afc37a8c9772bd22c4fbf79a07f1a48a0";
const B = "0xb65d92c3717badcfcdde18739a0a1e0875e46c5f";

describe("what a target is", () => {
  it("nothing, when nothing is typed", () => {
    expect(targetShape("")).toBeNull();
    expect(targetShape("   ")).toBeNull();
    expect(targetShape(undefined)).toBeNull();
  });

  it("addresses, when every part is one", () => {
    expect(targetShape(A)).toBe("address");
    expect(targetShape(`${A},${B}`)).toBe("address");
    expect(targetShape(` ${A} `)).toBe("address");
  });

  it("ranks otherwise — a rank, a range, all, or a mix", () => {
    expect(targetShape("1")).toBe("ranks");
    expect(targetShape("1,3")).toBe("ranks");
    expect(targetShape("1-3")).toBe("ranks");
    expect(targetShape("all")).toBe("ranks");
    expect(targetShape(`${A},2`)).toBe("ranks");
  });
});

describe("which fields apply", () => {
  const windowField = actionById("hot")!.fields.find((f) => f.key === "window")!;

  it("a scan knob does not apply to a named contract", () => {
    expect(fieldApplies(windowField, { target: A })).toBe(false);
  });

  it("and does apply while the run would scan: ranks, or no target yet", () => {
    expect(fieldApplies(windowField, { target: "1,3" })).toBe(true);
    expect(fieldApplies(windowField, {})).toBe(true);
  });

  it("showWhen still gates, with a value or a boolean", () => {
    const gated: ActionField = { key: "x", label: "X", flag: "--x", type: "text", showWhen: { key: "rarity" } };
    expect(fieldApplies(gated, { rarity: true })).toBe(true);
    expect(fieldApplies(gated, { rarity: false })).toBe(false);
    const exact: ActionField = {
      key: "y", label: "Y", flag: "--y", type: "text", showWhen: { key: "poolType", equals: "v2" },
    };
    expect(fieldApplies(exact, { poolType: "v2" })).toBe(true);
    expect(fieldApplies(exact, { poolType: "v3" })).toBe(false);
  });

  it("a field with no condition always applies", () => {
    const plain: ActionField = { key: "chain", label: "Chain", flag: "--chain", type: "select" };
    expect(fieldApplies(plain, { target: A })).toBe(true);
  });
});

describe("the argv builder obeys the rule", () => {
  it("drops a field that does not apply, even when a value was submitted", () => {
    // The window sends what `collect` hands it; the builder is what decides the
    // command, so it cannot trust that the values it receives are all applicable.
    const action = actionById("hot")!;
    const { argv } = buildArgv(action, { chain: "xlayer", target: A, window: "15m", top: "20" });
    expect(argv).not.toContain("--window");
    expect(argv).not.toContain("--top");
  });

  it("drops a showWhen field whose condition is not met", () => {
    const action = actionById("reveal-scan") ?? actionById("snipe");
    expect(action).toBeTruthy();
    const gated = action!.fields.find((f) => f.showWhen);
    if (!gated) return; // that action declares none; the hot case above still holds
    // Fill the required fields, or the builder refuses before reaching the one under
    // test and the assertion would be about the wrong thing.
    const values: Record<string, unknown> = { chain: "base", [gated.key]: "5" };
    for (const f of action!.fields) {
      if (!f.required) continue;
      values[f.key] = /^0x/.test(f.placeholder ?? "") ? "0x1111111111111111111111111111111111111111" : "1";
    }
    const { argv } = buildArgv(action!, values);
    expect(argv).not.toContain(gated.flag);
  });
});

describe("the menu, the builder and the window agree", () => {
  // Every field of every action whose target can be a name, against the three
  // target shapes. If the renderer's evaluator and the registry's predicate ever
  // disagree, the preview and the command disagree — which is exactly the defect
  // class this file exists for.
  const actions = ["hot", "tokens-hot", "tokens-ape", "mints", "snipe", "lp-inspect", "reveal-scan"];
  const shapes: Record<string, unknown>[] = [{}, { target: A }, { target: "1,3" }, { target: `${A},2` }, { target: "all" }];

  it("on every action, field and target shape", () => {
    for (const id of actions) {
      const action = actionById(id);
      if (!action) continue;
      for (const values of shapes) {
        for (const field of action.fields) {
          const label = `${id}.${field.key} with ${JSON.stringify(values)}`;
          expect(menuShouldAsk(field, values), `menu: ${label}`).toBe(fieldApplies(field, values));
          expect(VM.shouldAsk(field, values), `window: ${label}`).toBe(fieldApplies(field, values));
        }
      }
    }
  });

  it("and the window's own collect() sends what the builder expects", () => {
    const action = actionById("hot")!;
    const values = { chain: "xlayer", target: A, window: "15m", top: "20" };
    const collected = VM.collect(action, values);
    expect(collected.window).toBeUndefined();
    expect(collected.top).toBeUndefined();
    expect(buildArgv(action, collected).argv).toEqual(["--hot", "--chain", "xlayer", "--target", A]);
  });
});
