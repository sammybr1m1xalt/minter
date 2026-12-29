// Which build is speaking — and why "unknown option" was a dead end.
//
// A real report: `minter --update` answered
//
//   ❌ Unknown option "--update". Run with --help for the accepted flags.
//
// with nothing else. The checkout had the flag; a machine-wide install older than
// it was first on PATH. The refusal was correct and useless. Now every unknown
// option names the build it came from and, when the flag exists in a newer
// release, says which one — so the next step is visible instead of inferred.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ARRIVED_IN,
  buildLine,
  windowPage,
  buildPath,
  buildRoot,
  buildVersion,
  buildCommit,
  buildStamp,
  olderThan,
  unknownOptionMessage,
} from "../src/build-identity";

const ROOT = path.join(__dirname, "..");
const VERSION = JSON.parse(require("node:fs").readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

describe("build identity", () => {
  it("knows its own version, from the package.json beside it", () => {
    expect(buildVersion(ROOT)).toBe(VERSION);
  });

  it("says unknown rather than guessing when there is no package.json", () => {
    expect(buildVersion("/nowhere")).toBe("unknown");
  });

  it("reports the script it was actually started from — symlink and global install included", () => {
    expect(buildPath(["node", "/usr/local/bin/minter"])).toBe("/usr/local/bin/minter");
    expect(buildPath(["node", "/work/minter/dist/index.js"])).toBe("/work/minter/dist/index.js");
  });

  it("falls back to the build's own dist when argv carries no script", () => {
    expect(buildPath(["node"])).toBe(path.join(buildRoot(), "dist", "index.js"));
  });

  it("is one line: the stamp and the path", () => {
    // The version alone does not move when you pull, which is the whole reason this
    // line carries the commit: it is the only part of `--version` that answers "did my
    // update land?".
    expect(buildLine({ version: "1.7.8", commit: "abc1234", cliPath: "/x/dist/index.js", page: "" })).toBe(
      "minter v1.7.8+abc1234 · /x/dist/index.js"
    );
  });
});

describe("olderThan", () => {
  it("compares dotted versions numerically, not as strings", () => {
    expect(olderThan("1.7.4", "1.7.5")).toBe(true);
    expect(olderThan("1.7.10", "1.7.9")).toBe(false); // string compare would say true
    expect(olderThan("1.8.0", "1.7.9")).toBe(false);
    expect(olderThan("2.0.0", "1.99.99")).toBe(false);
    expect(olderThan("1.7.5", "1.7.5")).toBe(false);
  });
});

describe("unknownOptionMessage", () => {
  it("names the build, always — a refusal has to say who is refusing", () => {
    const msg = unknownOptionMessage("--typo", { version: "1.7.8", cliPath: "/work/minter/dist/index.js" });
    expect(msg).toContain('Unknown option "--typo"');
    expect(msg).toContain("minter v1.7.8 · /work/minter/dist/index.js");
    expect(msg).toContain("--help");
  });

  it("does not pretend a typo is a version problem", () => {
    const msg = unknownOptionMessage("--typo", { version: "1.7.4", cliPath: "/x" });
    expect(msg).not.toMatch(/arrived in/);
    expect(msg).not.toMatch(/npm start/);
  });

  it("says which release a flag arrived in when this build is older than it", () => {
    const msg = unknownOptionMessage("--update", { version: "1.7.4", cliPath: "/usr/local/lib/node_modules/minter/dist/index.js" });
    expect(msg).toContain("this build is v1.7.4");
    expect(msg).toContain("--update arrived in v1.7.5");
    expect(msg).toContain("npm start -- --update");
    // The point of the whole message: the PATH copy and the checkout are not
    // necessarily the same directory.
    expect(msg).toMatch(/not always the same copy/);
  });

  it("says nothing about updating when the flag is unknown to a current build", () => {
    const msg = unknownOptionMessage("--update", { version: "99.0.0", cliPath: "/x" });
    expect(msg).not.toMatch(/arrived in/);
    expect(msg).toContain("minter v99.0.0");
  });

  it("knows which flags are newest, and says so for --check too", () => {
    expect(ARRIVED_IN["--update"]).toBe("1.7.5");
    expect(unknownOptionMessage("--check", { version: "1.7.0" })).toMatch(/arrived in v1\.7\.5/);
  });
});

describe("the commit a build came from", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const mk = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minter-commit-"));
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
    return dir;
  };
  const SHA = "3bd415ae7b43b6fb7c83cec8742fd61a2c8f1ea3";

  it("reads a loose ref — the ordinary checkout", () => {
    const dir = mk({ ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/main": `${SHA}\n` });
    expect(buildCommit(dir)).toBe("3bd415a");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads a packed ref, and a detached HEAD", () => {
    const packed = mk({ ".git/HEAD": "ref: refs/heads/main\n", ".git/packed-refs": `# pack-refs\n${SHA} refs/heads/main\n` });
    expect(buildCommit(packed)).toBe("3bd415a");
    fs.rmSync(packed, { recursive: true, force: true });

    const detached = mk({ ".git/HEAD": `${SHA}\n` });
    expect(buildCommit(detached)).toBe("3bd415a");
    fs.rmSync(detached, { recursive: true, force: true });
  });

  it("says unknown rather than guessing — an installed copy has no .git", () => {
    const dir = mk({ "package.json": '{"version":"1.7.14"}' });
    expect(buildCommit(dir)).toBe("unknown");
    // Printed, not dropped. A bare `v1.7.14` is also what the page was shipped with, so
    // a copy that cannot read its commit was indistinguishable from a page built before
    // the commit was ever asked for — a distinction worth the two syllables.
    expect(buildStamp({ root: dir })).toBe("v1.7.14+no-commit");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("stamps version and commit together", () => {
    expect(buildStamp({ version: "1.7.14", commit: "3bd415a" })).toBe("v1.7.14+3bd415a");
    expect(buildStamp({ version: "1.7.14", commit: "unknown" })).toBe("v1.7.14+no-commit");
  });
});

// The page is the second half of "which build am I looking at": a checkout can be
// current while the copy of the page in dist/ is not, and that state has produced a
// window that looked unchanged after a rebuild more than once.
describe("the page line", () => {
  it("names the copy in dist/ and says nothing about staleness when it is current", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "minter-page-"));
    const put = (rel: string, secondsAgo: number) => {
      const f = path.join(root, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "x");
      const t = new Date(Date.now() - secondsAgo * 1000);
      fs.utimesSync(f, t, t);
    };
    put("src/gui/app/renderer/index.html", 10);
    put("src/gui/app/renderer/app.css", 10);
    put("dist/gui/app/renderer/index.html", 5);
    put("dist/gui/app/renderer/app.css", 5);
    expect(windowPage(root)).toMatch(/^dist\/gui\/app\/renderer\/index\.html · /);
    expect(windowPage(root)).not.toMatch(/stale/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("names the files in dist/ that are behind their sources", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "minter-page-"));
    const put = (rel: string, secondsAgo: number) => {
      const f = path.join(root, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "x");
      const t = new Date(Date.now() - secondsAgo * 1000);
      fs.utimesSync(f, t, t);
    };
    put("src/gui/app/renderer/index.html", 10);
    put("src/gui/app/renderer/app.css", 10);
    put("dist/gui/app/renderer/index.html", 5);
    put("dist/gui/app/renderer/app.css", 900);
    expect(windowPage(root)).toMatch(/stale: app\.css/);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
