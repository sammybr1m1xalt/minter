// `--update`: pull the newest code, rebuild what it touches, and say so.
//
// The failure this exists to prevent is a checkout that is a week old — the fix
// is on the branch and the machine is still running last week's dist/. The
// failure it must not *create* is an update that quietly moves someone's
// uncommitted work, merges a divergence, or claims success while the build failed.
//
// Every decision here is a pure function over a snapshot, with git injected, so
// these tests have no repository, no remote and no network.

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  canPull,
  resolveRoot,
  changedAreas,
  planUpdateSteps,
  readRepoSnapshot,
  updateVerdict,
  type Exec,
  type RepoSnapshot,
} from "../src/update-cli";
import type { EnsureStep } from "../src/gui/ensure";

/**
 * A fake git: one entry per command line (after the binary), with status/stdout.
 * Anything unlisted answers `fatal: …` — the same shape a real git failure has,
 * so a decision that depends on a query working has to actually ask for it.
 */
function fakeGit(table: Record<string, { status?: number; stdout?: string }>): Exec {
  return (command) => {
    const key = command.slice(1).join(" ");
    const hit = table[key];
    if (!hit) return { status: 128, stdout: `fatal: unknown command ${key}` };
    return { status: hit.status ?? 0, stdout: hit.stdout ?? "" };
  };
}

/** No command may be started by a test unless the test says so, and says which. */
const neverRuns = (command: string[]): { status: number | null } => {
  throw new Error(`a test tried to run: ${command.join(" ")}`);
};

/** The real checkout root, so "v1.7.5" in a report is a real version and not a stub. */
const ROOT = path.join(__dirname, "..");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

/** A clean checkout of main, in step with origin/main. */
function pullable(over: Record<string, { status?: number; stdout?: string }> = {}) {
  return fakeGit({
    "rev-parse --is-inside-work-tree": { stdout: "true\n" },
    "rev-parse --abbrev-ref HEAD": { stdout: "main\n" },
    "rev-parse --short HEAD": { stdout: "7ba4fa5\n" },
    "rev-parse --abbrev-ref --symbolic-full-name @{u}": { stdout: "origin/main\n" },
    "status --porcelain --untracked-files=no": { stdout: "" },
    "rev-list --left-right --count HEAD...@{u}": { stdout: "0\t3\n" },
    "fetch --quiet origin": { stdout: "" },
    ...over,
  });
}

const snapOf = (over: Partial<RepoSnapshot> = {}): RepoSnapshot => ({
  root: "/r",
  git: "/usr/bin/git",
  isRepo: true,
  branch: "main",
  head: "7ba4fa5",
  upstream: "origin/main",
  dirty: [],
  ahead: 0,
  behind: 0,
  writable: true,
  npm: "/usr/bin/npm",
  version: "1.7.5",
  ...over,
});

