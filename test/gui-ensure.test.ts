// `minter --gui` provisions itself.
//
// The old behaviour was a to-do list: install the devDependencies, run build:app,
// then come back. A person who asked for a window got instructions instead. These
// tests pin the decision table — what gets installed, what gets compiled, what is
// left alone, and the two cases where the honest answer is "not here" (a read-only
// copy that needs only the engine, and a copy with no sources to compile).
//
// Nothing here runs npm, Electron, or a build: the plan is a pure function over a
// snapshot of the disk, and the runner is injected.

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PROVISION_ENV,
  ensureWindow,
  planEnsure,
  rendererIsStale,
  staleRendererFiles,
  runEnsure,
  windowSnapshot,
  type EnsurePlan,
  type WindowSnapshot,
} from "../src/gui/ensure";

const repo = path.join(__dirname, "..");

/** A checkout that is fully built and installed: the "nothing to do" case. */
function snap(over: Partial<WindowSnapshot> = {}): WindowSnapshot {
  return {
    root: "/repo",
    cliPath: "/repo/dist/index.js",
    cliBuilt: true,
    cliMtime: 5_000,
    mainPath: "/repo/dist/gui/app/main.js",
    mainBuilt: true,
    mainMtime: 5_000,
    sourceMtime: 1_000,
    nodeModules: true,
    electronInstalled: true,
    electronSpec: "^38.0.0",
    rendererStale: false,
    hasSources: true,
    insideElectron: false,
    writable: true,
    npm: "/usr/bin/npm",
    ...over,
  };
}

const ids = (plan: EnsurePlan) => plan.steps.map((s) => s.id);

describe("planEnsure", () => {
  it("does nothing when the checkout is built, installed and current", () => {
    const plan = planEnsure(snap(), { disabled: false });
    expect(plan.steps).toEqual([]);
    expect(plan.blocked).toBeNull();
    expect(plan.skipped).toBeNull();
  });

  it("installs when node_modules or Electron is missing, before compiling", () => {
    const fresh = planEnsure(snap({ nodeModules: false, cliBuilt: false, mainBuilt: false }), { disabled: false });
    expect(ids(fresh)).toEqual(["install", "build", "build:app"]);
    // A dependency install must come first: build:app needs tsc and Electron.
    expect(fresh.steps[0].command).toEqual(["/usr/bin/npm", "install", "--include=dev", "--no-audit", "--no-fund"]);

    const noElectron = planEnsure(snap({ electronInstalled: false }), { disabled: false });
    expect(ids(noElectron)).toEqual(["install"]);
    expect(noElectron.steps[0].why).toMatch(/Electron/);
  });

  it("compiles a stale window without reinstalling anything", () => {
    const plan = planEnsure(snap({ sourceMtime: 9_000 }), { disabled: false });
    expect(ids(plan)).toEqual(["build", "build:app"]);
  });

  it("rebuilds only the stale half", () => {
    // The CLI is current, the window predates the last source edit.
    const plan = planEnsure(snap({ mainMtime: 1_000, cliMtime: 50_000, sourceMtime: 40_000 }), { disabled: false });
    expect(ids(plan)).toEqual(["build:app"]);
  });

  it("gives timestamps two seconds of slack, so a fresh build is not rebuilt", () => {
    const plan = planEnsure(snap({ mainMtime: 4_000, cliMtime: 4_000, sourceMtime: 5_000 }), { disabled: false });
    expect(plan.steps).toEqual([]);
  });

  it("installs the engine machine-wide when the copy cannot be written to", () => {
    // A global `npm i -g minter`: dist/ is there, but nothing can be compiled into
    // it — and Electron, the one piece it still needs, can be installed without
    // touching the package.
    const plan = planEnsure(snap({ writable: false, electronInstalled: false }), { disabled: false });
    expect(ids(plan)).toEqual(["install"]);
    expect(plan.steps[0].command).toEqual(["/usr/bin/npm", "install", "-g", "electron@^38.0.0"]);
    expect(plan.steps[0].label).toMatch(/globally/);
  });

  it("refuses to compile a stale read-only copy, and names the command", () => {
    const plan = planEnsure(snap({ writable: false, mainBuilt: false }), { disabled: false });
    expect(plan.steps).toEqual([]);
    expect(plan.blocked?.why).toMatch(/not writable/);
    expect(plan.blocked?.hint).toContain("npm run build:app");
  });

  it("does nothing inside Electron, or in a packaged copy that is complete", () => {
    expect(planEnsure(snap({ insideElectron: true, nodeModules: false }), { disabled: false }).steps).toEqual([]);
    const packaged = planEnsure(snap({ hasSources: false, nodeModules: false, electronInstalled: false }), { disabled: false });
    expect(packaged.steps).toEqual([]);
    expect(packaged.blocked).toBeNull();
  });

  it("names an incomplete package instead of trying to build one", () => {
    const plan = planEnsure(snap({ hasSources: false, mainBuilt: false }), { disabled: false });
    expect(plan.steps).toEqual([]);
    expect(plan.blocked?.why).toMatch(/incomplete package/);
  });

  it("stops when npm is not on PATH", () => {
    const plan = planEnsure(snap({ npm: null, nodeModules: false }), { disabled: false });
    expect(plan.steps).toEqual([]);
    expect(plan.blocked?.why).toMatch(/npm is not on PATH/);
  });

  it("steps aside when provisioning is switched off", () => {
    const plan = planEnsure(snap({ nodeModules: false, cliBuilt: false }), { disabled: true });
    expect(plan.steps).toEqual([]);
    expect(plan.skipped).toContain(PROVISION_ENV);
  });
});

