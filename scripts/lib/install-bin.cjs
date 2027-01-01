// ── Putting `minter` on PATH, on whatever machine just built it ──────────────
//
// `npm link` and `npm install -g .` both exist, and both fail the case this repo
// keeps hitting: a checkout built by `npm start` on a machine whose global npm
// prefix needs sudo (Debian's nodejs package puts it in /usr), or where npm is
// itself a version-manager shim, or Windows, where there is no bin/ symlink and
// the POSIX `chmod +x` in `postbuild` never ran at all.
//
// So the shim is not installed *globally*. It is installed into a directory that
// is already on PATH, chosen at build time from what the machine actually offers:
//
//   1. the directory the running `node` binary sits in — on PATH by definition,
//      and user-owned under nvm/volta/asdf/homebrew;
//   2. npm's own global bin directory, which is where `npm link` would have put
//      it, if that directory is writable;
//   3. a per-user directory we create (~/.local/bin, or
//      %LOCALAPPDATA%\Programs\minter\bin), with a PATH entry added for it when
//      nothing better existed.
//
// Everything above is a decision, so it lives in pure functions here and is
// tested in test/install-bin.test.ts. The filesystem work is at the bottom.
//
// Two escape hatches, because a build must never fail over this:
//   MINTER_NO_PATH=1     do nothing
//   MINTER_BIN_DIR=/dir  install there instead
//
// Nothing here runs under CI: a pipeline has no PATH to persist and no shell to
// re-source, and writing rc files into a build container is a mess to debug.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

/** npm's executables are .cmd shims on Windows; spawnSync needs the extension. */
const tool = (name) => (process.platform === "win32" ? `${name}.cmd` : name);

// ── decisions ───────────────────────────────────────────────────────────────

/** Trim trailing separators so two spellings of one directory compare equal. */
function normalizeDir(dir) {
  if (!dir) return dir;
  const trimmed = dir.replace(/[\\/]+$/, "");
  // "/" and "C:\" are roots, not empty strings.
  return trimmed === "" ? dir : trimmed;
}

/**
 * Join with the target platform's separator, not the host's.
 *
 * `path.join` on a Linux build machine answers a Windows question with `/`, so a
 * decision made here would be right at runtime on Windows and untestable
 * anywhere else. Every path this file builds for another platform goes through
 * this.
 */
function joinFor(platform, ...parts) {
  const sep = platform === "win32" ? "\\" : "/";
  return parts
    .filter((p) => p !== undefined && p !== null && p !== "")
    .map((p, i) => (i === 1 ? String(p).replace(/^[\\/]+/, "") : String(p)))
    .join(sep);
}

/** The entries of a PATH string for a platform. */
function pathEntries(pathValue, platform) {
  if (!pathValue) return [];
  return pathValue
    .split(platform === "win32" ? ";" : ":")
    .map((p) => p.trim().replace(/^"(.*)"$/, "$1")) // Windows allows quoted entries
    .filter(Boolean);
}

/**
 * Is this directory already searched?
 *
 * Windows also carries per-user PATH in a different variable than the merged
 * PATH a process sees, so the caller passes whichever it has; the comparison is
 * the same. Case-insensitive on Windows because `C:\Tools` and `c:\tools` are one
 * directory there and two on Linux.
 */
function onPath(dir, pathValue, platform) {
  const want = normalizeDir(dir);
  if (!want) return false;
  const fold = (p) => (platform === "win32" ? normalizeDir(p).toLowerCase() : normalizeDir(p));
  return pathEntries(pathValue, platform).some((entry) => fold(entry) === fold(want));
}

/**
 * Where the shim should go.
 *
 * Deliberately ordered by "already on PATH and writable by this user", not by
 * tidiness: /usr/local/bin would be the conventional answer and is the one that
 * needs sudo, which is exactly the step this is meant to remove.
 *
 * @returns {{ dir: string, why: string, needsPathEntry: boolean }}
 */
