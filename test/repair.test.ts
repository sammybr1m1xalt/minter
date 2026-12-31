// `--update` fixes the install; `--doctor` only reads it.
//
// The failures that get reported are not "the code moved", they are "my install is
// broken": dependencies that drifted from the lockfile, an Electron whose download
// never ran, a window whose page was never copied. Each has one command that repairs
// it. These tests pin which command, for which fact, and that a fix is never attempted
// twice — a repair loop is how a self-healing tool becomes a hang.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { diagnose, repair, RENDERER_FILES, type Finding } from "../src/repair";
import { finishUpdate } from "../src/update-cli";

/** A checkout that is completely sound, then broken one way at a time. */
function tree(mutate: (put: (rel: string, ageSeconds?: number) => void, root: string) => void = () => {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minter-repair-"));
  const put = (rel: string, ageSeconds = 0) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x");
    const t = new Date(Date.now() - ageSeconds * 1000);
    fs.utimesSync(file, t, t);
  };
  put("package.json", 200);
  put("package-lock.json", 100);
  put("node_modules/.package-lock.json", 50);
  put("node_modules/typescript/package.json");
  put("src/index.ts", 40);
  put("dist/index.js", 20);
  put("dist/update-cli.js", 20);
  put("dist/gui/app/main.js", 20);
  for (const file of RENDERER_FILES) put(`dist/gui/app/renderer/${file}`, 20);
  mutate(put, root);
  return root;
}

const levels = (findings: Finding[]) => findings.map((f) => `${f.level}:${f.id}`);
const fixOf = (findings: Finding[], id: string) => findings.find((f) => f.id === id)?.fix?.command.join(" ");

