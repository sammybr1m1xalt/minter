import { describe, expect, it } from "vitest";
import {
  approveArgs,
  electronHeldBy,
  parseNpmVersion,
  pendingFromListing,
  probeInstallPolicy,
  supportsApproveScripts,
} from "../src/gui/install-policy";
import { planEnsure, type WindowSnapshot } from "../src/gui/ensure";

// From npm 11.16 a dependency's install script does not run unless the package is listed
// in package.json `allowScripts`, and it is skipped *silently* — which is exactly
// `package ✓ path.txt ✗ program ✗`, the state that took several rounds to name. These
// are the facts that turn it into a step.

describe("the version gate", () => {
  it("knows when approve-scripts exists", () => {
    expect(parseNpmVersion("11.17.0\n")).toEqual([11, 17, 0]);
    expect(supportsApproveScripts("11.16.0")).toBe(true);
    expect(supportsApproveScripts("11.17.0")).toBe(true);
    expect(supportsApproveScripts("12.0.0")).toBe(true);
    // Documented as shipping in 11.16.0, so the version before it does not have it.
    expect(supportsApproveScripts("11.15.0")).toBe(false);
    expect(supportsApproveScripts("10.8.2")).toBe(false);
    expect(supportsApproveScripts(null)).toBe(false);
  });
});

describe("reading what npm says is pending", () => {
  it("takes the JSON shapes npm has used", () => {
    expect(pendingFromListing('{"pending":["electron"]}')).toEqual(["electron"]);
    expect(pendingFromListing('["electron","esbuild"]')).toEqual(["electron", "esbuild"]);
    expect(pendingFromListing('{"pending":[{"name":"electron","version":"41.7.1"}]}')).toEqual(["electron"]);
    expect(pendingFromListing('{"allowScriptsPending":["Electron"]}')).toEqual(["electron"]);
    // npm 11.17's `approve-scripts --allow-scripts-pending --json` spelling.
    expect(pendingFromListing('{"allowScripts":["electron@41.7.1"]}')).toEqual(["electron@41.7.1"]);
    expect(pendingFromListing('{"allowScripts":[]}')).toEqual([]);
  });

  it("takes plain lines when it is not JSON at all", () => {
    expect(pendingFromListing("electron\nesbuild\n")).toEqual(["electron", "esbuild"]);
    expect(pendingFromListing("› electron\n")).toEqual(["electron"]);
  });

  it("does not confuse 'nothing pending' with 'cannot tell'", () => {
    expect(pendingFromListing("")).toBeNull();
    expect(pendingFromListing('{"unexpected":[]}')).toBeNull();
    expect(pendingFromListing("some prose that lists nothing")).toBeNull();
    // An empty array is a real answer: nothing is waiting.
    expect(pendingFromListing("[]")).toEqual([]);
    expect(pendingFromListing('{"pending":[]}')).toEqual([]);
  });
});

