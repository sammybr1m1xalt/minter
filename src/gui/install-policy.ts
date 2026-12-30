// ── The install-script policy ────────────────────────────────────────────────
//
// The window's engine arrives as a postinstall download, and from npm 11.16 a
// *dependency's* install script does not run unless the package is listed in
// `allowScripts` in the project's package.json. It is skipped silently: the package
// lands in node_modules, `path.txt` is never written, `dist/` never appears, and every
// later `npm install` truthfully reports the tree as complete. That is the state this
// whole file exists to name and to leave.
//
// Three mechanisms produce the identical symptom, so each is probed separately:
//
//   ignore-scripts=true     no dependency script ever runs
//   allowScripts (>=11.16)  the script is held until the package is approved
//   neither                 the script ran and failed — `npm rebuild --foreground-scripts`
//
// Approving writes into package.json, so nothing here approves on its own: it reports
// what is pending, and the caller decides. `--no-allow-scripts-pin` is deliberate — the
// default writes `electron@41.7.1`, which stops matching at the next version bump, so a
// pinned approval re-breaks the window on every Electron major.

export interface InstallPolicy {
  /** `npm --version`, or null when npm could not be run. */
  npmVersion: string | null;
  /** `ignore-scripts` — true means no dependency script ever runs. */
  ignoreScripts: boolean;
  /** Does this npm have `approve-scripts` at all? (11.16+) */
  supportsApprove: boolean;
  /** Packages whose install scripts are waiting for approval, lowercased. */
  pending: string[];
  /** Why the probe could not answer, when it could not. */
  unknown?: string;
}

export type PolicyRunner = (command: string[], cwd: string) => { status: number | null; stdout?: string; error?: Error };

/** `11.17.0` → [11, 17, 0]; anything unparseable → null. */
export function parseNpmVersion(out: string | null | undefined): number[] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(out ?? ""));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** `approve-scripts` shipped in npm 11.16.0. */
export function supportsApproveScripts(version: string | null): boolean {
  const v = parseNpmVersion(version);
  if (!v) return false;
  const [maj, min] = v;
  return maj > 11 || (maj === 11 && min >= 16);
}

/**
 * Read `npm install-scripts ls --json`.
 *
 * The listing has moved once already (the docs now point at `install-scripts ls`, with
 * `approve-scripts --allow-scripts-pending` as the older spelling), so this accepts
 * several shapes — an array of names, an object with a `pending`/`allowScriptsPending`
 * array, or objects carrying `name`/`pkg` — and refuses to guess when it recognises
 * none of them. An empty result and "cannot tell" are different answers.
 */
export function pendingFromListing(out: string | null | undefined): string[] | null {
  const text = String(out ?? "").trim();
  if (!text) return null;
  const names: string[] = [];
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    // Not JSON: one package per line, tolerating the `› pending install scripts:` header.
    for (const line of text.split("\n")) {
      const m = /^\s*[-•›*]?\s*([a-z0-9@][\w./@-]*)\s*$/i.exec(line);
      if (m && !/^(pending|install|scripts)$/i.test(m[1])) names.push(m[1]);
    }
    return names.length > 0 ? [...new Set(names.map((n) => n.toLowerCase()))] : null;
  }
  const take = (v: any) => {
    if (typeof v === "string") names.push(v);
    else if (Array.isArray(v)) for (const item of v) take(item);
    else if (v && typeof v === "object") {
      const name = v.name ?? v.pkg ?? v.package ?? v.id;
      if (typeof name === "string") names.push(name);
    }
  };
  if (Array.isArray(parsed)) take(parsed);
  else if (parsed && typeof parsed === "object") {
    const keys = ["pending", "allowScripts", "allowScriptsPending", "packages", "pendingScripts", "dependencies"];
    let found = false;
    for (const k of keys) {
      if (k in parsed) {
        take(parsed[k]);
        found = true;
      }
    }
    if (!found) return null;
  } else return null;
  return [...new Set(names.map((n) => n.toLowerCase()))];
}

/** The argv that approves these packages without pinning them to a version. */
export function approveArgs(packages: string[], npm = "npm"): string[] {
  return [npm, "approve-scripts", "--no-allow-scripts-pin", ...packages];
}

/**
 * Ask npm what it would hold. Cheap in the common case: one version check, and the
 * listing only when the version can hold scripts at all.
 */
export function probeInstallPolicy(run: PolicyRunner, cwd: string, npm = "npm"): InstallPolicy {
  const version = (() => {
    try {
      const r = run([npm, "--version"], cwd);
      return r.status === 0 ? String(r.stdout ?? "").trim() || null : null;
    } catch (e) {
      return null;
    }
  })();
  if (!version) {
    return { npmVersion: null, ignoreScripts: false, supportsApprove: false, pending: [], unknown: "npm could not be run" };
  }

  let ignoreScripts = false;
  try {
    const r = run([npm, "config", "get", "ignore-scripts"], cwd);
    ignoreScripts = String(r.stdout ?? "").trim() === "true";
  } catch (e) {
    /* unreadable config is not a policy we can claim to know */
  }

  const supportsApprove = supportsApproveScripts(version);
  let pending: string[] = [];
  let unknown: string | undefined;
  if (!supportsApprove) {
    return { npmVersion: version, ignoreScripts, supportsApprove, pending, unknown: "npm < 11.16 has no approve-scripts" };
  }
  // Both spellings: the newer namespace, then the original command.
  const listings = [
    [npm, "install-scripts", "ls", "--json"],
    [npm, "approve-scripts", "--allow-scripts-pending", "--json"],
  ];
  for (const argv of listings) {
    try {
      const r = run(argv, cwd);
      if (r.status !== 0) continue;
      const parsed = pendingFromListing(r.stdout);
      if (parsed) {
        pending = parsed;
        return { npmVersion: version, ignoreScripts, supportsApprove, pending };
      }
    } catch (e) {
      /* try the other spelling */
    }
  }
  return {
    npmVersion: version,
    ignoreScripts,
    supportsApprove,
    pending,
    unknown: "npm would not list pending install scripts",
  };
}

/** Is the window's engine waiting on an approval rather than on a download? */
export function electronHeldBy(policy: InstallPolicy | null | undefined): boolean {
  if (!policy || policy.ignoreScripts) return false;
  return policy.pending.some((p) => p === "electron" || p.startsWith("electron@"));
}