describe("readRepoSnapshot", () => {
  it("reads the branch, the commit and the counts instead of assuming origin/main", () => {
    const snap = readRepoSnapshot({ root: "/r", git: "/usr/bin/git", exec: pullable(), npm: "/usr/bin/npm" });
    expect(snap.isRepo).toBe(true);
    expect(snap.branch).toBe("main");
    expect(snap.head).toBe("7ba4fa5");
    expect(snap.upstream).toBe("origin/main");
    expect(snap.behind).toBe(3);
    expect(snap.ahead).toBe(0);
  });

  it("is not a repo when git says so, or when git is missing", () => {
    const noRepo = readRepoSnapshot({
      root: "/r",
      git: "/usr/bin/git",
      exec: fakeGit({ "rev-parse --is-inside-work-tree": { status: 128, stdout: "fatal: not a git repository\n" } }),
      npm: null,
    });
    expect(noRepo.isRepo).toBe(false);
    const noGit = readRepoSnapshot({ root: "/r", git: null, exec: pullable() });
    expect(noGit.git).toBeNull();
    expect(noGit.isRepo).toBe(false);
  });

  it("treats a detached HEAD as no branch, and a missing upstream as none", () => {
    const detached = readRepoSnapshot({
      root: "/r",
      git: "/usr/bin/git",
      exec: pullable({ "rev-parse --abbrev-ref HEAD": { stdout: "HEAD\n" } }),
    });
    expect(detached.branch).toBeNull();
    const untracked = readRepoSnapshot({
      root: "/r",
      git: "/usr/bin/git",
      exec: pullable({ "rev-parse --abbrev-ref --symbolic-full-name @{u}": { status: 128, stdout: "" } }),
    });
    expect(untracked.upstream).toBeNull();
    expect(untracked.behind).toBe(0);
  });

  it("lists tracked modifications and ignores untracked files", () => {
    const snap = readRepoSnapshot({
      root: "/r",
      git: "/usr/bin/git",
      exec: pullable({
        // --untracked-files=no means git is already not reporting them; the shapes
        // below are the ones git does report.
        "status --porcelain --untracked-files=no": { stdout: " M src/index.ts\nM  src/gui/actions.ts\n" },
      }),
    });
    expect(snap.dirty).toEqual(["src/index.ts", "src/gui/actions.ts"]);
  });
});

describe("updateVerdict", () => {
  it("says current when neither side moved", () => {
    expect(updateVerdict(snapOf())).toEqual({ kind: "current" });
  });

  it("says current when only local commits exist — with the count kept for the report", () => {
    expect(updateVerdict(snapOf({ ahead: 2 }))).toEqual({ kind: "current" });
  });

  it("counts the commits to fast-forward", () => {
    expect(updateVerdict(snapOf({ behind: 3 }))).toEqual({ kind: "behind", commits: 3 });
  });

  it("refuses to call a divergence an update", () => {
    expect(updateVerdict(snapOf({ ahead: 1, behind: 2 }))).toEqual({ kind: "diverged", ahead: 1, behind: 2 });
  });
});

describe("canPull", () => {
  it("allows a clean, writable checkout", () => {
    expect(canPull(snapOf())).toBeNull();
  });

  it("refuses a dirty tree and names the files — the work is not moved aside", () => {
    const refusal = canPull(snapOf({ dirty: ["src/index.ts", ".env"] }));
    expect(refusal?.code).toBe(2);
    expect(refusal?.why).toContain("src/index.ts");
    expect(refusal?.why).toContain(".env");
    expect(refusal?.hint).toMatch(/commit or stash/i);
  });

  it("caps the file list rather than printing a hundred paths", () => {
    const refusal = canPull(snapOf({ dirty: ["a", "b", "c", "d", "e", "f", "g"] }));
    expect(refusal?.why).toContain("+2 more");
  });

  it("refuses a directory it cannot write to, because the rebuild lives there too", () => {
    const refusal = canPull(snapOf({ writable: false }));
    expect(refusal?.code).toBe(2);
    expect(refusal?.hint).toMatch(/writable|write/i);
  });
});

describe("changedAreas", () => {
  it("maps a diff onto the three things a rebuild can be needed for", () => {
    expect(changedAreas(["package-lock.json"])).toEqual({ cli: false, app: false, deps: true, docs: false });
    expect(changedAreas(["src/mints-cli.ts"])).toEqual({ cli: true, app: false, deps: false, docs: false });
    expect(changedAreas(["src/gui/app/renderer/index.html"])).toEqual({ cli: false, app: true, deps: false, docs: false });
    expect(changedAreas(["docs/gui.md", "README.md"])).toEqual({ cli: false, app: false, deps: false, docs: true });
  });
});

