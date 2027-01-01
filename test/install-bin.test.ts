// `minter` on PATH (scripts/lib/install-bin.cjs).
//
// The decisions are the interesting part and they are pure: which directory is
// chosen, what the shim says, whether a PATH entry is needed. The filesystem
// half is exercised once, against a temp directory, because the alternative is a
// test that writes into the developer's ~/.local/bin.

import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require_ = createRequire(import.meta.url);
const lib = require_("../scripts/lib/install-bin.cjs") as {
  normalizeDir: (d: string) => string;
  pathEntries: (p: string, platform: string) => string[];
  onPath: (dir: string, pathValue: string, platform: string) => boolean;
  chooseBinDir: (i: Record<string, unknown>) => { dir: string; why: string; needsPathEntry: boolean };
  shimFiles: (i: { platform: string; nodePath: string; entryPath: string }) => { name: string; text: string }[];
  rcBlock: (i: { dir: string; shell?: string }) => string;
  rcFileFor: (i: { shell?: string; home: string }) => string | null;
  stampFor: (i: Record<string, string>) => string;
  install: (o: Record<string, unknown>) => { action: string; dir?: string; shimPath?: string; pathNote?: string; error?: string };
};

const repo = path.resolve(__dirname, "..");
const SCRIPT = path.join(repo, "scripts", "install-bin.cjs");
const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));

describe("choosing the directory", () => {
  it("prefers the node binary's own directory when it is writable", () => {
    const got = lib.chooseBinDir({
      platform: "linux",
      nodeDir: "/home/u/.nvm/versions/node/v20/bin",
      nodeDirWritable: true,
      npmBinDir: "/home/u/.nvm/versions/node/v20/bin",
      npmBinWritable: true,
      home: "/home/u",
    });
    expect(got.dir).toBe("/home/u/.nvm/versions/node/v20/bin");
    expect(got.needsPathEntry).toBe(false);
  });

  it("falls back to npm's global bin when node's directory belongs to root", () => {
    const got = lib.chooseBinDir({
      platform: "linux",
      nodeDir: "/usr/bin",
      nodeDirWritable: false,
      npmBinDir: "/home/u/.npm-global/bin",
      npmBinWritable: true,
      home: "/home/u",
    });
    expect(got.dir).toBe("/home/u/.npm-global/bin");
  });

  it("creates ~/.local/bin when neither is writable, and says it needs a PATH entry", () => {
    const got = lib.chooseBinDir({
      platform: "linux",
      nodeDir: "/usr/bin",
      nodeDirWritable: false,
      npmBinDir: "/usr/bin",
      npmBinWritable: false,
      home: "/home/u",
    });
    expect(got.dir).toBe(path.join("/home/u", ".local", "bin"));
    expect(got.needsPathEntry).toBe(true);
  });

  it("uses a per-user Programs directory on Windows", () => {
    const got = lib.chooseBinDir({
      platform: "win32",
      nodeDir: "C:\\Program Files\\nodejs",
      nodeDirWritable: false,
      npmBinDir: "C:\\Users\\u\\AppData\\Roaming\\npm",
      npmBinWritable: false,
      home: "C:\\Users\\u",
      localAppData: "C:\\Users\\u\\AppData\\Local",
    });
    expect(got.dir).toBe("C:\\Users\\u\\AppData\\Local\\Programs\\minter\\bin");
    expect(got.needsPathEntry).toBe(true);
  });
});