function chooseBinDir(input) {
  const {
    platform,
    nodeDir,
    nodeDirWritable,
    npmBinDir,
    npmBinWritable,
    home,
    localAppData,
  } = input;

  if (nodeDir && nodeDirWritable) {
    return { dir: normalizeDir(nodeDir), why: "next to the node binary this build ran on", needsPathEntry: false };
  }
  if (npmBinDir && npmBinWritable) {
    return { dir: normalizeDir(npmBinDir), why: "npm's global bin directory", needsPathEntry: false };
  }
  if (platform === "win32") {
    // %LOCALAPPDATA%\Programs is where per-user installs are expected; no admin
    // and no npm prefix involved.
    const base = localAppData || joinFor(platform, home || os.homedir(), "AppData", "Local");
    const dir = joinFor(platform, base, "Programs", "minter", "bin");
    return { dir, why: "a per-user directory (created, needs a PATH entry)", needsPathEntry: true };
  }
  // ~/.local/bin is the XDG answer; ~/bin remains the older one. Preferring
  // .local/bin matters because it is what `pip install --user` and friends use,
  // so a PATH entry for it is more likely to already exist.
  const dir = joinFor(platform || "linux", home || os.homedir(), ".local", "bin");
  return { dir, why: "~/.local/bin (created, needs a PATH entry)", needsPathEntry: true };
}

/**
 * The shim files for a platform.
 *
 * A symlink would do on POSIX, but a shim file is what Windows needs, and having
 * both platforms produce the same *kind* of artifact means one set of tests and
 * one explanation. `node` is looked up on PATH first and the absolute path of the
 * node that installed the shim is the fallback: version managers move `node`
 * around, and the pinned path is only correct until they do.
 */
function shimFiles({ platform, nodePath, entryPath }) {
  // ASCII only: cmd.exe reads a .cmd in the OEM code page, and an em dash in a
  // `rem` line turns into four glyphs of noise on every run.
  const note =
    "generated by scripts/install-bin.cjs - re-run `npm run build` after moving this checkout";

  if (platform === "win32") {
    const name = "minter.cmd";
    const text = [
      "@echo off",
      `rem minter — ${note}`,
      "setlocal",
      `set "ENTRY=${entryPath}"`,
      "where node >nul 2>nul",
      "if errorlevel 1 goto pinned",
      'node "%ENTRY%" %*',
      "exit /b %ERRORLEVEL%",
      ":pinned",
      `"${nodePath}" "%ENTRY%" %*`,
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n");
    return [{ name, text }];
  }

  const text = [
    "#!/bin/sh",
    `# minter — ${note}`,
    `ENTRY="${entryPath}"`,
    "if command -v node >/dev/null 2>&1; then",
    '  exec node "$ENTRY" "$@"',
    "fi",
    `exec "${nodePath}" "$ENTRY" "$@"`,
    "",
  ].join("\n");
  return [{ name: "minter", text }];
}

/**
 * The line that makes a directory searchable, for the shell that is running.
 *
 * Guarded rather than appended blindly: `npm run build` is run repeatedly, and a
 * PATH that grows by one entry per build is a PATH that eventually breaks.
 * Returns null for shells we cannot write a correct line for — printing the
 * command to paste is better than pasting the wrong syntax into someone's rc.
 */
function rcBlock({ dir, shell }) {
  const q = `"${dir}"`;
  const sh = shell || "";
  if (/fish$/.test(sh)) {
    return [
      "# >>> minter (added by scripts/install-bin.cjs) >>>",
      `contains -- ${q} $PATH; or set -gx PATH ${q} $PATH`,
      "# <<< minter <<<",
    ].join("\n");
  }
  return [
    "# >>> minter (added by scripts/install-bin.cjs) >>>",
    `case ":$PATH:" in *:${dir}:*) ;; *) export PATH="${dir}:$PATH" ;; esac`,
    "# <<< minter <<<",
  ].join("\n");
}

/** Which rc file belongs to this shell, if it exists. */
function rcFileFor({ shell, home }) {
  const sh = shell || "";
  const candidates = [];
  if (/zsh$/.test(sh)) candidates.push(".zshrc", ".zshenv");
  else if (/fish$/.test(sh)) candidates.push(".config/fish/config.fish");
  else if (/bash$/.test(sh)) candidates.push(".bashrc", ".bash_profile", ".profile");
  candidates.push(".profile"); // the fallback every POSIX shell reads at login
  const full = candidates.map((rel) => path.join(home || os.homedir(), rel));
  // An existing file is used in preference; when none exists the most likely one
  // is created. Appending to a file that is not there yet is harmless — the shell
  // reads it once it exists — and refusing to write anything would leave the
  // shim on PATH only for the terminal that installed it.
  return full.find((f) => fs.existsSync(f)) ?? full[0] ?? null;
}

/** The stamp that makes a rebuild a no-op instead of a rewrite. */
function stampFor({ platform, nodePath, entryPath, binDir }) {
  return JSON.stringify({ platform, nodePath, entryPath, binDir, shim: "v1" }, null, 0);
}

// ── the machine ─────────────────────────────────────────────────────────────

function writableDir(dir) {
  if (!dir) return false;
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return fs.statSync(dir).isDirectory();
  } catch (e) {
    return false;
  }
}

