// The GUI's argv builder is where a click becomes a command line, so these tests
// pin the properties that keep it honest: a form can only express flags the CLI
// already accepts, an empty box is omitted rather than sent as "", and a secret
// never reaches argv.

import { describe, expect, it } from "vitest";
import { CHAINS } from "../src/chains";
import { ACTIONS, COMMAND_FLAG, actionById, buildArgv } from "../src/gui/actions";

const get = (id: string) => {
  const a = actionById(id);
  if (!a) throw new Error(`action ${id} missing from the registry`);
  return a;
};

describe("gui action registry", () => {
  it("has unique ids", () => {
    const ids = ACTIONS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("maps every action onto a subcommand the CLI understands", () => {
    // `wallet` and `wizard` are positional subcommands; every other action must
    // name its flag here, or the run would dispatch with no subcommand at all.
    const positional = new Set(["wallet", "wizard"]);
    for (const action of ACTIONS) {
      if (positional.has(action.id)) continue;
      expect(COMMAND_FLAG[action.id], `${action.id} has no command flag`).toBeTruthy();
    }
  });

  it("gives every field a key that is unique within its action", () => {
    for (const action of ACTIONS) {
      const keys = action.fields.map((f) => f.key);
      expect(new Set(keys).size, `${action.id} repeats a field key`).toBe(keys.length);
    }
  });

  it("marks the actions that can spend, and only those, as needsWalletPass", () => {
    // Signing without a wallet is impossible; so a passphrase-needing action that
    // cannot send is fine, but a sending action that never unlocks is a bug.
    for (const action of ACTIONS) {
      if (action.canSend) expect(action.needsWalletPass, `${action.id} can send but takes no passphrase`).toBe(true);
    }
  });
});

/** Minimal values that satisfy every required field of an action. */
function requiredValues(action: ReturnType<typeof get>): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const f of action.fields) {
    if (!f.required) continue;
    values[f.key] = f.type === "select" ? "base" : "0x0000000000000000000000000000000000000001";
  }
  return values;
}

  it("takes --new as the hours it is, not as a switch", () => {
    // hot-cli.ts: `--new <hours>`, refused when the value is missing or not positive.
    // A checkbox here sent a bare flag and the run died on its first argument.
    const hot: any = ACTIONS.find((a) => a.id === "hot");
    const field = hot.fields.find((f: any) => f.flag === "--new");
    expect(field.type).toBe("number");
    expect(field.key).toBe("newHours");
    expect(field.section).toBe("Timing");
    // The help used to promise "Ethereum only, needs ETHERSCAN_API_KEY". Both
    // halves changed: the chain's own history answers the filter, so the field
    // works on every chain and needs no key.
    expect(field.help).toMatch(/no key/i);
    expect(field.help).toMatch(/Sourcify/);
    expect(field.help).not.toMatch(/Ethereum only/i);
    // And it reaches argv as a value, with the number the operator typed.
    const { argv } = buildArgv(hot, { window: "5m", chain: "ethereum", newHours: 1 });
    expect(argv[0]).toBe("--hot");
    expect(argv[argv.indexOf("--new") + 1]).toBe("1");
  });

  it("offers every chain in the table, X Layer included, with its id in the label", () => {
    // The menu is derived from CHAINS, so this fails if a chain is added to the
    // table without reaching the window — the reported defect the first time.
    const mints: any = ACTIONS.find((a) => a.id === "mints");
    const chain = mints.fields.find((f: any) => f.key === "chain");
    const values = chain.options.map((o: any) => o.value);
    expect(values).toContain("xlayer");
    for (const c of CHAINS) expect(values).toContain(c.key);
    const xlayer = chain.options.find((o: any) => o.value === "xlayer");
    expect(xlayer.label).toBe("X Layer (196)");
    // Still no implicit default: the first option is the empty "choose" entry.
    expect(values[0]).toBe("");
  });

