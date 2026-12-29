// ── Which build is speaking? ─────────────────────────────────────────────────
//
// `minter --update` printed
//
//   ❌ Unknown option "--update". Run with --help for the accepted flags.
//
// and that was the whole story — no way to tell *which* minter said it. It was a
// machine-wide install older than the flag, not the checkout it was typed in. A
// tool that refuses a flag has to say what it is and where it lives, or the person
// reading it can only guess.
//
// So every "unknown option" now names the build, and every build can be asked
// directly with `--version`. Both are cheap: a version from the package.json next
// to dist/, and the path this process was actually started from.

import * as fs from "node:fs";
import * as path from "node:path";

/** Flags that a build older than this one will refuse — worth saying which. */
export const ARRIVED_IN: Record<string, string> = {
  "--update": "1.7.5",
  "--check": "1.7.5",
};

/** Root of the build: `dirname(__dirname)` — `<root>/dist` and `<root>/src` alike. */
export function buildRoot(): string {
  return path.dirname(__dirname);
}

/** The version of this build, read from the package.json beside it. */
export function buildVersion(root: string = buildRoot()): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : "unknown";
  } catch (e) {
    return "unknown";
  }
}

/**
 * The commit this build was made from, short form — or "unknown".
 *
 * Read out of `.git` rather than by running git: the window asks for this at boot,
 * and a UI that shells out to git to label itself is a UI that can hang. Both layouts
 * are handled — a loose ref (`refs/heads/main` as a file) and the packed form.
 */
export function buildCommit(root: string = buildRoot()): string {
  try {
    const gitDir = path.join(root, ".git");
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}$/i.test(head)) return head.slice(0, 7);
    const ref = /^ref:\s*(.+)$/.exec(head)?.[1];
    if (!ref) return "unknown";
    try {
      const sha = fs.readFileSync(path.join(gitDir, ref), "utf8").trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) return sha.slice(0, 7);
    } catch (e) {
      /* packed below */
    }
    // Packed refs: `packed-refs` holds `<sha> <ref>` lines; `^` lines are peel lines.
    const packed = fs.readFileSync(path.join(gitDir, "packed-refs"), "utf8");
    for (const line of packed.split("\n")) {
      if (line.startsWith("#") || line.startsWith("^")) continue;
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && /^[0-9a-f]{40}$/i.test(sha)) return sha.slice(0, 7);
    }
    return "unknown";
  } catch (e) {
    return "unknown";
  }
}

/**
 * The script this process is running.
 *
 * `process.argv[1]` is the real answer to "which minter am I executing" — it is a
 * symlink target, a global install path, or a checkout's dist/index.js, and the
 * difference is the entire point of the message below.
 */
export function buildPath(argv: string[] = process.argv): string {
  const script = argv[1];
  return script ? path.resolve(script) : path.join(buildRoot(), "dist", "index.js");
}

/** `v1.7.14+3bd415a` — the version, and the commit when there is one. */
export function buildStamp(opts: { version?: string; commit?: string; root?: string } = {}): string {
  const version = opts.version ?? buildVersion(opts.root);
  const commit = opts.commit ?? buildCommit(opts.root);
  // `unknown` is printed rather than dropped: a copy with no readable `.git` and a page
  // built before this code both showed a bare version, and a bare version is the one
  // thing that cannot tell them apart.
  return commit && commit !== "unknown" ? `v${version}+${commit}` : `v${version}+no-commit`;
}

/**
 * `minter --version`: which build this is, and which page its window will render.
 *
 * The version alone is the one number that does not move when you pull — it only
 * changes at a release — so "did the update land?" had no answer from the place a
 * person is most likely to ask it. The commit is the answer, and the page line is the
 * second half of it: a checkout can be current with a `dist/` page from last week, and
 * that is the state that produced a window looking unchanged after three rebuilds.
 */
export function buildLine(opts: { version?: string; commit?: string; root?: string; cliPath?: string; page?: string } = {}): string {
  const stamp = buildStamp(opts);
  const cliPath = opts.cliPath ?? buildPath();
  const page = opts.page ?? windowPage(opts.root);
  return `minter ${stamp} · ${cliPath}${page ? `\nwindow page ${page}` : ""}`;
}

/**
 * The page the window would load, and its age. `renderer` first, matching the order
 * `pickRenderer` uses: the copy in dist/ wins, the sources are the fallback.
 */
export function windowPage(root: string = buildRoot()): string {
  const dist = path.join(root, "dist", "gui", "app", "renderer", "index.html");
  const src = path.join(root, "src", "gui", "app", "renderer", "index.html");
  for (const [label, file] of [["dist", dist], ["src", src]] as const) {
    try {
      const st = fs.statSync(file);
      const when = new Date(st.mtimeMs).toISOString().replace("T", " ").slice(0, 16);
      const behind = label === "dist" ? pageBehind(root) : "";
      return `${path.relative(root, file)} · ${when}${behind}`;
    } catch (e) {
      /* try the next */
    }
  }
  return "";
}

/** How many renderer files in dist/ are older than their source, named. */
function pageBehind(root: string): string {
  const srcDir = path.join(root, "src", "gui", "app", "renderer");
  const distDir = path.join(root, "dist", "gui", "app", "renderer");
  const read = (dir: string) => {
    try {
      return fs.readdirSync(dir).filter((n) => !n.startsWith("."));
    } catch (e) {
      return [];
    }
  };
  const names = read(srcDir);
  if (names.length === 0) return "";
  const mtime = (p: string) => {
    try {
      return fs.statSync(p).mtimeMs;
    } catch (e) {
      return 0;
    }
  };
  const behind = names.filter((n) => mtime(path.join(distDir, n)) < mtime(path.join(srcDir, n)) - 1000 || !mtime(path.join(distDir, n)));
  return behind.length ? ` (stale: ${behind.slice(0, 3).join(", ")}${behind.length > 3 ? ` and ${behind.length - 3} more` : ""})` : "";
}

/** Compare dotted versions; true when `a` is older than `b`. */
export function olderThan(a: string, b: string): boolean {
  const parse = (v: string) => v.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [a1, a2, a3] = parse(a);
  const [b1, b2, b3] = parse(b);
  if (a1 !== b1) return a1 < b1;
  if (a2 !== b2) return a2 < b2;
  return a3 < b3;
}

/**
 * The refusal for a flag this build does not have.
 *
 * When the flag exists in a newer build, say so and name the version — "unknown
 * option" is a dead end, "this build is older than the flag" is a next step.
 */
export function unknownOptionMessage(
  flag: string,
  opts: { version?: string; cliPath?: string; root?: string } = {}
): string {
  const version = opts.version ?? buildVersion(opts.root);
  const cliPath = opts.cliPath ?? buildPath();
  const arrived = ARRIVED_IN[flag.toLowerCase()];
  const head =
    arrived && olderThan(version, arrived)
      ? `Unknown option "${flag}" — this build is v${version}, and ${flag} arrived in v${arrived}.`
      : `Unknown option "${flag}". Run with --help for the accepted flags.`;
  const lines = [head, `  this build: minter v${version} · ${cliPath}`];
  if (arrived && olderThan(version, arrived)) {
    // Two very different fixes, and the message must not pick one for the operator:
    // a stale install of a checkout they maintain, or a copy with no checkout at all.
    lines.push(`  if a newer checkout exists, update from it:  npm start -- --update   (in that checkout)`);
    lines.push(`  this process is not that checkout — the minter on PATH and the directory you pull into are not always the same copy.`);
  }
  return lines.join("\n");
}
