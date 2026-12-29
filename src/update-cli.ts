// ── `--update`: pull the newest code and rebuild what it touches ─────────────
//
// A checkout that is a week old is the normal way this tool goes wrong: the bug
// was fixed, the fix is on the branch, and the machine is still running last
// week's dist/. `npm start -- --update` closes that loop — fetch, fast-forward,
// rebuild, say what happened.
//
// What it will do by itself:
//   git fetch            ask the remote what the newest commit is
//   git pull --ff-only   move to it, and only if that is a fast-forward
//   npm install          when package.json / package-lock.json changed
//   npm run build        when the CLI's sources are newer than dist/
//   npm run build:app    when the window's sources are newer than dist/gui/app
//
// What it will not do:
//   - merge, rebase or stash. A pull that needs either is a decision, and the
//     operator makes it: the refusal names the files and the branch.
//   - touch a dirty tree. Tracked modifications are listed and the pull stops;
//     your work is not moved out from under you to make room for someone else's.
//   - pretend. "Already up to date" is said with the version and the commit it
//     means, because a silent no-op looks exactly like a broken updater.
//
// The git read/write layer is injected (`exec`) so the decision can be tested
// without a repository, a remote or a network — the same shape as
// `src/gui/ensure.ts`, which this reuses for the rebuild half: after the pull the
// sources are newer than dist/, which is exactly the staleness `planEnsure` exists
// to notice.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import chalk from "chalk";
import { HELD_SCRIPTS_HINT } from "./gui/launch";
import { probeInstallPolicy, type InstallPolicy } from "./gui/install-policy";
import { planEnsure, runEnsure, windowSnapshot, type EnsureStep } from "./gui/ensure";

export interface GitResult {
  status: number | null;
  stdout: string;
  error?: Error;
}

/** One git command. Injected so the whole flow is testable without a repo. */
export type Exec = (command: string[], cwd: string) => GitResult;

/** Runs one build step, with its output inherited. Same shape as ensure's Runner. */
export type RunStep = (command: string[], cwd: string) => { status: number | null; error?: Error };

export interface RepoSnapshot {
  /** Root of the checkout (the directory with package.json in it). */
  root: string;
  /** The git binary, or null when git is not on PATH. */
  git: string | null;
  /** Is `root` inside a git work tree? */
  isRepo: boolean;
  /** Current branch, or null on a detached HEAD. */
  branch: string | null;
  /** Short sha of HEAD. */
  head: string | null;
  /** `origin/main` and friends, or null when the branch tracks nothing. */
  upstream: string | null;
  /** Tracked files with modifications (untracked files are not listed). */
  dirty: string[];
  /** Local commits the upstream does not have. */
  ahead: number;
  /** Upstream commits this checkout does not have. */
  behind: number;
  /** Can this process write inside `root`? A rebuild needs to. */
  writable: boolean;
  /** npm on PATH, or null. */
  npm: string | null;
  /** The version in package.json right now. */
  version: string;
}

/**
 * Why an update cannot go ahead, in the operator's terms.
 *
 * `code` is the shell exit for the refusal: 2 means "refused, nothing changed",
 * which is what a caller wants to distinguish from a failed pull (1).
 */
export interface Refusal {
  code: 1 | 2;
  why: string;
  hint?: string;
}

export type Verdict =
  /** The remote has nothing new for us. */
  | { kind: "current" }
  /** N commits to fast-forward. */
  | { kind: "behind"; commits: number }
  /** Local work exists and the remote moved too: not a fast-forward. */
  | { kind: "diverged"; ahead: number; behind: number };

/** Is there a git binary at all? Same PATH walk as whichNpm, one command over. */
export function whichGit(): string | null {
  const names = process.platform === "win32" ? ["git.exe", "git.cmd"] : ["git"];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      try {
        fs.accessSync(path.join(dir, name), fs.constants.X_OK);
        return path.join(dir, name);
      } catch (e) {
        /* keep looking */
      }
    }
  }
  return null;
}