describe("buildArgv", () => {
  it("puts the subcommand first, then the fields in declaration order", () => {
    const action = get("classify");
    const { argv } = buildArgv(action, { ...requiredValues(action), chain: "ink-sepolia" });
    expect(argv[0]).toBe("--classify");
    expect(argv).toContain("--chain");
    expect(argv[argv.indexOf("--chain") + 1]).toBe("ink-sepolia");
  });

  it("omits empty optional fields entirely", () => {
    const action = get("mints");
    const { argv } = buildArgv(action, { ...requiredValues(action), rpc: "", wallets: "   ", site: "" });
    expect(argv).not.toContain("--rpc");
    expect(argv).not.toContain("--wallets");
    expect(argv).not.toContain("--site");
    expect(argv).not.toContain("");
    expect(argv.some((a) => a === undefined)).toBe(false);
  });

  it("adds a boolean flag only when it is true", () => {
    const action = get("auth-scan");
    const off = buildArgv(action, { target: "https://example.test/", noProbe: false });
    const on = buildArgv(action, { target: "https://example.test/", noProbe: true });
    expect(off.argv).not.toContain("--no-probe");
    expect(on.argv).toContain("--no-probe");
    // …and a false boolean is not mistaken for a missing required field either.
    expect(on.argv[0]).toBe("--auth-scan");
    expect(on.argv[1]).toBe("https://example.test/");
  });

  it("throws naming the field when a required field is blank", () => {
    const action = get("auth-scan");
    expect(() => buildArgv(action, {})).toThrow(/Site URL is required/);
    expect(() => buildArgv(action, { target: "   " })).toThrow(/Site URL is required/);
  });

  it("validates json fields before the child is spawned", () => {
    const action = ACTIONS.find((a) => a.fields.some((f) => f.type === "json"));
    expect(action, "no action carries a json field any more").toBeTruthy();
    const field = action!.fields.find((f) => f.type === "json")!;
    const base = requiredValues(action!);
    expect(() => buildArgv(action!, { ...base, [field.key]: "{not json" })).toThrow(/Explicit args .*JSON|not valid JSON/);
    expect(() => buildArgv(action!, { ...base, [field.key]: "[1,2]" })).toThrow(/JSON object/);
    expect(() => buildArgv(action!, { ...base, [field.key]: "null" })).toThrow(/JSON object/);
    // A valid object survives verbatim so the CLI parses exactly what was typed.
    const ok = buildArgv(action!, { ...base, [field.key]: '{"a":1}' });
    expect(ok.argv).toContain('{"a":1}');
  });

  it("never puts a secret in argv", () => {
    const withSecret = ACTIONS.filter((a) => a.fields.some((f) => f.type === "secret"));
    for (const action of withSecret) {
      const secret = action.fields.find((f) => f.type === "secret")!;
      const { argv, warnings } = buildArgv(action, { [secret.key]: "hunter2-do-not-log" });
      expect(argv.join(" ")).not.toContain("hunter2-do-not-log");
      expect(warnings.join(" ")).toContain(secret.label);
    }
  });

  it("warns, rather than silently hanging, when a sending action lacks --yes", () => {
    const sending = ACTIONS.find((a) => a.canSend);
    expect(sending).toBeTruthy();
    const values = requiredValues(sending!);
    const without = buildArgv(sending!, values);
    expect(without.warnings.join(" ")).toMatch(/can send|--yes/i);
    const withYes = buildArgv(sending!, { ...values, yes: true });
    expect(withYes.warnings.join(" ")).not.toMatch(/can send/i);
  });

  it("passes an unknown value through as the CLI's own problem to reject", () => {
    // The GUI does not validate semantics (prices, addresses); the CLI does, and
    // its refusal is the message the operator should see.
    const action = get("classify");
    const { argv } = buildArgv(action, { ...requiredValues(action), chain: "not-a-chain" });
    expect(argv[argv.indexOf("--chain") + 1]).toBe("not-a-chain");
  });
});