/** npm's global bin directory, or null when npm cannot answer. */
function npmBinDir() {
  const r = spawnSync(tool("npm"), ["prefix", "-g"], { encoding: "utf8", timeout: 15000 });
  if (r.status !== 0 || !r.stdout) return null;
  const prefix = r.stdout.trim();
  if (!prefix) return null;
  return process.platform === "win32" ? prefix : path.join(prefix, "bin");
}

/** Add a directory to the current process's PATH, for the check at the end. */
function withPath(dir) {
  process.env.PATH = `${dir}${path.delimiter}${process.env.PATH ?? ""}`;
}

/**
 * Add the directory to the user's persistent PATH.
 *
 * Windows: the User scope, via PowerShell's .NET setter, which — unlike `setx` —
 * does not truncate at 1024 characters and does not corrupt entries with spaces.
 * POSIX: the rc file of the running shell, one guarded block, idempotent by the
 * marker comment.
 */
function addPersistentPath({ dir, platform, shell, home, dryRun }) {
  if (platform === "win32") {
    const ps = [
      "$d = '" + dir.replace(/'/g, "''") + "';",
      "$p = [Environment]::GetEnvironmentVariable('Path','User');",
      "if ($p -eq $null) { $p = '' }",
      "$parts = $p.Split(';') | Where-Object { $_ -ne '' };",
      "if ($parts -notcontains $d) {",
      "  $next = (($parts + $d) -join ';');",
      "  [Environment]::SetEnvironmentVariable('Path', $next, 'User')",
      "}",
    ].join(" ");
    if (dryRun) return { ok: true, where: "User PATH (PowerShell)", command: `powershell -NoProfile -Command "${ps}"` };
    const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf8",
      timeout: 20000,
    });
    return { ok: r.status === 0, where: "User PATH (PowerShell)", command: null, error: r.stderr?.trim() };
  }

  const rc = rcFileFor({ shell, home });
  const block = rcBlock({ dir, shell });
  if (!rc) return { ok: false, where: null, command: block };
  if (dryRun) return { ok: true, where: rc, command: null };
  let existing = "";
  try {
    existing = fs.readFileSync(rc, "utf8");
  } catch (e) {
    existing = "";
  }
  if (existing.includes("# >>> minter (added by scripts/install-bin.cjs) >>>")) {
    return { ok: true, where: rc, command: null, already: true };
  }
  const sep = existing.length && !existing.endsWith("\n") ? "\n" : "";
  try {
    fs.mkdirSync(path.dirname(rc), { recursive: true });
    fs.appendFileSync(rc, `${sep}\n${block}\n`);
  } catch (e) {
    return { ok: false, where: null, command: block, error: e?.message };
  }
  return { ok: true, where: rc, command: null };
}

// ── the work ────────────────────────────────────────────────────────────────

/**
 * Install (or refresh) the `minter` shim. Never throws: a build that fails
 * because a convenience could not be installed is worse than no convenience.
 *
 * @returns {{ action: "installed"|"unchanged"|"skipped"|"failed", dir?: string, why?: string, pathNote?: string, error?: string }}
 */