describe("diagnose", () => {
  it("says clean, once, when nothing is wrong", () => {
    const root = tree();
    const findings = diagnose({ root, npm: "npm", electronPackage: true, electronProgram: true, platform: "darwin" });
    expect(levels(findings)).toEqual(["ok:clean"]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("asks for an install when node_modules is not there", () => {
    const root = tree((_put, r) => fs.rmSync(path.join(r, "node_modules"), { recursive: true, force: true }));
    const findings = diagnose({ root, npm: "npm", platform: "darwin" });
    expect(levels(findings)).toContain("fail:deps-missing");
    expect(fixOf(findings, "deps-missing")).toBe("npm install --include=dev --no-audit --no-fund --no-save");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("asks for an install when the lockfile is newer than the installed tree", () => {
    // What a pull that only bumps dependencies looks like on disk.
    const root = tree((put) => put("package-lock.json", -30));
    const findings = diagnose({ root, npm: "npm", platform: "darwin" });
    expect(levels(findings)).toContain("warn:deps-drift");
    expect(fixOf(findings, "deps-drift")).toMatch(/^npm install/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("names a missing compiler, which is the confusing one", () => {
    const root = tree((_put, r) => fs.rmSync(path.join(r, "node_modules", "typescript"), { recursive: true, force: true }));
    expect(levels(diagnose({ root, npm: "npm", platform: "darwin" }))).toContain("fail:tsc-missing");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("asks for a build when the CLI or the window is missing or behind", () => {
    const noCli = tree((_put, r) => fs.rmSync(path.join(r, "dist", "index.js"), { force: true }));
    expect(fixOf(diagnose({ root: noCli, npm: "npm", platform: "darwin" }), "cli-missing")).toBe("npm run build");
    fs.rmSync(noCli, { recursive: true, force: true });

    const partial = tree((_put, r) => fs.rmSync(path.join(r, "dist", "update-cli.js"), { force: true }));
    expect(levels(diagnose({ root: partial, npm: "npm", platform: "darwin" }))).toContain("fail:cli-missing");
    fs.rmSync(partial, { recursive: true, force: true });

    const stale = tree((put) => put("src/index.ts", -10));
    expect(fixOf(diagnose({ root: stale, npm: "npm", platform: "darwin" }), "cli-stale")).toBe("npm run build");
    fs.rmSync(stale, { recursive: true, force: true });
  });

  it("asks for the window build when its page was never copied", () => {
    // The state that cost a whole conversation: main.js current, page absent.
    const root = tree((_put, r) => fs.rmSync(path.join(r, "dist", "gui", "app", "renderer", "app.css")));
    const findings = diagnose({ root, npm: "npm", platform: "darwin" });
    expect(levels(findings)).toContain("fail:window-page-missing");
    expect(fixOf(findings, "window-page-missing")).toBe("npm run build:app");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("asks for Electron's own download, with the flags that show why it failed", () => {
    const root = tree();
    const findings = diagnose({ root, npm: "npm", electronPackage: true, electronProgram: false, platform: "darwin" });
    expect(levels(findings)).toContain("fail:electron-program");
    expect(fixOf(findings, "electron-program")).toBe("npm rebuild electron --foreground-scripts");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("says when the npm is the reason the download never ran", () => {
    const root = tree();
    const findings = diagnose({
      root,
      npm: "npm",
      electronPackage: true,
      electronProgram: false,
      installPolicy: { npmVersion: "11.16.0", ignoreScripts: false, supportsApprove: true, pending: ["electron"] },
      platform: "darwin",
    });
    expect(findings.find((f) => f.id === "electron-program")?.detail).toMatch(/holds install scripts/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not promise a command for a missing system library or a missing display", () => {
    // No repository command installs libgtk-3 or invents a display; saying so is the
    // honest answer, and the command it does print is one a person can read.
    const root = tree();
    const findings = diagnose({
      root,
      npm: "npm",
      electronPackage: true,
      electronProgram: true,
      platform: "linux",
      display: undefined,
      sharedLibrary: (name) => name !== "libgtk-3.so.0",
    });
    const libs = findings.find((f) => f.id === "system-libs");
    expect(libs?.level).toBe("warn");
    expect(libs?.fix?.command.join(" ")).toMatch(/libgtk-3-0/);
    expect(levels(findings)).toContain("warn:no-display");
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("repair", () => {
  const finding = (id: string, command: string[]): Finding => ({
    id,
    level: "fail",
    area: id,
    detail: "broken",
    fix: { why: "because", command },
  });

  it("runs the fix, then reports the machine as it is afterwards", () => {
    let fixed = false;
    const result = repair({
      root: "/repo",
      run: (command) => {
        if (command.join(" ") === "npm install") fixed = true;
        return { status: 0 };
      },
      diagnose: () => (fixed ? [{ id: "clean", level: "ok", area: "all", detail: "fine" }] : [finding("deps", ["npm", "install"])]),
    });
    expect(result.ran).toHaveLength(1);
    expect(result.ran[0].ok).toBe(true);
    expect(result.remaining).toEqual([]);
  });

  it("never runs the same fix twice, even when the problem survives", () => {
    // A failed `npm install` is a failed `npm install`: looping is a hang, not a repair.
    let runs = 0;
    const result = repair({
      root: "/repo",
      run: () => {
        runs += 1;
        return { status: 1, error: new Error("EACCES") };
      },
      diagnose: () => [finding("deps", ["npm", "install"])],
      rounds: 3,
    });
    expect(runs).toBe(1);
    expect(result.ran[0].ok).toBe(false);
    expect(result.ran[0].error).toMatch(/EACCES/);
    expect(result.remaining.map((f) => f.id)).toEqual(["deps"]);
  });

  it("leaves a problem with no command alone", () => {
    let runs = 0;
    const result = repair({
      root: "/repo",
      run: () => {
        runs += 1;
        return { status: 0 };
      },
      diagnose: () => [{ id: "no-display", level: "warn", area: "engine", detail: "no DISPLAY" }],
    });
    expect(runs).toBe(0);
    expect(result.remaining.map((f) => f.id)).toEqual(["no-display"]);
  });
});

// The switch itself: `--update` runs the pass, `--check` does not, and a library
// caller that did not ask gets nothing run on its behalf. A `--check` that installed
// things would be the worst kind of surprise.
describe("what --update does about it", () => {
  // The machine, as a function of what has been done to it: installing clears the
  // drift, which is what makes the exit code meaningful.
  let installed = false;
  const broken = (): Finding[] =>
    installed
      ? [{ id: "clean", level: "ok", area: "everything checked", detail: "fine" }]
      : [{ id: "deps-drift", level: "warn", area: "dependencies", detail: "lockfile newer", fix: { why: "drift", command: ["npm", "install"] } }];

  /** A checkout whose build is current, so the only work left is the repair pass. */
  const healthy = () => {
    const root = tree();
    fs.mkdirSync(path.join(root, "node_modules", "electron"), { recursive: true });
    return root;
  };

  it("runs the repair when the caller asked for it", () => {
    const root = healthy();
    const ran: string[] = [];
    const code = finishUpdate({
      root,
      snap: { version: "1.7.18", npm: "/usr/bin/npm" } as never,
      changed: [],
      check: false,
      repair: true,
      findings: broken,
      deps: {
        run: (command) => {
          ran.push(command.join(" "));
          if (command.join(" ") === "npm install") installed = true;
          return { status: 0 };
        },
      },
    } as never);
    expect(ran).toContain("npm install");
    expect(code).toBe(0);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not, when it was not asked", () => {
    const root = healthy();
    const ran: string[] = [];
    finishUpdate({
      root,
      snap: { version: "1.7.18", npm: "/usr/bin/npm" } as never,
      changed: [],
      check: false,
      findings: broken,
      deps: {
        run: (command) => {
          ran.push(command.join(" "));
          return { status: 0 };
        },
      },
    } as never);
    expect(ran).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