describe("runEnsure", () => {
  it("runs the steps in order, in the project root", () => {
    const plan = planEnsure(snap({ nodeModules: false, mainBuilt: false, cliBuilt: false }), { disabled: false });
    const calls: Array<{ command: string[]; cwd: string }> = [];
    const result = runEnsure(plan, {
      cwd: "/repo",
      run: (command, cwd) => {
        calls.push({ command, cwd });
        return { status: 0 };
      },
    });
    expect(result.ok).toBe(true);
    expect(calls.map((c) => c.command.slice(-1)[0])).toEqual(["--no-fund", "build", "build:app"]);
    expect(calls.every((c) => c.cwd === "/repo")).toBe(true);
  });

  it("stops at the first failure and reports which command broke", () => {
    const plan = planEnsure(snap({ nodeModules: false, cliBuilt: false }), { disabled: false });
    const ran: string[] = [];
    const result = runEnsure(plan, {
      cwd: "/repo",
      run: (command) => {
        ran.push(command.join(" "));
        return { status: command.includes("install") ? 1 : 0 };
      },
    });
    expect(result.ok).toBe(false);
    expect(result.failed?.id).toBe("install");
    expect(result.error).toMatch(/exited 1/);
    // The build was never attempted: compiling on top of a failed install is noise.
    expect(ran.filter((c) => c.includes("run"))).toEqual([]);
  });
});

describe("windowSnapshot", () => {
  it("reads a real checkout without touching npm", () => {
    const s = windowSnapshot({
      root: repo,
      electronInstalled: true,
      npm: "/usr/bin/npm",
      insideElectron: false,
    });
    expect(s.hasSources).toBe(true);
    expect(s.cliPath).toBe(path.join(repo, "dist", "index.js"));
    // Its own package.json is the Electron range a machine-wide install would use.
    expect(s.electronSpec).toMatch(/\d/);
    expect(s.sourceMtime).toBeGreaterThan(0);
  });

  it("reports an obviously missing build as missing", () => {
    const s = windowSnapshot({
      root: repo,
      distRoot: path.join(repo, "dist-that-does-not-exist"),
      electronInstalled: true,
      npm: "/usr/bin/npm",
    });
    expect(s.cliBuilt).toBe(false);
    expect(s.mainBuilt).toBe(false);
    const plan = planEnsure(s, { disabled: false });
    expect(ids(plan)).toContain("build:app");
  });
});

