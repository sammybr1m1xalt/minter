// ── Where the run logs live, resolved once ──────────────────────────────────
//
// Four modules used to work this out for themselves — `logger.ts`,
// `invocation-log.ts`, `log-reader.ts`, `confirm-cli.ts` — each repeating the
// `__dirname.endsWith("dist") ? dirname : __dirname` trick. They agreed by luck:
// every one of them is compiled into the same `dist/`, so they resolve the same
// root. Change one of them, or load a module from somewhere else, and the writer
// and the reader stop looking at the same directory — the failure being a run log
// that exists but `--confirm --last` cannot find, which reads as "nothing was
// sent".
//
// So: one resolver. `MINTER_LOG_DIR` overrides it, because a test (and a
// container, and a sandboxed run) should be able to say where its own logs go
// without writing into a repository it does not own.

import * as path from "node:path";

/** The repository root this build lives in, or the module directory. */
export function installRoot(moduleDir = __dirname): string {
  return moduleDir.endsWith(`${path.sep}dist`) || moduleDir === "dist" ? path.dirname(moduleDir) : moduleDir;
}

/**
 * The directory run logs are written to and read from.
 *
 * `MINTER_LOG_DIR` wins when set to a non-empty value; it is resolved against the
 * process's cwd so a relative value means what the operator typed.
 */
export function runLogDir(env: NodeJS.ProcessEnv = process.env, moduleDir = __dirname): string {
  const override = (env.MINTER_LOG_DIR ?? "").trim();
  if (override) return path.resolve(process.cwd(), override);
  return path.resolve(installRoot(moduleDir), ".minter-logs");
}