describe("planUpdateSteps", () => {
  const labels = (plan: { steps: EnsureStep[] }) => plan.steps.map((s) => s.id);

  it("installs when the manifest changed, even though node_modules already exists", () => {
    const plan = planUpdateSteps({
      root: "/r",
      changed: ["package.json"],
      npm: "/usr/bin/npm",
      // Staleness says nothing to do; the dependency change still has to be acted on.
      ensure: () => [],
    });
    expect(labels(plan)).toEqual(["install"]);
    expect(plan.steps[0].command).toContain("--include=dev");
    // A plain install rewrites the lockfile's root version after a pull, leaving
    // a dirty tracked file and inviting an auto-commit nobody asked for.
    expect(plan.steps[0].command).toContain("--no-save");
  });

  it("rebuilds what is stale on disk, which is the usual case — dist/ is gitignored", () => {
    const plan = planUpdateSteps({
      root: "/r",
      changed: ["docs/gui.md"],
      npm: "/usr/bin/npm",
      ensure: () => [
        { id: "build", why: "the CLI in dist/ is older than the sources", command: ["npm", "run", "build"], label: "compiling the CLI" },
      ],
    });
    expect(labels(plan)).toEqual(["build"]);
  });

  it("does not run the same step twice when the diff and the staleness agree", () => {
    const build: EnsureStep = { id: "build", why: "stale", command: ["npm", "run", "build"], label: "compiling the CLI" };
    const plan = planUpdateSteps({ root: "/r", changed: ["src/a.ts"], npm: "/usr/bin/npm", ensure: () => [build, build] });
    expect(labels(plan)).toEqual(["build"]);
  });

  it("puts install before build, because the build needs the dependency", () => {
    const plan = planUpdateSteps({
      root: "/r",
      changed: ["package-lock.json"],
      npm: "/usr/bin/npm",
      ensure: () => [
        { id: "build", why: "stale", command: ["npm", "run", "build"], label: "compiling the CLI" },
        { id: "build:app", why: "stale", command: ["npm", "run", "build:app"], label: "compiling the window" },
      ],
    });
    expect(labels(plan)).toEqual(["install", "build", "build:app"]);
  });

  it("repairs the window's engine when its program is missing, before compiling", () => {
    // A pull is when someone wants the checkout fixed, not just reported on: this is
    // the state an npm that holds install scripts leaves (package installed, program
    // absent), and `npm install` prints "up to date" for it forever.
    const plan = planUpdateSteps({
      root: "/r",
      changed: ["src/mints-cli.ts"],
      npm: "/usr/bin/npm",
      exists: () => true,
      electron: { packagePresent: true, programPresent: false },
    });
    expect(labels(plan)).toEqual(["electron-rebuild", "build"]);
    expect(plan.steps[0].command).toEqual(["/usr/bin/npm", "rebuild", "electron"]);
    // The failure this step has is a held install script; the remedy goes with it.
    expect(plan.steps[0].hint).toMatch(/approve-scripts/);
  });

  it("leaves a healthy engine alone, and does not pretend to reinstall a missing package", () => {
    const healthy = planUpdateSteps({
      root: "/r",
      changed: ["src/mints-cli.ts"],
      npm: "/usr/bin/npm",
      exists: () => true,
      electron: { packagePresent: true, programPresent: true },
    });
    expect(labels(healthy)).toEqual(["build"]);

    // Package absent: that is an install, which the dependency half already plans.
    const absent = planUpdateSteps({
      root: "/r",
      changed: ["package.json"],
      npm: "/usr/bin/npm",
      exists: () => true,
      electron: { packagePresent: false, programPresent: false },
    });
    expect(labels(absent)).toEqual(["install"]);
  });

  it("plans nothing when the diff is docs-only and the build is current", () => {
    expect(planUpdateSteps({ root: "/r", changed: ["README.md"], npm: "/usr/bin/npm", ensure: () => [] }).steps).toEqual([]);
  });
});

// ── the entry point ──────────────────────────────────────────────────────────
// Console is captured: this talks to a person, and a test that hides the output
// would not be checking the thing that matters most about it.

