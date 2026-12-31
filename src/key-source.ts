// ── Where a key actually came from ──────────────────────────────────────────
//
// "ETHERSCAN_API_KEY is not set" is a true sentence and a useless one. Reported
// from a live run: the operator had the key, the window said it had none. Two
// things make that happen and neither is visible from `process.env` alone:
//
//   1. The key lives in a shell profile. A terminal run inherits it; a window
//      launched from a desktop entry, or from a different shell, does not. The
//      file the child always reads is the project .env.
//   2. The key is in .env AND exported empty in the shell. dotenv never overrides
//      an existing variable, so an empty export wins and .env is silently ignored.
//
// So this reads both places and says which one answered, which one was skipped,
// and what to do about it — without ever printing the value.

import * as fs from "node:fs";
import { projectEnvPath } from "./env-file";
import { hadEnvBeforeLoad } from "./env-origin";
import { swallow } from "./swallow";

export interface KeySource {
  /** The variable's name, e.g. ETHERSCAN_API_KEY. */
  name: string;
  /** A usable value in process.env now — which includes what .env loaded into it. */
  fromEnv: string | null;
  /** True when the shell itself exported it, before any .env was read. */
  fromShell: boolean;
  /** A usable value written in the project .env, or null. */
  fromFile: string | null;
  /** The environment holds the name but with nothing in it — and it wins. */
  shadowedByEmpty: boolean;
  /** The file that was read, whether or not it exists. */
  envPath: string;
  /** Names that file assigns, in order. Never values — this is for diagnosis. */
  fileNames: string[];
  /** A name in the file that differs from ours only by case, or null. */
  caseNearMiss: string | null;
  /** A usable value, wherever it came from. */
  value: string | null;
  /** Which place actually supplied it, for a one-line "set — from …". */
  origin: "environment" | ".env" | null;
}

/**
 * Every name a .env file assigns, in file order.
 *
 * The point is the list itself: "the key is in the .env inside the minter folder"
 * and "this run read a .env with two names and neither is the key" are both true,
 * and only printing the names shows that the two statements are about two files.
 * Values are never returned here.
 */
export function envFileNames(file: string): string[] {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    swallow(e, "key-source.ts:envFileNames");
    return [];
  }
  const names: string[] = [];
  const line = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*[=:]/gm;
  let hit: RegExpExecArray | null;
  while ((hit = line.exec(text))) names.push(hit[1]);
  return names;
}

/** Read NAME from a .env file without loading it into the process. */
function readEnvFileValue(file: string, name: string): string | null {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    swallow(e, "key-source.ts:readEnvFileValue");
    return null;
  }
  // A file saved by an editor that writes a BOM would otherwise miss its first
  // name. dotenv strips it; so do we, or this reader and the loader disagree.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `NAME=value`, `NAME = "value"`, and the commented-out forms that must not count.
  const line = new RegExp(`^\\s*(?:export\\s+)?${escaped}\\s*=\\s*(.*)$`, "m");
  const hit = line.exec(text);
  if (!hit) return null;
  const raw = hit[1].replace(/\s+#.*$/, "").trim();
  const unquoted = raw.replace(/^(['"])(.*)\1$/, "$2").trim();
  return unquoted ? unquoted : null;
}

/**
 * Resolve a key and say where it came from. Pass `env`/`envPath` to test it
 * without touching the real environment or the repo's own .env.
 */
export function keySource(
  name: string,
  opts: { env?: NodeJS.ProcessEnv; envPath?: string } = {}
): KeySource {
  const env = opts.env ?? process.env;
  const envPath = opts.envPath ?? projectEnvPath();
  const rawEnv = typeof env[name] === "string" ? (env[name] as string) : undefined;
  const fromEnv = rawEnv && rawEnv.trim() ? rawEnv.trim() : null;
  const fromFile = readEnvFileValue(envPath, name);
  const shadowedByEmpty = !fromEnv && rawEnv !== undefined && !!fromFile;
  const fromShell = hadEnvBeforeLoad(name);
  const fileNames = envFileNames(envPath);
  const caseNearMiss = fileNames.find((n) => n !== name && n.toLowerCase() === name.toLowerCase()) ?? null;
  const value = fromEnv ?? (shadowedByEmpty ? null : fromFile);
  const origin = !value ? null : fromShell ? "environment" : fromFile && fromFile === value ? ".env" : "environment";
  return {
    name,
    fromEnv,
    fromShell,
    fromFile,
    shadowedByEmpty,
    envPath,
    fileNames,
    caseNearMiss,
    value,
    origin,
  };
}

/**
 * Wrap a paragraph to the width the CLI's own output uses, so a diagnostic can be
 * read without scrolling the transcript sideways.
 *
 * The window keeps the transcript's lines whole on purpose — the CLI prints
 * aligned tables and wrapping them destroys the alignment — so a long line is not
 * wrapped by the renderer, it is cut off until the operator scrolls. A message
 * that has to be *read* therefore has to wrap itself.
 */
function wrap(text: string, indent: string, width = 78): string[] {
  const room = Math.max(24, width - indent.length);
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!line) line = word;
    else if (line.length + 1 + word.length <= room) line += ` ${word}`;
    else {
      out.push(indent + line);
      line = word;
    }
  }
  if (line) out.push(indent + line);
  return out;
}

/**
 * The lines to print when a run needs a key it does not have. Every branch names
 * the file that was read, because the fix is a file, not a restart.
 */
export function missingKeyLines(s: KeySource, whatFor: string): string[] {
  // What the file the run read actually contains. A key in "the .env inside the
  // minter folder" and a run that reads a .env with two names and neither is the
  // key are both true — the list is what shows they are about two files.
  const contents = s.fileNames.length
    ? `it assigns ${s.fileNames.join(", ")}`
    : "it does not exist, or it assigns nothing";
  const where = [
    `  environment: ${
      s.shadowedByEmpty
        ? "set, but empty — and empty wins"
        : s.fromShell
          ? "set (exported by the shell)"
          : "not set"
    }`,
    `  ${s.envPath}: ${s.fromFile ? "set" : `no ${s.name}`}`,
    ...(s.fromFile ? [] : [`    ${contents}`]),
    ...(s.caseNearMiss
      ? [`    ${s.caseNearMiss} differs only by case — names in .env are case-sensitive`]
      : []),
  ];
  if (s.shadowedByEmpty) {
    return [
      `❌ ${whatFor} needs ${s.name}, and this run has no usable one.`,
      ...where,
      ...wrap(
        `The environment defines ${s.name} as an empty value, and an existing variable wins over .env — so the value in the file was never used. Unset the empty export, give it a value, or drop it from the shell that launches this.`,
        "  "
      ),
    ];
  }
  return [
    `❌ ${whatFor} needs ${s.name}, and this run has no usable one.`,
    ...where,
    ...wrap(
      `A key exported in your shell reaches runs started from that shell, not a window opened from a desktop entry. Put ${s.name} in the .env above and every surface reads it — \`minter --doctor\` shows what a run can actually see.`,
      "  "
    ),
  ];
}