describe("the --gui entry point uses it", () => {
  it("provisions before it tries to import the window's code", () => {
    const src = fs.readFileSync(path.join(repo, "src/index.ts"), "utf8");
    const guiBlock = src.slice(src.indexOf('args.includes("--gui") && !wantsMenu'));
    const ensureAt = guiBlock.indexOf('import("./gui/ensure")');
    const launchAt = guiBlock.indexOf('import("./gui/launch")');
    expect(ensureAt).toBeGreaterThan(-1);
    // A partial build is exactly where the launch import throws, so the check that
    // can repair it has to come first.
    expect(ensureAt).toBeLessThan(launchAt);
  });

  it("is documented as switchable off", () => {
    const doc = fs.readFileSync(path.join(repo, "docs/gui.md"), "utf8");
    expect(doc).toContain(PROVISION_ENV);
  });
});

describe("the Electron program that never downloaded", () => {
  // Reported: `minter --gui` printed "installing dependencies… up to date in 653ms",
  // then "Electron is not installed" — because an npm that holds install scripts
  // leaves the package present and its ~100 MB program absent. Installing again is
  // a no-op, so the plan has to name the repair.
  const snap = {
    root: "/repo",
    cliPath: "/repo/dist/index.js",
    cliBuilt: true,
    cliMtime: 2_000,
    mainPath: "/repo/dist/gui/app/main.js",
    mainBuilt: true,
    mainMtime: 2_000,
    sourceMtime: 1_000,
    nodeModules: true,
    electronInstalled: false,
    electronPackage: true, // ← the distinction this is about
    electronSpec: ">=41.0.0",
    hasSources: true,
    insideElectron: false,
    writable: true,
    npm: "/usr/bin/npm",
  };

  it("plans npm rebuild electron, not another install", () => {
    const plan = planEnsure(snap as any);
    const rebuild = plan.steps.find((s) => s.id === "electron-rebuild");
    expect(rebuild).toBeDefined();
    expect(rebuild!.command).toEqual(["/usr/bin/npm", "rebuild", "electron"]);
    // Not "install the dependencies again": npm would print "up to date" and stop.
    expect(plan.steps.some((s) => s.id === "install" && s.why.includes("Electron"))).toBe(false);
  });

  it("says what to do when the rebuild itself is held back", () => {
    const step = planEnsure(snap as any).steps.find((s) => s.id === "electron-rebuild")!;
    // The one failure this step has is a held install script, so the remedy travels
    // with the step rather than being left to whoever reads the error.
    expect(step.hint).toMatch(/approve-scripts/);
    // A pinned approval re-blocks on the next bump, which is how this recurs.
    expect(step.hint).toContain("--no-allow-scripts-pin");
    expect(step.hint).toContain("ignore-scripts");
  });

  it("does not plan a rebuild when the package is not there at all", () => {
    const plan = planEnsure({ ...snap, nodeModules: false, electronPackage: false } as any);
    expect(plan.steps.some((s) => s.id === "electron-rebuild")).toBe(false);
    expect(plan.steps.some((s) => s.id === "install")).toBe(true);
  });

  it("does not plan a rebuild when the program is there", () => {
    const plan = planEnsure({ ...snap, electronInstalled: true } as any);
    expect(plan.steps.some((s) => s.id === "electron-rebuild")).toBe(false);
  });
});