describe("the probe", () => {
  const run = (answers: Record<string, { status: number; stdout?: string }>) => (argv: string[]) => {
    const key = argv.slice(1).join(" ");
    return answers[key] ?? { status: 1, stdout: "" };
  };

  it("finds Electron waiting on an npm that holds scripts", () => {
    const policy = probeInstallPolicy(
      run({
        "--version": { status: 0, stdout: "11.17.0\n" },
        "config get ignore-scripts": { status: 0, stdout: "false\n" },
        "install-scripts ls --json": { status: 0, stdout: '{"pending":["electron","esbuild"]}' },
      }),
      "/repo"
    );
    expect(policy.supportsApprove).toBe(true);
    expect(policy.ignoreScripts).toBe(false);
    expect(electronHeldBy(policy)).toBe(true);
  });

  it("falls back to the older spelling when the new one is not there", () => {
    const policy = probeInstallPolicy(
      run({
        "--version": { status: 0, stdout: "11.16.0\n" },
        "config get ignore-scripts": { status: 0, stdout: "false\n" },
        "approve-scripts --allow-scripts-pending --json": { status: 0, stdout: '["electron"]' },
      }),
      "/repo"
    );
    expect(policy.pending).toEqual(["electron"]);
  });

  it("says what it could not learn instead of claiming nothing is pending", () => {
    const policy = probeInstallPolicy(run({ "--version": { status: 0, stdout: "11.17.0\n" } }), "/repo");
    expect(policy.pending).toEqual([]);
    expect(policy.unknown).toMatch(/would not list/);
    expect(electronHeldBy(policy)).toBe(false);
  });

  it("does not claim a hold when the npm has no such command", () => {
    const policy = probeInstallPolicy(run({ "--version": { status: 0, stdout: "10.8.2\n" } }), "/repo");
    expect(policy.supportsApprove).toBe(false);
    expect(policy.unknown).toMatch(/11\.16/);
  });

  it("never calls it a hold when scripts are switched off outright", () => {
    const policy = probeInstallPolicy(
      run({
        "--version": { status: 0, stdout: "11.17.0\n" },
        "config get ignore-scripts": { status: 0, stdout: "true\n" },
        "install-scripts ls --json": { status: 0, stdout: '["electron"]' },
      }),
      "/repo"
    );
    expect(policy.ignoreScripts).toBe(true);
    // ignore-scripts is a different cause with a different fix; approving would not help.
    expect(electronHeldBy(policy)).toBe(false);
  });
});

describe("the plan", () => {
  const snap = (over: Partial<WindowSnapshot>): WindowSnapshot =>
    ({
      root: "/repo",
      cliPath: "/repo/dist/index.js",
      cliBuilt: true,
      cliMtime: 3_000,
      mainPath: "/repo/dist/gui/app/main.js",
      mainBuilt: true,
      mainMtime: 3_000,
      sourceMtime: 1_000,
      nodeModules: true,
      electronInstalled: false,
      electronPackage: true,
      electronSpec: ">=41.0.0",
      hasSources: true,
      insideElectron: false,
      writable: true,
      npm: "/usr/bin/npm",
      ...over,
    }) as WindowSnapshot;

  const held = {
    npmVersion: "11.17.0",
    ignoreScripts: false,
    supportsApprove: true,
    pending: ["electron", "esbuild"],
  };

  it("approves before it rebuilds — a rebuild cannot run a held script", () => {
    const plan = planEnsure(snap({ installPolicy: held }));
    const ids = plan.steps.map((s) => s.id);
    expect(ids.indexOf("electron-approve")).toBeGreaterThan(-1);
    expect(ids.indexOf("electron-approve")).toBeLessThan(ids.indexOf("electron-rebuild"));
  });

  it("approves without pinning, so the next version bump does not re-block", () => {
    const step = planEnsure(snap({ installPolicy: held })).steps.find((s) => s.id === "electron-approve")!;
    expect(step.command).toEqual(approveArgs(["electron"], "/usr/bin/npm"));
    expect(step.command).toContain("--no-allow-scripts-pin");
  });

  it("plans no approval when npm could not say, or said nothing is waiting", () => {
    const unknown = planEnsure(snap({ installPolicy: { ...held, pending: [], unknown: "npm would not list" } }));
    expect(unknown.steps.some((s) => s.id === "electron-approve")).toBe(false);
    const nothing = planEnsure(snap({ installPolicy: { ...held, pending: [] } }));
    expect(nothing.steps.some((s) => s.id === "electron-approve")).toBe(false);
    // …while the download repair is still planned: it is the step that produces the file.
    expect(nothing.steps.some((s) => s.id === "electron-rebuild")).toBe(true);
  });

  it("plans nothing engine-shaped when the program is already there", () => {
    const plan = planEnsure(snap({ electronInstalled: true, electronPackage: true, installPolicy: held }));
    expect(plan.steps.map((s) => s.id)).not.toContain("electron-approve");
    expect(plan.steps.map((s) => s.id)).not.toContain("electron-rebuild");
  });
});