async function run(
  args: string[],
  exec: Exec,
  over: {
    root?: string;
    ensure?: () => EnsureStep[];
    run?: (c: string[], cwd: string) => { status: number | null };
    pull?: (c: string[], cwd: string) => { status: number | null };
  } = {}
) {
  const lines: string[] = [];
  const write = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  const log = console.log;
  const error = console.error;
  console.log = write as typeof console.log;
  console.error = write as typeof console.error;
  const { runUpdateCli } = await import("../src/update-cli");
  let code: number;
  try {
    code = await runUpdateCli(args, {
      // git and npm are injected, and the root is declared writable: nothing here
      // touches a real repository, a real remote or a real build.
      root: over.root ?? ROOT,
      git: "/usr/bin/git",
      npm: "/usr/bin/npm",
      writable: () => true,
      exec,
      ensure: over.ensure,
      // A unit test must never move a checkout or start a build. Both the pull and
      // the steps are stand-ins by default, and the default *throws* rather than
      // quietly succeeding: this file once let a real `npm run build:app` escape
      // into CI (where it found no npm at the injected path) and turned the run
      // red. A test that expects a command has to say which one.
      run: over.run ?? neverRuns,
      pull: over.pull ?? (() => ({ status: 0 })),
    });
  } finally {
    console.log = log;
    console.error = error;
  }
  return { code, out: lines.join("\n") };
}