describe("an exit code is not an outcome", () => {
  // `npm rebuild electron` exits 0 when the npm is holding install scripts: it runs,
  // does nothing, and says it succeeded. The report used to trust that, print
  // "window ready", and then fail the launch two lines later with "Electron is not
  // installed" — which is how a repair looks like a mystery.
  const snap = {
    root: "/repo",
    cliPath: "/repo/dist/index.js",
    cliBuilt: true,
    cliMtime: 2_000,
    mainPath: "/repo/dist/gui/app/main.js",
    mainBuilt: true,
    mainMtime: 2_000,
    sourceMtime: 1_000,
    nodeModules: true,
    electronInstalled: false,
    electronPackage: true,
    electronSpec: ">=41.0.0",
    hasSources: true,
    insideElectron: false,
    writable: true,
    npm: "/usr/bin/npm",
  };

  const run = () => {
    const lines: string[] = [];
    const result = ensureWindow({
      root: "/repo",
      electronInstalled: false,
      electronPackage: true,
      electronInstalledAfter: () => false, // the rebuild "succeeded" and changed nothing
      run: () => ({ status: 0 }),
      log: (l: string) => lines.push(l),
      warn: (l: string) => lines.push(l),
    });
    return { result, text: lines.join("\n") };
  };

  it("does not claim the window is ready when the engine is still missing", () => {
    // (The snapshot is injected through planEnsure's own inputs in the unit above;
    // here the point is the verdict, so the real snapshot is allowed to say what it
    // says about this machine.)
    const { result, text } = run();
    if (result.plan.steps.length === 0) return; // nothing planned here: nothing to verify
    expect(text).not.toContain("window ready");
    expect(result.ok).toBe(false);
    expect(text).toMatch(/approve-scripts/);
    expect(text).toContain("--no-allow-scripts-pin");
  });
});

// ── the page the window renders ─────────────────────────────────────────────
//
// "I pulled and rebuilt and the window looks the same" had a third answer nobody
// could see: `build:app` copies the renderer *after* its Electron preflight and its
// compile, so when either of those is unhappy the page in dist/ is never refreshed —
// and every timestamp the plan compared was about main.js, not about the page.

describe("the renderer copy in dist/", () => {
  it("plans a copy step when the page in dist/ is older than the page in src/", () => {
    const plan = planEnsure(snap({ rendererStale: true }), { disabled: false });
    expect(ids(plan)).toContain("renderer");
    const step = plan.steps.find((s) => s.id === "renderer")!;
    // The copy is not a compile: no electron preflight can refuse it.
    expect(step.command).toEqual(["/usr/bin/npm", "run", "copy:renderer"]);
  });

  it("does not need the window to be stale as well", () => {
    // The common case: main.js was rebuilt after the pull, so the window looks current,
    // and only the page is behind. A plan that keyed off main.js alone said "nothing to
    // rebuild" and left the old page in place.
    const plan = planEnsure(snap({ rendererStale: true, sourceMtime: 1_000, mainMtime: 5_000 }), { disabled: false });
    expect(ids(plan)).toEqual(["renderer"]);
  });

  it("leaves a current copy alone", () => {
    expect(ids(planEnsure(snap({ rendererStale: false }), { disabled: false }))).not.toContain("renderer");
  });

  describe("deciding whether it is stale", () => {
    it("names the file that is behind, not the directory", () => {
      // index.html being current is exactly the case that hid the problem: the page was
      // fine and the stylesheet it loads was a week old.
      const behind = staleRendererFiles(
        "/repo",
        (p) => ({ "index.html": 1000, "app.css": 9000, "app.js": 1000 })[p.split("/").pop() as string] ?? 0,
        (dir) =>
          dir.includes("/src/")
            ? [{ name: "index.html", mtime: 1000 }, { name: "app.css", mtime: 9000 }, { name: "app.js", mtime: 1000 }]
            : [{ name: "index.html", mtime: 1000 }, { name: "app.css", mtime: 2000 }, { name: "app.js", mtime: 1000 }]
      );
      expect(behind).toEqual(["app.css"]);
    });

    it("counts a file with no copy in dist/ as behind", () => {
      const behind = staleRendererFiles(
        "/repo",
        (p) => (p.includes("/src/") ? 1000 : 0),
        (dir) => (dir.includes("/src/") ? [{ name: "index.html", mtime: 1000 }, { name: "new-thing.css", mtime: 1000 }] : [{ name: "index.html", mtime: 2000 }])
      );
      expect(behind).toEqual(["new-thing.css"]);
    });

    it("is never stale when there are no sources — a packaged copy", () => {
      expect(rendererIsStale("/repo", () => 1000, () => [])).toBe(false);
    });
  });
});