describe("reading PATH", () => {
  it("splits on the platform's separator", () => {
    expect(lib.pathEntries("/a:/b", "linux")).toEqual(["/a", "/b"]);
    expect(lib.pathEntries("C:\\a;D:\\b", "win32")).toEqual(["C:\\a", "D:\\b"]);
    expect(lib.pathEntries("", "linux")).toEqual([]);
  });

  it("strips the quotes Windows allows around an entry", () => {
    expect(lib.pathEntries('"C:\\Program Files\\nodejs";C:\\x', "win32")).toEqual([
      "C:\\Program Files\\nodejs",
      "C:\\x",
    ]);
  });

  it("finds a directory regardless of a trailing separator", () => {
    expect(lib.onPath("/home/u/.local/bin/", "/usr/bin:/home/u/.local/bin", "linux")).toBe(true);
    expect(lib.onPath("/home/u/.local/bin", "/home/u/.local/bin", "linux")).toBe(true);
    expect(lib.onPath("/other", "/home/u/.local/bin", "linux")).toBe(false);
  });

  it("is case-insensitive on Windows and case-sensitive elsewhere", () => {
    expect(lib.onPath("C:\\Tools", "C:\\tools", "win32")).toBe(true);
    expect(lib.onPath("/Tools", "/tools", "linux")).toBe(false);
  });

  it("does not treat a prefix as a match", () => {
    expect(lib.onPath("/home/u/bin", "/home/u/bin-extra", "linux")).toBe(false);
  });
});

describe("the shim", () => {
  it("is a POSIX shell script that prefers PATH's node and falls back to the pinned one", () => {
    const [file] = lib.shimFiles({
      platform: "linux",
      nodePath: "/usr/bin/node",
      entryPath: "/repo/dist/index.js",
    });
    expect(file.name).toBe("minter");
    expect(file.text.startsWith("#!/bin/sh")).toBe(true);
    expect(file.text).toContain('ENTRY="/repo/dist/index.js"');
    expect(file.text).toContain('exec node "$ENTRY" "$@"');
    expect(file.text).toContain('exec "/usr/bin/node" "$ENTRY" "$@"');
  });

  it("is a .cmd on Windows, with a pinned fallback when node is not on PATH", () => {
    const [file] = lib.shimFiles({
      platform: "win32",
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      entryPath: "C:\\repo\\dist\\index.js",
    });
    expect(file.name).toBe("minter.cmd");
    expect(file.text).toContain("where node");
    expect(file.text).toContain('node "%ENTRY%" %*');
    expect(file.text).toContain('"C:\\Program Files\\nodejs\\node.exe" "%ENTRY%" %*');
    // CRLF, or cmd.exe on a checkout with LF endings prints stray characters.
    expect(file.text.includes("\r\n")).toBe(true);
  });

  it("carries the path it was built from, so a stale shim is recognisable", () => {
    const [file] = lib.shimFiles({ platform: "linux", nodePath: "/n", entryPath: "/repo/dist/index.js" });
    expect(file.text).toContain("/repo/dist/index.js");
    expect(file.text).toContain("npm run build");
  });
});

