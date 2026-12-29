// The first-run setup script (scripts/setup.cjs).
//
// Only its decisions are tested here — the probes themselves are `which`, `ldd`
// and `npm`, which belong to the machine, not to the test suite. What matters is
// that the soname→package table has no holes and that the commands it prints are
// the ones an operator can paste.

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const requireCjs = createRequire(import.meta.url);
const setup = requireCjs("../scripts/setup.cjs");

describe("node version gate", () => {
  it("accepts Node 18 and newer, rejects older", () => {
    expect(setup.nodeOk("v18.0.0")).toBe(true);
    expect(setup.nodeOk("v20.20.2")).toBe(true);
    expect(setup.nodeOk("v22.1.0")).toBe(true);
    expect(setup.nodeOk("v16.20.2")).toBe(false);
    expect(setup.nodeMajor("20.20.2")).toBe(20);
  });
});

describe("the Electron step leaves the checkout clean", () => {
  it("pins the version the lockfile has, not whatever npm resolves to", () => {
    // `>=41.0.0` in package.json + `npm install --save-dev electron` resolves to the
    // newest major and writes that spec back into package.json. That made every pull
    // afterwards a merge over a tracked file. The lockfile's version is the one to
    // install, and --no-save keeps both manifests untouched.
    expect(setup.pinnedElectron()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("never passes a save flag to npm", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "scripts", "setup.cjs"), "utf8");
    // Every command the script runs, as written: runNpm([...]) is the only way it
    // invokes npm. (The prose above the code mentions the flags it must not use, so
    // this reads the calls, not the comments.)
    const calls = [
      ...src.matchAll(/runNpm\(\[([^\]]*)\]/g),
      ...src.matchAll(/const args = \[([^\]]*)\]/g),
    ].map((m) => m[1]);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      for (const flag of ["--save-dev", "--save-prod", "--save-peer", "--save\"", "-D\"", "-S\""]) {
        expect(args, `runNpm([${args}]) must not rewrite package.json`).not.toContain(flag);
      }
    }
    // And the Electron step is the one this was about: locked version, no save.
    const electron = calls.find((a) => a.includes("electron"));
    expect(electron).toBeDefined();
    expect(electron).toContain("--no-save");
  });
});

describe("missingLibs", () => {
  it("picks only the sonames the loader could not find", () => {
    const ldd = [
      "\tlinux-vdso.so.1 (0x00007ffd)",
      "\tlibgtk-3.so.0 => not found",
      "\tlibnss3.so => /lib/x86_64-linux-gnu/libnss3.so (0x00007f)",
      "\tlibgbm.so.1 => not found",
    ].join("\n");
    expect(setup.missingLibs(ldd)).toEqual(["libgbm.so.1", "libgtk-3.so.0"]);
  });

  it("returns nothing for a healthy binary or for ldd's own failure", () => {
    expect(setup.missingLibs("\tlibc.so.6 => /lib/libc.so.6\n")).toEqual([]);
    expect(setup.missingLibs("not a dynamic executable")).toEqual([]);
    expect(setup.missingLibs("")).toEqual([]);
  });
});

describe("soname → package table", () => {
  const table: Record<string, Record<string, string>> = setup.LIB_PACKAGES;

  it("names an apt, dnf and pacman package for every soname it knows", () => {
    for (const [lib, entry] of Object.entries(table)) {
      expect(entry.apt, `${lib} apt`).toBeTruthy();
      expect(entry.dnf, `${lib} dnf`).toBeTruthy();
      expect(entry.pacman, `${lib} pacman`).toBeTruthy();
    }
  });

  it("maps the library this project's own failure was about", () => {
    // The sandbox that produced docs/*.png fails on exactly this one.
    expect(setup.packageFor("libgtk-3.so.0", "apt-get")).toBe("libgtk-3-0");
    expect(setup.packageFor("libgtk-3.so.0", "dnf")).toBe("gtk3");
  });

  it("ignores the apt/dnf family name spelling", () => {
    expect(setup.familyOf("apt-get")).toBe("apt");
    expect(setup.familyOf("dnf")).toBe("dnf");
    expect(setup.packageFor("libnss3.so", "apt")).toBe(setup.packageFor("libnss3.so", "apt-get"));
  });
});

describe("packagesForLibs", () => {
  it("dedupes, sorts, and reports sonames it cannot name", () => {
    const { packages, unknown } = setup.packagesForLibs(
      ["libgtk-3.so.0", "libnss3.so", "libnss3.so", "libfrobnicate.so.9"],
      "apt-get"
    );
    expect(packages).toEqual(["libgtk-3-0", "libnss3"]);
    expect(unknown).toEqual(["libfrobnicate.so.9"]);
  });
});

describe("installCommand", () => {
  it("prints the command an operator would paste", () => {
    expect(setup.installCommand("apt-get", ["libgtk-3-0"])).toEqual([
      "sudo", "apt-get", "install", "-y", "libgtk-3-0",
    ]);
    expect(setup.installCommand("dnf", ["gtk3"])).toEqual(["sudo", "dnf", "install", "-y", "gtk3"]);
    expect(setup.installCommand("pacman", ["gtk3"])).toEqual(["sudo", "pacman", "-S", "--noconfirm", "gtk3"]);
    expect(setup.installCommand("apk", ["gtk+3.0"])).toEqual(["sudo", "apk", "add", "gtk+3.0"]);
  });

  it("drops sudo when it is already root", () => {
    expect(setup.installCommand("apt-get", ["libgtk-3-0"], { sudo: false })).toEqual([
      "apt-get", "install", "-y", "libgtk-3-0",
    ]);
  });

  it("never invents a package manager: with none found it says so", () => {
    const cmd = setup.installCommand(null, ["libgtk-3-0"]);
    expect(cmd.join(" ")).toContain("libgtk-3-0");
    expect(cmd.join(" ")).toContain("no package manager");
  });
});