describe("runUpdateCli", () => {
  it("says already up to date — with the version and the commit it means", async () => {
    // `ensure: () => []` keeps this about the git verdict: whether this disk
    // happens to have a compiled window is another test's question.
    const { code, out } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "0\t0\n" } }), {
      ensure: () => [],
    });
    expect(code).toBe(0);
    expect(out).toMatch(/already up to date/);
    expect(out).toContain("main@7ba4fa5");
    expect(out).toContain(`v${VERSION}`);
  });

  it("says nothing was rebuilt when it did not need to rebuild", async () => {
    const { code, out } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "0\t0\n" } }), {
      ensure: () => [],
    });
    expect(code).toBe(0);
    expect(out).toMatch(/nothing to rebuild — the build is current/);
  });

  it("rebuilds a stale dist/ even when the code is already current", async () => {
    // The other reason people type this: the branch is fine, the build is old.
    const ran: string[][] = [];
    const { code, out } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "0\t0\n" } }), {
      run: (c) => {
        ran.push(c);
        return { status: 0 };
      },
      ensure: () => [{ id: "build", why: "the CLI in dist/ is older than the sources", command: ["npm", "run", "build"], label: "compiling the CLI" }],
    });
    expect(code).toBe(0);
    expect(out).toMatch(/already up to date/);
    expect(out).toMatch(/rebuilding: the CLI in dist\/ is older than the sources/);
    expect(ran.map((c) => c.join(" "))).toEqual(["npm run build"]);
    expect(out).toMatch(/rebuilt/);
  });

  it("leaves the build alone when MINTER_GUI_NO_PROVISION says someone else owns it", async () => {
    // No injected ensure here: this goes through the real planner, env and all.
    process.env.MINTER_GUI_NO_PROVISION = "1";
    try {
      const { code, out } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "0\t0\n" } }));
      expect(code).toBe(0);
      expect(out).toMatch(/the build is yours: MINTER_GUI_NO_PROVISION=1/);
      expect(out).not.toMatch(/rebuilding:/);
    } finally {
      delete process.env.MINTER_GUI_NO_PROVISION;
    }
  });

  it("refuses when the pull would overwrite a modified file, and names it", async () => {
    // Both facts together: the file is modified *and* the incoming commits touch it.
    const { code, out } = await run(
      [],
      pullable({
        "status --porcelain --untracked-files=no": { stdout: " M src/index.ts\n" },
        "diff --name-only HEAD @{u}": { stdout: "src/index.ts\n" },
      })
    );
    expect(code).toBe(2);
    expect(out).toMatch(/would overwrite/);
    expect(out).toContain("src/index.ts");
    expect(out).toMatch(/Nothing was pulled/i);
  });

  it("proceeds when the modified file is one the pull does not touch — git's own rule", async () => {
    // Reported: `minter --update` refused over a modified package.json for a pull
    // whose commits touched only src/ — while `git pull` itself fast-forwarded
    // happily, because git refuses per file, not per tree. The stricter check kept
    // the checkout old and the fix unbuilt, and called itself safety.
    const { code, out } = await run(
      [],
      pullable({
        "status --porcelain --untracked-files=no": { stdout: " M package.json\n" },
        "diff --name-only HEAD @{u}": { stdout: "src/gui/ensure.ts\n" },
      }),
      // Nothing is built here: this test is about the gate, not the compiler.
      { pull: () => ({ status: 0 }), ensure: () => [] }
    );
    expect(code).toBe(0);
    // It says what it is leaving alone, so the file is not a mystery afterwards.
    expect(out).toMatch(/keeping your changes to package\.json/);
    expect(out).toMatch(/does not touch them/);
  });

  it("refuses a divergence rather than merging it", async () => {
    const { code, out } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "1\t2\n" } }));
    expect(code).toBe(2);
    expect(out).toMatch(/moved both ways/);
    expect(out).toMatch(/merge or a rebase is a decision/i);
  });

  it("refuses a directory that is not a checkout, with the command that does work", async () => {
    const { code, out } = await run([], fakeGit({ "rev-parse --is-inside-work-tree": { status: 128, stdout: "fatal: not a git repository\n" } }));
    expect(code).toBe(2);
    expect(out).toMatch(/not a git checkout/);
    expect(out).toMatch(/reinstall/i);
  });

  it("refuses a branch that tracks nothing, and says how to make it track", async () => {
    const { code, out } = await run(
      [],
      pullable({ "rev-parse --abbrev-ref --symbolic-full-name @{u}": { status: 128, stdout: "" } })
    );
    expect(code).toBe(2);
    expect(out).toMatch(/does not track an upstream/);
    expect(out).toContain("--set-upstream-to");
  });

  it("reports a failed fetch as nothing changed, not as a failure to update", async () => {
    const { code, out } = await run([], pullable({ "fetch --quiet origin": { status: 1, stdout: "fatal: could not read from remote\n" } }));
    expect(code).toBe(1);
    expect(out).toMatch(/Could not reach the remote/);
    expect(out).toMatch(/nothing was changed/i);
  });

  it("--check reports the distance and changes nothing at all", async () => {
    const seen: string[] = [];
    const exec: Exec = (command, cwd) => {
      seen.push(command.slice(1).join(" "));
      return pullable({
        "fetch --quiet origin": { stdout: "" },
        "diff --name-only HEAD @{u}": { stdout: "src/mints-cli.ts\npackage-lock.json\n" },
      })(command, cwd);
    };
    const { code, out } = await run(["--check"], exec);
    expect(code).toBe(0);
    expect(out).toMatch(/3 commits behind origin\/main/);
    expect(out).toMatch(/report only/);
    expect(out).toMatch(/2 files would change/);
    expect(out).toMatch(/dependencies and the CLI/);
    // The one thing a check must never do.
    expect(seen).not.toContain("pull --ff-only");
  });

  it("pulls, reports the move, and rebuilds what the new code needs", async () => {
    const ran: string[][] = [];
    const pulled: string[][] = [];
    const exec: Exec = (command, cwd) =>
      pullable({
        "diff --name-only HEAD @{u}": { stdout: "src/mints-cli.ts\nsrc/gui/app/renderer/index.html\n" },
      })(command, cwd);
    const { code, out } = await run([], exec, {
      pull: (command) => {
        pulled.push(command);
        return { status: 0 };
      },
      run: (command) => {
        ran.push(command);
        return { status: 0 };
      },
      ensure: () => [
        { id: "build", why: "the CLI in dist/ is older than the sources", command: ["npm", "run", "build"], label: "compiling the CLI" },
        { id: "build:app", why: "the window in dist/ is older than the sources", command: ["npm", "run", "build:app"], label: "compiling the window" },
      ],
    });
    expect(code).toBe(0);
    expect(out).toMatch(/pulled 7ba4fa5 → 7ba4fa5/);
    expect(out).toMatch(/2 files changed: CLI, window/);
    // Fast-forward only: a pull that would need a merge is never taken.
    expect(pulled.map((c) => c.join(" "))).toEqual(["/usr/bin/git pull --ff-only"]);
    expect(ran.map((c) => c.join(" "))).toEqual(["npm run build", "npm run build:app"]);
    expect(out).toMatch(/rebuilt/);
    // The window runs the code it started with; a fresh dist/ is not a fresh window.
    expect(out).toMatch(/close and reopen it/);
  });

  it("does not tell you to reopen the window for a CLI-only change", async () => {
    const { out } = await run([], pullable({ "diff --name-only HEAD @{u}": { stdout: "src/mints-cli.ts\n" } }), {
      run: () => ({ status: 0 }),
      ensure: () => [{ id: "build", why: "stale", command: ["npm", "run", "build"], label: "compiling the CLI" }],
    });
    expect(out).not.toMatch(/reopen/);
  });

  it("says the pull landed and the rebuild did not, instead of claiming success", async () => {
    const { code, out } = await run([], pullable({ "diff --name-only HEAD @{u}": { stdout: "src/a.ts\n" } }), {
      run: () => ({ status: 1 }),
      ensure: () => [{ id: "build", why: "stale", command: ["npm", "run", "build"], label: "compiling the CLI" }],
    });
    expect(code).toBe(1);
    expect(out).toMatch(/the code is current but the rebuild failed/);
    expect(out).toMatch(/dist\/ is older than the sources/);
  });

  it("rejects a flag it does not have rather than ignoring it", async () => {
    const { code, out } = await run(["--force"], pullable());
    expect(code).toBe(2);
    expect(out).toMatch(/takes no --force/);
  });

  it("never plans a step when the update was refused", async () => {
    const plan = vi.fn(() => []);
    const { code } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "1\t1\n" } }), { ensure: plan });
    expect(code).toBe(2);
    expect(plan).not.toHaveBeenCalled();
  });
});

