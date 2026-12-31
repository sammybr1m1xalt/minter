// ── The distributable must not carry the operator's state ────────────────────
//
// Found on 2026-12-31: `npm run package:linux` produced an app folder whose
// `resources/app/.env` held a live OPENSEA_API_KEY, plus a plaintext OpenSea key
// pool in `.minter-cache/`, run history in `.minter-logs/` and `.minter-session/`.
// The ignore list had `wallets.json` in it and nothing else.
//
// These assertions are deliberately about *paths*, not about regexes looking
// pretty: each one names a file that has a real reason to exist on a developer's
// machine and must not exist inside a bundle.

import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { IGNORE, isIgnored } = require("../scripts/lib/package-ignore.cjs") as {
  IGNORE: RegExp[];
  isIgnored: (p: string) => boolean;
};

/** Paths that were actually found inside a built bundle, plus their siblings. */
const MUST_BE_EXCLUDED = [
  "/.env",
  "/.env.local",
  "/.env.production",
  "/.minter-logs/invocations.log",
  "/.minter-logs/run-2026-12-31T11-00-09-24500-interactive.log",
  "/.minter-cache/opensea_key_pool.json",
  "/.minter-cache/opensea_quota.json",
  "/.minter-session/opensea_sessions.json",
  "/.minter-session",
  "/wallets.json",
  "/wallets.plaintext-2026-12-31.json",
  "/minter-state.json",
  "/release/minter-linux-x64/minter",
  "/test/wallet-file.test.ts",
  "/binaries/minter-1.11.0-linux-x64.AppImage",
  "/src/index.ts",
  "/docs/gui.md",
  "/ui-check/picks-sweep.png",
];

/** Paths the app genuinely needs, or the fix has broken packaging. */
const MUST_BE_KEPT = [
  "/package.json",
  "/dist/index.js",
  "/dist/gui/app/main.js",
  "/dist/gui/app/renderer/index.html",
  "/dist/gui/app/renderer/app.js",
  "/node_modules/ethers/package.json",
  "/node_modules/dotenv/lib/main.js",
  "/scripts/start.cjs",
  "/assets/minter-icon.png",
  "/.env.example", // the template is documentation; the filled-in file is not
  "/README.md",
];

describe("the packager's ignore list", () => {
  it("drops every path that carries keys, sessions or run history", () => {
    const kept = MUST_BE_EXCLUDED.filter((p) => !isIgnored(p));
    expect(kept, `these would ship inside the app: ${kept.join(", ")}`).toEqual([]);
  });

  it("keeps everything the app needs to start", () => {
    const dropped = MUST_BE_KEPT.filter((p) => isIgnored(p));
    expect(dropped, `packaging would break: ${dropped.join(", ")}`).toEqual([]);
  });

  it("still ships the env template, because a binary has to explain itself", () => {
    expect(isIgnored(".env.example")).toBe(false);
    expect(isIgnored(".env")).toBe(true);
  });

  it("is a list of regular expressions, so one bad string cannot silently match nothing", () => {
    expect(IGNORE.length).toBeGreaterThan(8);
    for (const entry of IGNORE) expect(entry).toBeInstanceOf(RegExp);
  });

  it("does not ignore the entry point by accident", () => {
    expect(isIgnored("/dist/index.js")).toBe(false);
    expect(isIgnored("/package.json")).toBe(false);
  });
});
