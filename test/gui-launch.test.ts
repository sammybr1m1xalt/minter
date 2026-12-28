// `--gui` decides between the window and the shell menu (src/gui/launch.ts).
//
// The decision is pure, so every "this machine cannot draw a window" case can be
// tested here without Electron, a display or a dist/ directory.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extraElectronArgs, planWindowLaunch, windowEntry, type LaunchInputs } from "../src/gui/launch";

const base: LaunchInputs = {
  binary: "/opt/electron/electron",
  mainBuilt: true,
  platform: "linux",
  display: ":0",
  mainPath: "/repo/dist/gui/app/main.js",
};

afterEach(() => {
  delete process.env.MINTER_NO_SANDBOX;
  delete process.env.MINTER_ELECTRON_ARGS;
});

describe("planWindowLaunch", () => {
  it("opens the window when the binary, the build and a display are all there", () => {
    const plan = planWindowLaunch(base);
    expect(plan).toEqual({ kind: "window", binary: base.binary, args: [base.mainPath] });
  });

  it("falls back to the menu, with the fix, when Electron is not installed", () => {
    const plan = planWindowLaunch({ ...base, binary: null });
    expect(plan.kind).toBe("menu");
    if (plan.kind === "menu") {
      expect(plan.reason).toMatch(/Electron is not installed/);
      expect(plan.hint).toBe("npm run setup:window");
    }
  });

  it("falls back when the window has not been built", () => {
    const plan = planWindowLaunch({ ...base, mainBuilt: false });
    expect(plan.kind).toBe("menu");
    if (plan.kind === "menu") expect(plan.hint).toBe("npm run build:app");
  });

  it("falls back on Linux with no display, and says how to get one", () => {
    const plan = planWindowLaunch({ ...base, display: undefined });
    expect(plan.kind).toBe("menu");
    if (plan.kind === "menu") {
      expect(plan.reason).toMatch(/No display/);
      expect(plan.hint).toMatch(/x\.org|xvfb-run/);
    }
  });

  it("does not care about DISPLAY on macOS or Windows", () => {
    for (const platform of ["darwin", "win32"] as NodeJS.Platform[]) {
      const plan = planWindowLaunch({ ...base, platform, display: undefined });
      expect(plan.kind).toBe("window");
    }
  });

  it("only drops the Chromium sandbox when explicitly asked", () => {
    expect(planWindowLaunch(base)).toMatchObject({ args: [base.mainPath] });
    process.env.MINTER_NO_SANDBOX = "1";
    const optOut = planWindowLaunch(base);
    expect(optOut.kind).toBe("window");
    if (optOut.kind === "window") expect(optOut.args).toEqual(["--no-sandbox", base.mainPath]);
  });
});

describe("extraElectronArgs", () => {
  it("splits a passthrough string and ignores blank ones", () => {
    expect(extraElectronArgs("")).toEqual([]);
    expect(extraElectronArgs(undefined)).toEqual([]);
    expect(extraElectronArgs("  --disable-gpu   --ozone-platform=x11 ")).toEqual([
      "--disable-gpu",
      "--ozone-platform=x11",
    ]);
  });

  it("appends them before the entry point, so the app still receives it", () => {
    process.env.MINTER_ELECTRON_ARGS = "--ozone-platform=x11";
    const plan = planWindowLaunch(base);
    expect(plan).toEqual({
      kind: "window",
      binary: base.binary,
      args: ["--ozone-platform=x11", base.mainPath],
    });
  });
});

describe("windowEntry", () => {
  it("looks under <root>/gui/app/main.js and reports whether it exists", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "minter-entry-"));
    try {
      const before = windowEntry(root);
      expect(before.mainPath).toBe(path.join(root, "gui", "app", "main.js"));
      expect(before.mainBuilt).toBe(false);

      fs.mkdirSync(path.join(root, "gui", "app"), { recursive: true });
      fs.writeFileSync(before.mainPath, "// compiled main\n");
      expect(windowEntry(root).mainBuilt).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
