// `--gui` decides between the window and the shell menu (src/gui/launch.ts).
//
// The decision is pure, so every "this machine cannot draw a window" case can be
// tested here without Electron, a display or a dist/ directory.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MIN_ELECTRON_MAJOR,
  extraElectronArgs,
  findElectron,
  majorOf,
  planWindowLaunch,
  diagnoseElectron,
  electronProbeLines,
  electronPackageWithoutBinary,
  windowEntry,
  type LaunchInputs,
} from "../src/gui/launch";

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

  it("names the held install scripts when the package is there but the program is not", () => {
    // Reported: `minter --gui` said "installing dependencies… up to date", then
    // "Electron is not installed → npm run setup:window", which reinstalls the same
    // package, runs no install script (the npm holds them), and lands here again.
    const plan = planWindowLaunch({ ...base, binary: null, electronPackageWithoutBinary: true });
    expect(plan.kind).toBe("menu");
    if (plan.kind === "menu") {
      expect(plan.reason).toMatch(/never ran/i);
      expect(plan.reason).toMatch(/install scripts/i);
      expect(plan.hint).toMatch(/approve-scripts/);
      expect(plan.hint).toContain("--no-allow-scripts-pin");
      expect(plan.hint).toMatch(/npm rebuild electron/);
      // Not the loop it used to print.
      expect(plan.hint).not.toBe("npm run setup:window");
    }
  });

  // Every way the engine can fail has the same second answer, and it is not "go and
  // fix your machine": the window is a renderer over a driver, and both can be served
  // over loopback HTTP. Reported as "the electron module issue has persisted again,
  // disabling the window from opening" — the window was the thing that should not
  // have been disabled.
  it("offers the browser window when the program never downloaded", () => {
    const plan = planWindowLaunch({ ...base, binary: null, electronPackageWithoutBinary: true });
    expect(plan.kind).toBe("menu");
    if (plan.kind === "menu") expect(plan.browserFallback).toBe(true);
  });

  it("offers the browser window when Electron is not installed at all", () => {
    const plan = planWindowLaunch({ ...base, binary: null });
    expect(plan.kind).toBe("menu");
    if (plan.kind === "menu") expect(plan.browserFallback).toBe(true);
  });

  it("does not offer it for the two reasons a browser would not help", () => {
    // No display: a browser window needs one too. No build: the browser mode serves
    // the same dist/, so it would fail in exactly the same way.
    const noDisplay = planWindowLaunch({ ...base, platform: "linux", display: undefined });
    expect(noDisplay.kind).toBe("menu");
    if (noDisplay.kind === "menu") expect(noDisplay.browserFallback).toBeUndefined();
    const noBuild = planWindowLaunch({ ...base, mainBuilt: false });
    expect(noBuild.kind).toBe("menu");
    if (noBuild.kind === "menu") expect(noBuild.browserFallback).toBeUndefined();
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

/** A fake Electron package: <dir>/path.txt + <dir>/dist/<rel> + package.json. */
function fakeElectron(root: string, version: string, rel = "electron") {
  const dir = path.join(root, "electron");
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "path.txt"), rel);
  fs.writeFileSync(path.join(dir, "dist", rel), "#!/bin/sh\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "electron", version }));
  return dir;
}

describe("finding an Electron anywhere on the machine", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "minter-electron-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("reads the version out of the package it found", () => {
    const dir = fakeElectron(tmp, "45.8.2");
    const found = findElectron({ packageDirs: [dir], pathDirs: [], platform: "linux" });
    expect(found).toMatchObject({ version: "45.8.2", source: "given" });
    expect(found!.binary).toBe(path.join(dir, "dist", "electron"));
  });

  it("accepts a global npm prefix when this project has none", () => {
    const prefix = path.join(tmp, "prefix");
    const dir = path.join(prefix, "lib", "node_modules");
    fs.mkdirSync(path.join(dir, "electron", "dist"), { recursive: true });
    fs.writeFileSync(path.join(dir, "electron", "path.txt"), "electron");
    fs.writeFileSync(path.join(dir, "electron", "dist", "electron"), "");
    fs.writeFileSync(path.join(dir, "electron", "package.json"), JSON.stringify({ version: "41.7.1" }));

    const found = findElectron({
      env: { npm_config_prefix: prefix },
      packageDirs: undefined,
      pathDirs: [],
      platform: "linux",
    });
    // npm_config_prefix is one of the places looked at; finding it there is what
    // makes `npm i -g electron` usable.
    expect(found?.version).toBe("41.7.1");
  });

  it("falls back to a bare electron on PATH", () => {
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "electron"), "");
    const found = findElectron({ packageDirs: [path.join(tmp, "nothing-here")], pathDirs: [bin], platform: "linux" });
    expect(found).toMatchObject({ source: "PATH", version: null });
  });

  it("returns null rather than guessing", () => {
    expect(findElectron({ packageDirs: [], pathDirs: [], platform: "linux" })).toBeNull();
  });

  it("launches an old Electron with a warning instead of refusing", () => {
    const plan = planWindowLaunch({ ...base, electronVersion: "11.4.0" });
    expect(plan.kind).toBe("window");
    if (plan.kind !== "window") throw new Error("unreachable");
    expect(plan.warn).toContain("11.4.0");
    expect(plan.warn).toContain(String(MIN_ELECTRON_MAJOR));
  });

  it("says nothing extra for a version it knows", () => {
    for (const v of ["22.0.0", "41.7.1", "45.8.2", null, undefined]) {
      const plan = planWindowLaunch({ ...base, electronVersion: v });
      expect(plan.kind).toBe("window");
      if (plan.kind === "window") expect(plan.warn).toBeUndefined();
    }
  });

  it("reports the version it is about to run", () => {
    const plan = planWindowLaunch({ ...base, electronVersion: "45.8.2", electronSource: "global npm" });
    if (plan.kind !== "window") throw new Error("expected the window");
    expect(plan.version).toBe("45.8.2");
    expect(plan.source).toBe("global npm");
  });

  it("parses majors out of prereleases and rubbish", () => {
    expect(majorOf("45.8.2")).toBe(45);
    expect(majorOf("46.0.0-beta.3")).toBe(46);
    expect(majorOf("")).toBeNull();
    expect(majorOf(null)).toBeNull();
  });
});