function install(opts = {}) {
  const quiet = !!opts.quiet;
  const dryRun = !!opts.dryRun;
  const noPath = !!opts.noPath;
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const say = (line) => {
    if (!quiet || dryRun) process.stderr.write(`  ${line}\n`);
  };

  if (env.MINTER_NO_PATH === "1") return { action: "skipped", why: "MINTER_NO_PATH=1" };
  if (env.CI && env.MINTER_PATH_IN_CI !== "1") {
    return { action: "skipped", why: "CI (set MINTER_PATH_IN_CI=1 to install anyway)" };
  }

  const root = opts.root || path.join(__dirname, "..", "..");
  const entryPath = path.join(root, "dist", "index.js");
  if (!fs.existsSync(entryPath)) {
    return { action: "failed", error: `dist/index.js is missing — run the build first (looked in ${entryPath})` };
  }

  const nodePath = opts.nodePath || process.execPath;
  const home = opts.home || os.homedir();
  const npmPrefixBin = opts.npmBinDir !== undefined ? opts.npmBinDir : npmBinDir();

  const choice = env.MINTER_BIN_DIR
    ? { dir: env.MINTER_BIN_DIR, why: "MINTER_BIN_DIR", needsPathEntry: !onPath(env.MINTER_BIN_DIR, env.PATH, platform) }
    : chooseBinDir({
        platform,
        nodeDir: path.dirname(nodePath),
        nodeDirWritable: opts.nodeDirWritable !== undefined ? opts.nodeDirWritable : writableDir(path.dirname(nodePath)),
        npmBinDir: npmPrefixBin,
        npmBinWritable: writableDir(npmPrefixBin),
        home,
        localAppData: env.LOCALAPPDATA,
      });

  const binDir = choice.dir;
  const stampPath = path.join(root, "node_modules", ".minter-bin.json");
  const stamp = stampFor({ platform, nodePath, entryPath, binDir });
  const files = shimFiles({ platform, nodePath, entryPath });
  const shimPath = path.join(binDir, files[0].name);

  const stamped = (() => {
    try {
      return fs.readFileSync(stampPath, "utf8") === stamp;
    } catch (e) {
      return false;
    }
  })();
  const shimMatches = (() => {
    try {
      return fs.readFileSync(shimPath, "utf8") === files[0].text;
    } catch (e) {
      return false;
    }
  })();

  if (stamped && shimMatches && onPath(binDir, env.PATH, platform)) {
    if (dryRun) say(`minter is already on PATH at ${shimPath}`);
    return { action: "unchanged", dir: binDir, why: choice.why };
  }

  if (dryRun) {
    say(`would install ${shimPath} (${choice.why})${onPath(binDir, env.PATH, platform) ? "" : " and add it to PATH"}`);
    return { action: "installed", dir: binDir, why: choice.why, dryRun: true };
  }

  try {
    fs.mkdirSync(binDir, { recursive: true });
    for (const file of files) {
      const full = path.join(binDir, file.name);
      fs.writeFileSync(full, file.text, { encoding: "utf8" });
      if (platform !== "win32") fs.chmodSync(full, 0o755);
    }
  } catch (e) {
    return { action: "failed", error: `cannot write to ${binDir}: ${e?.message ?? e}` };
  }

  let pathNote;
  const searched = onPath(binDir, env.PATH, platform);
  if (!searched && noPath) {
    pathNote = `${binDir} is not on PATH; add it yourself (--no-path was given)`;
  } else if (!searched) {
    const added = addPersistentPath({ dir: binDir, platform, shell: env.SHELL, home, dryRun });
    if (added.ok && added.where) {
      pathNote = `added ${binDir} to PATH in ${added.where} — open a new shell to use it`;
    } else if (added.command) {
      pathNote = `add ${binDir} to PATH yourself:\n      ${added.command}`;
    } else {
      pathNote = `could not add ${binDir} to PATH${added.error ? `: ${added.error}` : ""}`;
    }
    withPath(binDir);
  }

  try {
    fs.mkdirSync(path.dirname(stampPath), { recursive: true });
    fs.writeFileSync(stampPath, stamp, { encoding: "utf8" });
  } catch (e) {
    // The stamp is an optimisation; a read-only node_modules is not an error.
  }

  say(`minter → ${shimPath}  (${choice.why})`);
  if (pathNote) say(pathNote);
  return { action: "installed", dir: binDir, why: choice.why, pathNote, shimPath };
}

module.exports = {
  // decisions (pure, tested)
  normalizeDir,
  joinFor,
  pathEntries,
  onPath,
  chooseBinDir,
  shimFiles,
  rcBlock,
  rcFileFor,
  stampFor,
  // work
  install,
  writableDir,
  npmBinDir,
};