function canWrite(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch (e) {
    return false;
  }
}

function whichNpm(): string | null {
  const names = process.platform === "win32" ? ["npm.cmd", "npm.exe"] : ["npm"];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      try {
        fs.accessSync(path.join(dir, name), fs.constants.X_OK);
        return path.join(dir, name);
      } catch (e) {
        /* keep looking */
      }
    }
  }
  return null;
}

function readVersion(root: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : "unknown";
  } catch (e) {
    return "unknown";
  }
}

/** Default root: `dirname(__dirname)` — `<root>/dist` and `<root>/src` alike. */
export function defaultRoot(): string {
  return path.dirname(__dirname);
}

/**
 * Which checkout to update.
 *
 * Normally the one this build belongs to. But `minter` is often installed
 * elsewhere (a machine-wide `npm i -g`, `npm link`, a second checkout) while the
 * operator stands in the checkout they mean — so if the build's own directory is
 * not a git work tree and the working directory is, the working directory wins.
 * The report prints the root it acted on, so there is no doubt about which copy
 * moved.
 */
export function resolveRoot(opts: { root?: string; cwd?: string; exec?: Exec } = {}): string {
  if (opts.root) return opts.root;
  const exec = opts.exec ?? defaultExec;
  const buildRoot = defaultRoot();
  const isRepo = (dir: string) =>
    exec(["git", "-C", dir, "rev-parse", "--is-inside-work-tree"], dir).stdout.trim() === "true";
  if (isRepo(buildRoot)) return buildRoot;
  const cwd = opts.cwd ?? process.cwd();
  if (cwd !== buildRoot) {
    // --show-toplevel is the checkout root, whatever subdirectory you are in.
    const top = exec(["git", "-C", cwd, "rev-parse", "--show-toplevel"], cwd);
    if (top.status === 0 && top.stdout.trim()) return top.stdout.trim();
  }
  return buildRoot;
}