describe("nothing in this file can touch the machine it runs on", () => {
  // The bug this pins: the first version of these tests injected git but not the
  // build runner, so a test that reached the staleness planner started a real
  // `npm run build:app`. It passed here and failed in CI, where the injected npm
  // path does not exist. A unit test must not shell out at all.
  it("has no default that spawns: every path here is a stand-in", async () => {
    const { code } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "0\t0\n" } }), {
      ensure: () => [{ id: "build:app", why: "the window was never compiled", command: ["npm", "run", "build:app"], label: "compiling the window" }],
    }).catch((e) => ({ code: -1, out: String(e) }));
    // The default runner throws, so the entry point fails loudly instead of
    // running a build — which is exactly what a test wants to know.
    expect(code).toBe(-1);
  });
});

describe("a rebuild that cannot run says which program is missing", () => {
  it("names the binary instead of reporting an exit code of null", async () => {
    const { code, out } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "0\t0\n" } }), {
      ensure: () => [{ id: "build", why: "the CLI is stale", command: ["/nowhere/npm", "run", "build"], label: "compiling the CLI" }],
    });
    expect(code).toBe(1);
    expect(out).toMatch(/cannot rebuild: \/nowhere\/npm is not there/);
    expect(out).toMatch(/the pull is done and the code is current; the build is not/);
  });
});

