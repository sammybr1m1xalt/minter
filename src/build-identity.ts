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

/** One line: `minter v1.7.7 · /path/to/dist/index.js`. */
export function buildLine(opts: { version?: string; cliPath?: string } = {}): string {
  const version = opts.version ?? buildVersion();
  const cliPath = opts.cliPath ?? buildPath();
  return `minter v${version} · ${cliPath}`;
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