/** Read everything the decision needs, in one pass. */
export function readRepoSnapshot(opts: {
  root?: string;
  git?: string | null;
  exec?: Exec;
  writable?: (dir: string) => boolean;
  npm?: string | null;
} = {}): RepoSnapshot {
  const root = opts.root ?? defaultRoot();
  const exec = opts.exec ?? defaultExec;
  const git = opts.git === undefined ? whichGit() : opts.git;
  const blank: RepoSnapshot = {
    root,
    git,
    isRepo: false,
    branch: null,
    head: null,
    upstream: null,
    dirty: [],
    ahead: 0,
    behind: 0,
    writable: opts.writable ? opts.writable(root) : canWrite(root),
    npm: opts.npm === undefined ? whichNpm() : opts.npm,
    version: readVersion(root),
  };
  if (!git) return blank;

  const run = (args: string[]) => exec([git, ...args], root);
  const inside = run(["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") return blank;

  const branchRaw = run(["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
  // `abbrev-ref HEAD` answers "HEAD" for a detached checkout — not a branch name.
  const branch = branchRaw && branchRaw !== "HEAD" ? branchRaw : null;
  const head = run(["rev-parse", "--short", "HEAD"]).stdout.trim() || null;
  // @{u} is the tracked upstream. Asking for it by name (rather than assuming
  // origin/main) keeps this correct on a fork, a renamed branch, or a checkout
  // that tracks a different remote.
  const upstreamRaw = run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  const upstream = upstreamRaw.status === 0 ? upstreamRaw.stdout.trim() || null : null;

  // Tracked modifications only. Untracked files — a wallets.json, a log — do not
  // conflict with a fast-forward, and refusing on them would block the update
  // over the operator's own secrets file.
  const dirtyRaw = run(["status", "--porcelain", "--untracked-files=no"]).stdout;
  const dirty = dirtyRaw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.replace(/^[A-Z?!]{1,2}\s+/, ""));

  let ahead = 0;
  let behind = 0;
  if (upstream) {
    const counts = run(["rev-list", "--left-right", "--count", `HEAD...@{u}`]).stdout.trim();
    const [a, b] = counts.split(/\s+/).map((n) => Number(n));
    ahead = Number.isFinite(a) ? a : 0;
    behind = Number.isFinite(b) ? b : 0;
  }

  return { ...blank, isRepo: true, branch, head, upstream, dirty, ahead, behind, version: readVersion(root) };
}

/** Ask the remote for its newest commit. Call before reading ahead/behind. */
export function fetchUpstream(snap: RepoSnapshot, exec: Exec = defaultExec): Refusal | null {
  if (!snap.git) return { code: 2, why: "git is not on PATH, so there is nothing to pull.", hint: "install git, then run: npm start -- --update" };
  if (!snap.isRepo) return { code: 2, why: `${snap.root} is not a git checkout.`, hint: "npm start -- --update works in a checkout; a packaged copy updates by reinstalling it." };
  if (!snap.branch) return { code: 2, why: "This checkout is on a detached HEAD — there is no branch to fast-forward.", hint: `git checkout main   (or whichever branch you want to track), then: npm start -- --update` };
  if (!snap.upstream) return { code: 2, why: `Branch "${snap.branch}" does not track an upstream branch, so there is nothing to pull from.`, hint: `git branch --set-upstream-to=origin/${snap.branch} ${snap.branch}` };
  // `--quiet` keeps the "From github.com:…" noise out of a one-line report; the
  // result we act on is the ahead/behind count, not the fetch's own chatter.
  const res = exec(["git", "fetch", "--quiet", snap.upstream.split("/")[0]], snap.root);
  if (res.status !== 0) {
    const detail = firstLine(res.stdout) || res.error?.message || `git fetch exited ${res.status ?? "unknown"}`;
    return {
      code: 1,
      why: `Could not reach the remote, so nothing was changed: ${detail}`,
      hint: "check the network or your git credentials, then run it again",
    };
  }
  return null;
}

function firstLine(text: string): string {
  return text.split("\n").map((l) => l.trim()).filter(Boolean)[0] ?? "";
}

/** The decision, from a snapshot taken *after* the fetch. */
export function updateVerdict(snap: RepoSnapshot): Verdict {
  if (snap.ahead > 0 && snap.behind > 0) return { kind: "diverged", ahead: snap.ahead, behind: snap.behind };
  if (snap.behind > 0) return { kind: "behind", commits: snap.behind };
  return { kind: "current" };
}

/**
 * May this checkout be moved at all? Checked before anything is written.
 *
 * `incoming` is the list of files the pull would change. It matters because
 * "uncommitted changes" and "the pull would overwrite them" are different questions,
 * and only the second one is a reason to stop: git itself refuses a fast-forward per
 * file, not per tree. Without this, a modified `package.json` blocked an update whose
 * commits touched `src/` only — the checkout stayed old, and the fix a pull would
 * have delivered stayed unbuilt. Pass `undefined` when the incoming list is unknown;
 * then the whole tree is treated as at risk, which is the safe direction.
 */
export function canPull(snap: RepoSnapshot, incoming?: string[]): Refusal | null {
  if (!snap.writable) {
    return {
      code: 2,
      why: `${snap.root} is not writable by this user, so it cannot be pulled into or rebuilt there.`,
      hint: `run it as a user who can write to ${snap.root}, or update the copy you can write to`,
    };
  }
  const inTheWay =
    incoming === undefined
      ? snap.dirty
      : snap.dirty.filter((f) => incoming.some((i) => i === f || i.startsWith(`${f.replace(/\/$/, "")}/`) || f.startsWith(`${i.replace(/\/$/, "")}/`)));
  if (inTheWay.length > 0) {
    const listed = inTheWay.slice(0, 5).join(", ");
    const more = inTheWay.length > 5 ? `, +${inTheWay.length - 5} more` : "";
    return {
      code: 2,
      why: `Uncommitted changes to files this update would overwrite: ${listed}${more}.`,
      hint: "commit or stash them first — an update does not move your work out of the way",
    };
  }
  return null;
}

/** Dirty files the pull leaves alone — the honest note to print before pulling. */
export function carriedChanges(snap: RepoSnapshot, incoming: string[]): string[] {
  return snap.dirty.filter(
    (f) => !incoming.some((i) => i === f || i.startsWith(`${f.replace(/\/$/, "")}/`) || f.startsWith(`${i.replace(/\/$/, "")}/`))
  );
}

/** Which parts of the build a file list touches, for the report and the steps. */
export function changedAreas(paths: string[]): { cli: boolean; app: boolean; deps: boolean; docs: boolean } {
  let cli = false;
  let app = false;
  let deps = false;
  let docs = false;
  for (const p of paths) {
    const f = p.trim();
    if (!f) continue;
    if (f === "package.json" || f === "package-lock.json") deps = true;
    if (f.startsWith("src/gui/")) app = true;
    if (f === "tsconfig.gui.json" || f.startsWith("scripts/")) app = true;
    if (f.endsWith(".ts") || f === "tsconfig.json") cli = true;
    if (f.endsWith(".md") || f.startsWith("docs/")) docs = true;
  }
  return { cli, app, deps, docs };
}

/**
 * What to run after a pull, in order.
 *
 * Two sources, merged: what the diff says changed (a new dependency must be
 * installed even though node_modules already exists), and what `planEnsure` sees on
 * disk afterwards (a stale or missing dist/, which is the common case — dist/ is
 * gitignored, so a fresh clone has none at all). Deduplicated by id, install first.
 */
export function planUpdateSteps(opts: {
  root: string;
  changed: string[];
  npm: string | null;
  /** Read the disk for the staleness half; injectable for tests. */
  ensure?: () => EnsureStep[];
  /** Does this file exist? Injectable for tests. */
  exists?: (p: string) => boolean;
  /**
   * The window's engine, as `windowSnapshot` just saw it.
   *
   * Passed in rather than probed here so the diff-driven path can plan the same
   * repair the staleness-driven one does — an npm that holds install scripts leaves
   * the electron package installed and its program absent, and a pull is exactly
   * when someone wants that fixed rather than reported.
   */
  electron?: { packagePresent: boolean; programPresent: boolean };
  /** What this npm holds back, asked only when the engine is present-but-empty. */
  installPolicy?: () => InstallPolicy;
}): { steps: EnsureStep[]; skipped: string | null } {
  const areas = changedAreas(opts.changed);
  const exists = opts.exists ?? fs.existsSync;
  const cliPath = path.join(opts.root, "dist", "index.js");
  const appPath = path.join(opts.root, "dist", "gui", "app", "main.js");
  const steps: EnsureStep[] = [];
  if (areas.deps && opts.npm) {
    steps.push({
      id: "install",
      why: "package.json or the lockfile changed",
      command: [opts.npm, "install", "--include=dev", "--no-audit", "--no-fund"],
      label: "installing dependencies",
    });
  }
  // A pull tells us exactly what changed, so only the half that changed is
  // rebuilt — a one-line CLI fix should not recompile the window. A half that was
  // never built (dist/ is gitignored, so a fresh clone has neither) is still
  // built, because "not stale" is not the same as "there".
  if (opts.changed.length > 0 && !opts.ensure) {
    if (!opts.electron?.programPresent && opts.electron?.packagePresent && opts.npm) {
      steps.push({
        id: "electron-rebuild",
        why: "Electron's program is missing — the package is installed but the download its installer does never ran",
        command: [opts.npm, "rebuild", "electron"],
        label: "downloading Electron's program (npm rebuild electron)",
        hint: HELD_SCRIPTS_HINT,
      });
    }
    const compileCli = areas.cli || !exists(cliPath);
    const compileApp = areas.app || !exists(appPath);
    if (compileCli && opts.npm) {
      steps.push({
        id: "build",
        why: areas.cli ? "the pull changed CLI sources" : "the CLI has not been compiled",
        command: [opts.npm, "run", "build"],
        label: "compiling the CLI",
      });
    }
    if (compileApp && opts.npm) {
      steps.push({
        id: "build:app",
        why: areas.app ? "the pull changed window sources" : "the window has not been compiled",
        command: [opts.npm, "run", "build:app"],
        label: "compiling the window",
      });
    }
    return { steps, skipped: null };
  }
  if (opts.ensure) {
    for (const step of opts.ensure()) {
      if (!steps.some((s) => s.id === step.id)) steps.push(step);
    }
    return { steps, skipped: null };
  }
  // Same planner as `--gui`, so the two cannot disagree about what is stale — and
  // the same opt-out: MINTER_GUI_NO_PROVISION=1 means "leave the build to me", and
  // it says so instead of claiming there was nothing to do.
  const plan = planEnsure(
    windowSnapshot({
      root: opts.root,
      npm: opts.npm,
      // Lazy: the probe runs three npm commands, and only when the snapshot asks.
      installPolicy: opts.installPolicy,
    })
  );
  for (const step of plan.steps) {
    if (!steps.some((s) => s.id === step.id)) steps.push(step);
  }
  return { steps, skipped: plan.skipped ?? plan.blocked?.why ?? null };
}

/** One git invocation with the output captured, for the read-only queries. */
function defaultExec(command: string[], cwd: string): GitResult {
  const [file, ...args] = command;
  const res = spawnSync(file, args, { cwd, encoding: "utf8", timeout: 120_000 });
  return { status: res.status, stdout: `${res.stdout ?? ""}${res.stderr ?? ""}`, error: res.error };
}

/**
 * A pull is not allowed to sit there for ever. A dead SSH session or a proxy that
 * stopped forwarding leaves `git pull` blocked on a socket, and with stdio inherited
 * there is not even a line to say so: the terminal simply never comes back. Ten
 * minutes is far past a slow pull of this repository and well short of "the operator
 * has walked away".
 */
export const PULL_TIMEOUT_MS = 10 * 60_000;

/** For the pull itself: show git's own output rather than summarising it. */
function inheritExec(command: string[], cwd: string): GitResult {
  const [file, ...args] = command;
  const res = spawnSync(file, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
    timeout: PULL_TIMEOUT_MS,
    killSignal: "SIGTERM",
  });
  const err = res.error as NodeJS.ErrnoException | undefined;
  if (err?.code === "ETIMEDOUT") {
    return {
      status: null,
      stdout: "",
      error: new Error(`git did not finish within ${Math.round(PULL_TIMEOUT_MS / 60_000)} minutes (a stalled network, or a proxy that stopped answering)`),
    };
  }
  return { status: res.status, stdout: "", error: res.error };
}

/** The pull runner, exposed so its deadline and its wording can be tested. */
export const inheritExecForTest = inheritExec;

const HELP = `Usage: minter --update [--check]

  Fetch the branch this checkout tracks, fast-forward to it, and rebuild whatever
  the new code changed (CLI, window, dependencies).

  --check   report only: say whether the checkout is behind, and change nothing

What it will not do: merge, rebase, stash, or pull over a file you have modified.
It refuses per file — the same rule git applies — and names the files it would have
overwritten. Changes to files the update does not touch are kept, and it says so.

Exit codes: 0 already current or updated · 1 the pull or the build failed
            2 refused — nothing was changed
`;

/**
 * The `--update` entry point.
 *
 * Returns the process exit code and does its own talking: this runs alone, before
 * the mint path, so nothing here can start a run.
 */
export async function runUpdateCli(
  args: string[],
  deps: {
    root?: string;
    cwd?: string;
    exec?: Exec;
    /** Overrides for tests: which git and npm to use, and whether the root writes. */
    git?: string | null;
    npm?: string | null;
    writable?: (dir: string) => boolean;
    run?: RunStep;
    /** The pull itself. Injected in tests: a unit test must not move a checkout. */
    pull?: RunStep;
    /** The staleness half of the rebuild plan, injectable so no build runs in a test. */
    ensure?: () => EnsureStep[];
  } = {}
): Promise<number> {
  const check = args.includes("--check");
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  const unknown = args.filter((a) => a.startsWith("-") && a !== "--check" && a !== "--update" && a !== "--help" && a !== "-h");
  if (unknown.length > 0) {
    console.error(chalk.red(`\n❌ --update takes no ${unknown.join(" ")} — it uses the checkout it is run from.\n`));
    return 2;
  }

  const root = deps.root ?? resolveRoot({ exec: deps.exec, cwd: deps.cwd });
  const exec = deps.exec ?? defaultExec;
  const read = () =>
    readRepoSnapshot({ root, exec, git: deps.git, npm: deps.npm, writable: deps.writable });
  let snap = read();

  // Say what the machine has before touching it: a version and a commit are the two
  // facts that make "already up to date" a statement rather than a shrug.
  const where = snap.isRepo && snap.branch ? `${snap.branch}@${snap.head}` : root;
  console.log(chalk.gray(`\n  ${root}`));
  console.log(chalk.gray(`  ${where}${snap.isRepo ? `  ·  v${snap.version}` : ""}`));

  const fetchRefusal = fetchUpstream(snap, exec);
  if (fetchRefusal) {
    console.error(chalk.red(`\n❌ ${fetchRefusal.why}\n`));
    if (fetchRefusal.hint) console.error(chalk.gray(`   → ${fetchRefusal.hint}\n`));
    return fetchRefusal.code;
  }
  // Re-read after the fetch: ahead/behind only mean anything once the remote has
  // been asked. The upstream may also have appeared (a branch gaining tracking).
  snap = read();
  const verdict = updateVerdict(snap);

  if (verdict.kind === "current") {
    // Name the upstream. "Already up to date" on its own reads as "this matches
    // GitHub", and a checkout can be level with its upstream while being well ahead
    // of the branch everyone else pulls from — which is a different situation, and
    // the one that bites on the next push from anywhere else.
    console.log(chalk.green(`\n  already up to date with ${snap.upstream} — v${snap.version} · ${snap.branch}@${snap.head}`));
    if (snap.ahead > 0) {
      console.log(
        chalk.gray(
          `  ${snap.ahead} local commit${snap.ahead === 1 ? "" : "s"} not on ${snap.upstream} — ` +
            `--update only ever moves forward: it never pushes and never discards.`
        )
      );
    }
    // Nothing to pull, but this is also the verb someone reaches for when a build
    // is stale: "the code is current, my dist/ is not". So the rebuild check runs
    // either way, and says nothing when there is nothing to say.
    return finishUpdate({ root, snap, changed: [], check, deps });
  }

  if (verdict.kind === "diverged") {
    console.error(
      chalk.red(
        `\n❌ ${snap.branch} has moved both ways: ${verdict.ahead} local commit${verdict.ahead === 1 ? "" : "s"} and ${verdict.behind} on ${snap.upstream}.`
      )
    );
    console.error(chalk.gray(`   A merge or a rebase is a decision, so it is yours: look with \`git log --oneline --graph HEAD...@{u}\`.`));
    console.error(chalk.gray(`   Nothing was pulled and nothing was rebuilt.\n`));
    return 2;
  }

  // What the pull is about to change, read before it happens — afterwards the diff
  // against HEAD is empty by definition. Needed *here* so the refusal can be about
  // the files that are actually at risk.
  const incoming = exec([snap.git!, "diff", "--name-only", "HEAD", "@{u}"], root)
    .stdout.split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const pullBlocker = canPull(snap, incoming);
  if (pullBlocker) {
    console.error(chalk.red(`\n❌ ${pullBlocker.why}`));
    if (pullBlocker.hint) console.error(chalk.gray(`   → ${pullBlocker.hint}`));
    // The same closing line every refusal in this tool ends with: what did not happen.
    console.error(chalk.gray("   Nothing was pulled and nothing was rebuilt.\n"));
    return pullBlocker.code;
  }

  const carried = carriedChanges(snap, incoming);
  if (carried.length > 0) {
    // Say it, so nobody wonders why those edits are still there afterwards.
    console.log(
      chalk.gray(
        `\n  keeping your changes to ${carried.slice(0, 5).join(", ")}${carried.length > 5 ? `, +${carried.length - 5} more` : ""} — this update does not touch them`
      )
    );
  }

  const commits = verdict.commits;
  console.log(
    chalk.gray(`\n  ${commits} commit${commits === 1 ? "" : "s"} behind ${snap.upstream} — `) +
      (check ? chalk.gray("report only (--check): nothing was changed\n") : chalk.gray("pulling"))
  );
  if (check) {
    const files = exec([snap.git!, "diff", "--name-only", "HEAD", "@{u}"], root).stdout.split("\n").filter(Boolean);
    const areas = changedAreas(files);
    const which = [areas.deps ? "dependencies" : "", areas.cli ? "the CLI" : "", areas.app ? "the window" : ""].filter(Boolean);
    console.log(chalk.gray(`  ${files.length} file${files.length === 1 ? "" : "s"} would change${which.length ? `; a rebuild would recompile ${which.join(" and ")}` : "; no sources, so no rebuild"}`));
    console.log(chalk.gray(`  run: npm start -- --update\n`));
    return 0;
  }

  const changed = incoming;

  // `--ff-only`, always: a pull that would need a merge is refused, not merged.
  const pullWith = deps.pull ?? inheritExec;
  const pull = pullWith([snap.git!, "pull", "--ff-only"], root);
  if (pull.status !== 0) {
    const why = pull.error?.message ?? `git pull exited ${pull.status ?? "unknown"}`;
    console.error(chalk.red(`\n❌ the pull did not complete: ${why}`));
    console.error(chalk.gray(`   The checkout is as it was unless git says otherwise above. Nothing was rebuilt.\n`));
    return 1;
  }

  const after = read();
  const bumped = after.version !== snap.version ? ` (v${snap.version} → v${after.version})` : "";
  const areas = changedAreas(changed);
  console.log(chalk.green(`\n  ✓ pulled ${snap.head} → ${after.head ?? "?"}${bumped}`));
  if (changed.length > 0) {
    const parts = [
      areas.deps ? "dependencies" : "",
      areas.cli ? "CLI" : "",
      areas.app ? "window" : "",
      areas.docs ? "docs" : "",
    ].filter(Boolean);
    console.log(chalk.gray(`  ${changed.length} file${changed.length === 1 ? "" : "s"} changed${parts.length ? `: ${parts.join(", ")}` : ""}`));
  }

  // The report is written; the rebuild decision is the same one the up-to-date
  // path makes, so both go through it.
  // The engine probe belongs here rather than inside finishUpdate: this is the real
  // run, on a real checkout, where `npm rebuild electron` can actually help.
  const electron = () => {
    const win = windowSnapshot({ root, npm: after.npm });
    return { packagePresent: win.electronPackage, programPresent: win.electronInstalled };
  };
  // The probe the policy check needs: `exec` is the injected command runner, which in
  // production is the real one and in tests is the fake git — so a test that never sets
  // up npm simply gets "cannot tell" and no approval step.
  const probe = (command: string[], cwd: string) => {
    const r = exec(command, cwd);
    return { status: r.status ?? null, stdout: (r as { stdout?: string }).stdout, error: (r as { error?: Error }).error };
  };
  return finishUpdate({ root, snap: after, changed, check: false, deps: { ...deps, electron, probe } });
}

/**
 * The second half: rebuild whatever the new code needs, or say that nothing does.
 *
 * Shared by both paths — a pull that changed sources, and a checkout that was
 * already current but whose `dist/` is older than the files it is built from.
 */
function finishUpdate(o: {
  root: string;
  snap: RepoSnapshot;
  changed: string[];
  check: boolean;
  deps: {
    run?: RunStep;
    ensure?: () => EnsureStep[];
    /**
     * The window's engine, probed from disk. Left out by the tests (a suite must not
     * depend on whether Electron happens to be installed on the machine); passed by
     * the real entry point, which is where the repair has to happen.
     */
    electron?: () => { packagePresent: boolean; programPresent: boolean };
    /** What this npm holds back. Left out by tests for the same reason as `electron`. */
    installPolicy?: () => InstallPolicy;
    /** Runs one command; the policy probe needs npm, not git. */
    probe?: (command: string[], cwd: string) => { status: number | null; stdout?: string; error?: Error };
  };
}): number {
  if (o.check) return 0;
  const plan = planUpdateSteps({
    root: o.root,
    changed: o.changed,
    npm: o.snap.npm,
    ensure: o.deps.ensure,
    electron: o.deps.electron?.(),
    // Same lazy probe as `--gui`: three npm commands, only in the held-script state.
    installPolicy:
      o.deps.installPolicy ??
      (o.deps.probe ? () => probeInstallPolicy(o.deps.probe!, o.root, o.snap.npm ?? "npm") : undefined),
  });
  if (plan.skipped) {
    console.log(chalk.gray(`  ${o.changed.length > 0 ? "the update is done" : "nothing was rebuilt"}; the build is yours: ${plan.skipped}\n`));
    return 0;
  }
  if (plan.steps.length === 0) {
    // Nothing behind and nothing stale. One line, because a silent no-op and a
    // broken updater look identical from the outside.
    console.log(
      chalk.gray(o.changed.length === 0 ? "  nothing to rebuild — the build is current\n" : "  nothing to rebuild — the code did not change\n")
    );
    return 0;
  }
  // A step whose binary is not there cannot run, and "exited null" is not an
  // answer: name the program and where it was looked for.
  for (const step of plan.steps) {
    const bin = step.command[0];
    if (path.isAbsolute(bin) && !fs.existsSync(bin)) {
      console.error(chalk.red(`\n❌ cannot rebuild: ${bin} is not there (needed for: ${step.label}).`));
      console.error(chalk.gray(`   → ${step.command.join(" ")}`));
      console.error(chalk.gray(`   the pull is done and the code is current; the build is not.\n`));
      return 1;
    }
  }
  console.log(chalk.gray(`  rebuilding: ${plan.steps.map((s) => s.why).join("; ")}`));
  const result = runEnsure({ steps: plan.steps, blocked: null, skipped: null }, {
    cwd: o.root,
    run: o.deps.run,
    log: (label) => console.log(chalk.gray(`  ${label}…`)),
  });
  if (!result.ok) {
    console.error(chalk.red(`\n❌ the code is current but the rebuild failed: ${result.error}`));
    if (result.failed?.hint) console.error(chalk.gray(`   → ${result.failed.hint}`));
    console.error(chalk.gray(`   → ${result.failed?.command.join(" ")}`));
    console.error(chalk.gray(`   dist/ is older than the sources now — run that command, then: npm start\n`));
    return 1;
  }
  // Same rule as `--gui`: an exit code is not an outcome. `npm rebuild electron`
  // exits 0 when the npm holds install scripts, so a "rebuilt" line here would be
  // the same lie in the same place.
  if (plan.steps.some((s) => s.id === "electron-rebuild") && o.deps.electron) {
    const after = o.deps.electron();
    if (!after.programPresent) {
      console.error(chalk.red(`\n❌ the code is current but Electron's program is still missing.`));
      console.error(chalk.gray(`   → ${HELD_SCRIPTS_HINT}`));
      console.error(chalk.gray(`   → npm rebuild electron\n`));
      return 1;
    }
  }
  console.log(chalk.green(`  ✓ rebuilt — v${o.snap.version} ready`));
  if (changedAreas(o.changed).app) {
    // The window is a separate process running the code it started with; a fresh
    // dist/ is not a fresh window.
    console.log(chalk.gray(`  if the window is open, close and reopen it to run the new build\n`));
  } else {
    console.log("");
  }
  return 0;
}
