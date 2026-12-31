// ── What the shell gave us, before any .env was read ────────────────────────
//
// `dotenv.config()` copies the project .env INTO process.env, so from that moment
// on there is no way to tell an exported key from one read out of the file. That
// distinction is the whole diagnosis when a window and a terminal disagree:
// an export reaches only the shell that launched the process, a .env value reaches
// every surface.
//
// This module is imported (transitively) from the CLI entry before its
// `dotenv.config()` statements run — requires are hoisted above the module body —
// so the snapshot below is what the process inherited, not what the file added.

const AT_LOAD: ReadonlyMap<string, string> = new Map(
  Object.entries(process.env).filter(([, v]) => typeof v === "string") as Array<[string, string]>
);

/** Was NAME set to something non-empty before any .env was loaded? */
export function hadEnvBeforeLoad(name: string): boolean {
  const value = AT_LOAD.get(name);
  return typeof value === "string" && value.trim() !== "";
}

/** Was NAME present at all before any .env was loaded — including set-but-empty? */
export function envNameExistedBeforeLoad(name: string): boolean {
  return AT_LOAD.has(name);
}