describe("electronPackageWithoutBinary", () => {
  it("finds a package directory that has no binary in it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "electron-pkg-"));
    try {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "electron", version: "41.7.1" }));
      // No dist/, no path.txt: exactly the state an npm that holds install scripts
      // leaves behind.
      const found = electronPackageWithoutBinary({ packageDirs: [dir], pathDirs: [] });
      expect(found).toEqual({ dir, version: "41.7.1" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says nothing when the binary is there", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "electron-pkg-"));
    try {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "electron", version: "41.7.1" }));
      fs.mkdirSync(path.join(dir, "dist"));
      fs.writeFileSync(path.join(dir, "path.txt"), "electron");
      fs.writeFileSync(path.join(dir, "dist", "electron"), "");
      expect(electronPackageWithoutBinary({ packageDirs: [dir], pathDirs: [] })).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says nothing when there is no package at all", () => {
    expect(electronPackageWithoutBinary({ packageDirs: ["/nonexistent/electron"], pathDirs: [] })).toBeNull();
  });
});

describe("diagnoseElectron — the evidence behind the claim", () => {
  const tmp = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "electron-diag-"));
    for (const [rel, body] of Object.entries(files)) {
      const f = path.join(dir, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, body);
    }
    return dir;
  };

  it("says what each directory held, not just that nothing was found", () => {
    const empty = tmp({});
    const withPkg = tmp({ "package.json": JSON.stringify({ name: "electron", version: "41.7.1" }), "path.txt": "electron" });
    try {
      const diag = diagnoseElectron({ packageDirs: [empty, withPkg], pathDirs: [] });
      expect(diag.found).toBeNull();
      expect(diag.candidates).toEqual([
        { dir: empty, packageJson: false, version: null, pathTxt: null, binary: null },
        { dir: withPkg, packageJson: true, version: "41.7.1", pathTxt: "electron", binary: null },
      ]);
      const lines = electronProbeLines(diag).join("\n");
      // The two facts that tell "not installed" from "installed but held".
      expect(lines).toMatch(/package ✓/);
      expect(lines).toMatch(/program ✗/);
      expect(lines).toMatch(/path\.txt "electron"/);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
      fs.rmSync(withPkg, { recursive: true, force: true });
    }
  });

  it("reports the program when there is one, with where it came from", () => {
    const dir = tmp({
      "package.json": JSON.stringify({ name: "electron", version: "41.7.1" }),
      "path.txt": "electron",
      "dist/electron": "",
    });
    try {
      const diag = diagnoseElectron({ packageDirs: [dir], pathDirs: [] });
      expect(diag.found?.binary).toBe(path.join(dir, "dist", "electron"));
      expect(electronProbeLines(diag)[0]).toContain(path.join(dir, "dist", "electron"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is what the fallback asks for when Electron is the reason", () => {
    const plan = planWindowLaunch({ ...base, binary: null });
    expect(plan.kind).toBe("menu");
    if (plan.kind === "menu") expect(plan.electronProbe).toBe(true);
    // …and not when the reason is something else entirely.
    const display = planWindowLaunch({ ...base, display: undefined });
    if (display.kind === "menu") expect(display.electronProbe).toBeUndefined();
  });
});

describe("the search list says each place once", () => {
  // Reported: the probe printed the project's node_modules/electron three times and
  // each global prefix twice, because three project candidates collapse to one path
  // and the prefix list had a copy-pasted line. Nine lines for five places.
  it("publishes no duplicate directories on this checkout", () => {
    const diag = diagnoseElectron();
    const dirs = diag.candidates.map((c) => c.dir);
    expect(new Set(dirs).size).toBe(dirs.length);
    expect(dirs.some((d) => d.endsWith(path.join("node_modules", "electron")))).toBe(true);
    // The global prefixes are still searched: dropping repeats, not candidates.
    expect(dirs.length).toBeGreaterThan(1);
  });

  it("names the version of any package it finds there", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "electron-ver-"));
    try {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "electron", version: "30.0.9" }));
      const diag = diagnoseElectron({ packageDirs: [dir], pathDirs: [] });
      expect(diag.candidates[0].version).toBe("30.0.9");
      expect(electronProbeLines(diag).join("\n")).toContain("package ✓ 30.0.9");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says when a global copy is standing in for the project's own", () => {
    const plan = planWindowLaunch({
      ...base,
      electronSource: "global npm",
      electronVersion: "30.0.9",
      electronPackageWithoutBinary: { dir: "/repo/node_modules/electron", version: "41.7.1" },
    });
    expect(plan.kind).toBe("window");
    if (plan.kind === "window") {
      expect(plan.source).toBe("global npm");
      expect(plan.note).toMatch(/no program \(npm rebuild electron\)/);
      expect(plan.note).toMatch(/global npm copy v30\.0\.9/);
    }
    // The project's own copy, working: nothing to explain.
    const own = planWindowLaunch({ ...base, electronSource: "this project", electronVersion: "41.7.1" });
    if (own.kind === "window") expect(own.note).toBeUndefined();
  });
});
