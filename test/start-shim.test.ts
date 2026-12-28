import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const require_ = createRequire(import.meta.url);
const repo = path.resolve(__dirname, "..");
const SHIM = path.join(repo, "scripts", "start.cjs");
const { plan, userArgs, ARTIFACTS } = require_("../scripts/start.cjs") as {
  plan: (state: {
    wantsGui: boolean;
    distExists: boolean;
    guiExists: boolean;
    depsReady: boolean;
    electronReady: boolean;
    skip: boolean;
  }) => string[];
  userArgs: (argv: string[]) => string[];
  ARTIFACTS: string[];
};

const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));

/** The state of a checkout that has everything built and installed. */
const built = {
  wantsGui: false,
  distExists: true,
  guiExists: true,
  depsReady: true,
  electronReady: true,
  skip: false,
};

describe("npm start (the script that builds before it runs)", () => {
  it("parses as plain node", () => {
    expect(() => execFileSync(process.execPath, ["--check", SHIM], { stdio: "pipe" })).not.toThrow();
  });

  it("is what `npm start` and `npm run app` both point at", () => {
    // One entry point. The two previous window bugs both came from two ways to
    // start the same app disagreeing about what to do.
    expect(pkg.scripts.start).toContain("scripts/start.cjs");
    expect(pkg.scripts.app).toContain("scripts/start.cjs");
    expect(pkg.scripts.app).toContain("--gui");
  });

  it("does nothing when everything is already built", () => {
    expect(plan(built)).toEqual([]);
  });

  it("builds the CLI on a fresh clone", () => {
    expect(plan({ ...built, distExists: false })).toEqual(["setup"]);
  });

  it("installs dependencies before trying to build", () => {
    expect(plan({ ...built, depsReady: false })).toEqual(["setup"]);
  });

  it("compiles the window only for --gui", () => {
    const noWindow = plan({ ...built, guiExists: false });
    expect(noWindow).toEqual([]);
    const withWindow = plan({ ...built, guiExists: false, wantsGui: true });
    expect(withWindow).toEqual(["build:app"]);
  });

  it("fetches Electron for --gui but never for the plain CLI", () => {
    expect(plan({ ...built, electronReady: false })).toEqual([]);
    expect(plan({ ...built, electronReady: false, wantsGui: true })).toEqual(["setup"]);
  });

  it("does one setup pass, not two, when several things are missing", () => {
    const steps = plan({ ...built, distExists: false, depsReady: false, guiExists: false, wantsGui: true });
    expect(steps).toEqual(["setup", "build:app"]);
  });

  it("honours the skip switch", () => {
    expect(plan({ ...built, distExists: false, wantsGui: true, skip: true })).toEqual([]);
  });

  it("counts a half-built dist as not built", () => {
    // dist/index.js requires ./gui/launch for --gui only, so a dist without it looks
    // healthy until the window is asked for — and then throws MODULE_NOT_FOUND.
    expect(ARTIFACTS.some((f) => f.endsWith("index.js"))).toBe(true);
    expect(ARTIFACTS.some((f) => f.endsWith(path.join("gui", "launch.js")))).toBe(true);
  });

  it("asks the same question setup.cjs asks, from the same list", () => {
    const setup = fs.readFileSync(path.join(repo, "scripts", "setup.cjs"), "utf8");
    expect(setup).toContain("dist-artifacts.cjs");
    expect(setup).toContain("distBuilt()");
  });

  it("passes the user's arguments through, `--` and all", () => {
    expect(userArgs(["node", "start.cjs", "--gui"])).toEqual(["--gui"]);
    expect(userArgs(["node", "start.cjs", "--", "--gui"])).toEqual(["--gui"]);
    expect(userArgs(["node", "start.cjs", "--mints", "0xabc", "--at", "in 5m"])).toEqual([
      "--mints",
      "0xabc",
      "--at",
      "in 5m",
    ]);
    expect(userArgs(["node", "start.cjs"])).toEqual([]);
  });

  it("hand-run the CLI directly, rather than recursing through npm scripts", () => {
    const source = fs.readFileSync(SHIM, "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    // Spawning `npm run app`/`npm start` from here would be an infinite loop; the
    // handoff must be dist/index.js.
    expect(code).not.toMatch(/run",\s*"app"/);
    expect(code).not.toMatch(/run",\s*"start"/);
    expect(code).toContain("dist");
    expect(code).toContain("index.js");
  });
});