describe("which checkout gets updated", () => {
  it("uses the build's own directory when that is a checkout", () => {
    const exec = fakeGit({ "rev-parse --is-inside-work-tree": { stdout: "true\n" } });
    expect(resolveRoot({ cwd: "/somewhere", exec })).toBe(ROOT);
  });

  it("falls back to the checkout you are standing in when the binary lives elsewhere", () => {
    // A machine-wide install of a non-checkout, run from inside a clone: the clone
    // is what the operator means by "update this".
    const exec: Exec = (command) => {
      const key = command.slice(1).join(" ");
      if (key === "rev-parse --is-inside-work-tree") return { status: 0, stdout: "false\n" };
      if (key === "-C /work/minter rev-parse --show-toplevel") return { status: 0, stdout: "/work/minter\n" };
      return { status: 128, stdout: "fatal: nope\n" };
    };
    expect(resolveRoot({ cwd: "/work/minter", exec })).toBe("/work/minter");
  });

  it("stays put and lets the refusal explain when neither is a checkout", () => {
    const exec: Exec = () => ({ status: 128, stdout: "fatal: not a git repository\n" });
    // The build's own directory — so the refusal names the copy it could not update.
    expect(resolveRoot({ cwd: "/nowhere", exec })).toBe(ROOT);
  });
});

describe("the rebuild follows the pull, not the whole tree", () => {
  const exists = (paths: string[]) => (p: string) => paths.includes(p);

  it("recompiles only the CLI when only CLI files changed — dist already has a window", () => {
    const plan = planUpdateSteps({
      root: "/r",
      changed: ["src/mints-cli.ts"],
      npm: "/usr/bin/npm",
      exists: exists(["/r/dist/index.js", "/r/dist/gui/app/main.js"]),
    });
    expect(plan.steps.map((s) => s.id)).toEqual(["build"]);
  });

  it("recompiles only the window when only window files changed", () => {
    const plan = planUpdateSteps({
      root: "/r",
      changed: ["src/gui/app/renderer/app.js"],
      npm: "/usr/bin/npm",
      exists: exists(["/r/dist/index.js", "/r/dist/gui/app/main.js"]),
    });
    expect(plan.steps.map((s) => s.id)).toEqual(["build:app"]);
  });

  it("still compiles a half that is simply not there — dist/ is gitignored", () => {
    const plan = planUpdateSteps({
      root: "/r",
      changed: ["src/mints-cli.ts"],
      npm: "/usr/bin/npm",
      exists: exists(["/r/dist/index.js"]),
    });
    expect(plan.steps.map((s) => s.id)).toEqual(["build", "build:app"]);
    expect(plan.steps[1].why).toMatch(/has not been compiled/);
  });

  it("installs first when the manifest moved too", () => {
    const plan = planUpdateSteps({
      root: "/r",
      changed: ["package-lock.json", "src/a.ts"],
      npm: "/usr/bin/npm",
      exists: exists(["/r/dist/index.js", "/r/dist/gui/app/main.js"]),
    });
    expect(plan.steps.map((s) => s.id)).toEqual(["install", "build"]);
  });
});

describe("'already up to date' says which upstream, and never implies 'matches GitHub'", () => {
  it("names the branch it compared against", async () => {
    const { out } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "0\t0\n" } }), {
      ensure: () => [],
    });
    expect(out).toMatch(/already up to date with origin\/main/);
  });

  it("says how many local commits are not on the upstream, and that nothing is pushed", async () => {
    // The report that prompted this: "already up to date — 12 local commits not
    // pushed". True, but it read as "this matches the remote", which it did not.
    const { out } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "12\t0\n" } }), {
      ensure: () => [],
    });
    expect(out).toMatch(/already up to date with origin\/main/);
    expect(out).toMatch(/12 local commits not on origin\/main/);
    expect(out).toMatch(/never pushes and never discards/);
  });

  it("stays quiet about local commits when there are none", async () => {
    const { out } = await run([], pullable({ "rev-list --left-right --count HEAD...@{u}": { stdout: "0\t0\n" } }), {
      ensure: () => [],
    });
    expect(out).not.toMatch(/local commit/);
  });
});
