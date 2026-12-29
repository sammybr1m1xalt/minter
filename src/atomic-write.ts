// ── One way to write a file that must not be half-written ───────────────────
//
// A `writeFileSync` on the file itself is not atomic: the kernel truncates it
// first, then writes. A crash, a `kill -9`, a full disk or a power cut between
// those two steps leaves a real, readable, *truncated* file — and for the files
// this module is used on (`.env` with the private key, `wallets.json`, the
// OpenSea key pool, the signed-payload sessions) the failure mode is worse than
// losing the file: a half-written `.env` still parses as "no PRIVATE_KEY".
//
// So: write a sibling temp file with the same mode, fsync it, then rename over
// the target. Rename is atomic within a filesystem, so a reader sees either the
// old file or the new one, never a mixture.
//
// (This is what `env-file.ts` and `wallet-file.ts` already did by hand; having one
// implementation is how the other five call sites stop being able to get it wrong.)

import * as fs from "node:fs";
import * as path from "node:path";

export interface AtomicWriteOptions {
  /** File mode for the result. Defaults to the target's current mode, else 0o600. */
  mode?: number;
  /** Suffix for the temp file; only tests care. */
  tmpSuffix?: string;
}

/**
 * Write `data` to `file` atomically.
 *
 * The temp file carries the *target's* mode when it exists, so a rename never
 * widens permissions: a 0o600 secret stays 0o600 instead of inheriting the
 * developer's umask.
 */
export function writeFileAtomic(
  file: string,
  data: string,
  opts: AtomicWriteOptions = {}
): void {
  const dir = path.dirname(file);
  // The directory may not exist yet (a first run, a fresh HOME).
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // Best effort: the write below reports the real problem.
  }

  let mode = opts.mode;
  if (mode === undefined) {
    try {
      mode = fs.statSync(file).mode & 0o777;
    } catch {
      mode = 0o600;
    }
  }

  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}${opts.tmpSuffix ?? ""}.tmp`);
  const fd = fs.openSync(tmp, "w", mode);
  try {
    fs.writeFileSync(fd, data, { encoding: "utf8" });
    // Durability, not just ordering: without the fsync the rename can land before
    // the bytes do, which on a crash leaves an empty file in place of a good one.
    try {
      fs.fsyncSync(fd);
    } catch {
      // Some filesystems refuse fsync on a regular file; the rename is still safe.
    }
  } finally {
    fs.closeSync(fd);
  }

  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Never leave the temp file behind to be mistaken for the real one.
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* the rename error is the one worth reporting */
    }
    throw e;
  }
}

/** Same, for JSON: a serialiser that cannot leave a half object behind. */
export function writeJsonAtomic(file: string, value: unknown, opts: AtomicWriteOptions = {}): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, opts);
}
