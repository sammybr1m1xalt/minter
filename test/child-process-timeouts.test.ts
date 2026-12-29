// ── The two places minter runs someone else's program ──────────────────────
//
// `--update` shells out to git, and `--gui` shells out to npm to provision Electron.
// Both used `spawnSync` with `stdio: "inherit"` and **no timeout**, which means the
// child's own blocking write to the terminal is ours too: a stalled pack download or
// a proxy that stops forwarding leaves the prompt gone and no line to say why. The
// user's only recourse is Ctrl-C, which kills the child mid-pull.
//
// `defaultExec` in update-cli.ts already had `timeout: 120_000`; the two inherited
// runners did not. Both do now, and both say what happened in words rather than
// handing back `spawnSync git ETIMEDOUT`.
//
// `spawnSync` is stubbed here, so nothing is installed and nothing is pulled.

import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { file: string; args: string[]; opts: any }[] = [];
const outcome = { status: null as number | null, code: "" as string };

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<any>("node:child_process");
  return {
    ...actual,
    spawnSync: (file: string, args: string[], opts: any) => {
      calls.push({ file, args, opts });
      if (!outcome.code) return { status: outcome.status, stdout: "", stderr: "" };
      const err: NodeJS.ErrnoException = new Error("spawnSync ETIMEDOUT");
      err.code = outcome.code;
      return { status: null, stdout: "", stderr: "", error: err };
    },
  };
});

beforeEach(() => {
  calls.length = 0;
  outcome.status = null;
  outcome.code = "";
});

describe("npm, for the window", () => {
  it("gives an install a deadline, and names it when the deadline wins", async () => {
    outcome.code = "ETIMEDOUT";
    const { INSTALL_TIMEOUT_MS, runEnsure } = await import("../src/gui/ensure");
    // A plan with one step, so runEnsure reaches the default runner.
    const res = runEnsure(
      { steps: [{ id: "npm-install", label: "installing Electron", command: ["npm", "install"] }], blocked: null, skipped: null } as any,
      { cwd: "/repo" }
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].opts.timeout).toBe(INSTALL_TIMEOUT_MS);
    expect(calls[0].opts.timeout).toBeGreaterThan(60_000); // an install is not a pause
    expect(res.ok).toBe(false);
    expect(res.error).toContain("did not finish within");
    expect(res.error).toContain("minutes");
  });
});

describe("git, for --update", () => {
  it("gives the pull a deadline instead of living with a dead tcp connection", async () => {
    outcome.code = "ETIMEDOUT";
    const mod: any = await import("../src/update-cli");
    const result = mod.inheritExecForTest(["git", "pull", "--ff-only"], "/repo");
    expect(calls).toHaveLength(1);
    expect(calls[0].opts.timeout).toBe(mod.PULL_TIMEOUT_MS);
    expect(result.error?.message).toContain("did not finish within");
  });

  it("passes a plain exit through untouched, so a refusal still reads as one", async () => {
    outcome.status = 1;
    const mod: any = await import("../src/update-cli");
    const result = mod.inheritExecForTest(["git", "pull", "--ff-only"], "/repo");
    expect(result.status).toBe(1);
    expect(result.error).toBeUndefined();
  });
});