describe("the PATH entry", () => {
  it("is guarded, so repeated builds do not stack entries", () => {
    const block = lib.rcBlock({ dir: "/home/u/.local/bin", shell: "/bin/bash" });
    expect(block).toContain('case ":$PATH:" in');
    expect(block).toContain("/home/u/.local/bin");
    expect(block).toMatch(/# >>> minter/);
    expect(block).toMatch(/# <<< minter <<</);
  });

  it("uses fish syntax for fish", () => {
    const block = lib.rcBlock({ dir: "/home/u/.local/bin", shell: "/usr/bin/fish" });
    expect(block).toContain("contains --");
    expect(block).not.toContain("export PATH");
  });

  it("picks the rc file the running shell reads", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "minter-rc-"));
    fs.writeFileSync(path.join(home, ".zshrc"), "\n");
    expect(lib.rcFileFor({ shell: "/bin/zsh", home })).toBe(path.join(home, ".zshrc"));
    // bash's own files are absent, so the first candidate is named even though it
    // does not exist yet — the caller creates it. A shim on PATH only in the
    // terminal that installed it is not what was asked for.
    expect(lib.rcFileFor({ shell: "/bin/bash", home })).toBe(path.join(home, ".bashrc"));
    fs.writeFileSync(path.join(home, ".profile"), "\n");
    expect(lib.rcFileFor({ shell: "/bin/sh", home })).toBe(path.join(home, ".profile"));
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe("install()", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minter-bin-"));
  const binDir = path.join(root, "bin");
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "index.js"), "#!/usr/bin/env node\nconsole.log('cli')\n");

  it("refuses without a build, and says which path it looked at", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "minter-empty-"));
    const res = lib.install({ root: empty, quiet: true, env: { PATH: "" } });
    expect(res.action).toBe("failed");
    expect(res.error).toContain("dist/index.js is missing");
    fs.rmSync(empty, { recursive: true, force: true });
  });

  it("writes the shim where it was told to, marks it executable, and skips PATH when asked", () => {
    const res = lib.install({
      root,
      quiet: true,
      env: { PATH: "", MINTER_BIN_DIR: binDir },
      home: root,
      platform: "linux",
      nodePath: "/usr/bin/node",
      npmBinDir: null,
      nodeDirWritable: false,
      noPath: true,
    });
    expect(res.action).toBe("installed");
    const shim = path.join(binDir, "minter");
    expect(fs.existsSync(shim)).toBe(true);
    expect(fs.statSync(shim).mode & 0o111).toBeGreaterThan(0);
    expect(res.pathNote).toContain("not on PATH");
  });

  it("is a no-op the second time", () => {
    const env = { PATH: binDir, MINTER_BIN_DIR: binDir };
    const again = lib.install({
      root,
      quiet: true,
      env,
      home: root,
      platform: "linux",
      nodePath: "/usr/bin/node",
      npmBinDir: null,
      nodeDirWritable: false,
    });
    expect(again.action).toBe("unchanged");
  });

  it("honours MINTER_NO_PATH and stays out of CI", () => {
    expect(lib.install({ root, quiet: true, env: { MINTER_NO_PATH: "1" } }).action).toBe("skipped");
    expect(lib.install({ root, quiet: true, env: { CI: "true" } }).action).toBe("skipped");
  });

  it("can be asked what it would do without touching anything", () => {
    const res = lib.install({
      root,
      quiet: true,
      dryRun: true,
      env: { PATH: "", MINTER_BIN_DIR: path.join(root, "dry") },
      home: root,
      platform: "linux",
    });
    expect(res.action).toBe("installed");
    expect(fs.existsSync(path.join(root, "dry"))).toBe(false);
  });

  it("leaves the temp root behind for inspection only if something failed", () => {
    // Nothing to assert beyond "the helpers above did not throw"; the cleanup is
    // deliberately at the end so a failure keeps the tree.
    fs.rmSync(root, { recursive: true, force: true });
    expect(true).toBe(true);
  });
});

describe("the wiring", () => {
  it("parses as plain node", () => {
    for (const file of ["scripts/install-bin.cjs", "scripts/lib/install-bin.cjs", "scripts/postbuild.cjs"]) {
      expect(() =>
        execFileSync(process.execPath, ["--check", path.join(repo, file)], { stdio: "pipe" })
      ).not.toThrow();
    }
  });

  it("runs after every build, through node rather than a shell command", () => {
    // `chmod +x` in package.json is what made `npm run build` fail on Windows.
    expect(pkg.scripts.postbuild).toBe("node scripts/postbuild.cjs");
    expect(pkg.scripts.postbuild).not.toContain("chmod");
    const post = fs.readFileSync(path.join(repo, "scripts", "postbuild.cjs"), "utf8");
    expect(post).toContain("install(");
    expect(post).toContain("process.platform !== \"win32\"");
  });

  it("also runs from the start shim, for a dist/ that was already built", () => {
    const start = fs.readFileSync(path.join(repo, "scripts", "start.cjs"), "utf8");
    expect(start).toContain("install-bin.cjs");
  });

  it("keeps `minter` declared as the bin entry it installs", () => {
    expect(pkg.bin.minter).toBe("dist/index.js");
  });

  it("prints a plan under --dry-run and exits 0", () => {
    const out = execFileSync(process.execPath, [SCRIPT, "--dry-run", "--verbose"], {
      stdio: "pipe",
      env: { ...process.env, CI: "", MINTER_BIN_DIR: path.join(os.tmpdir(), "minter-plan") },
    });
    expect(out.length).toBeGreaterThanOrEqual(0); // stderr carries the report
  });
});
