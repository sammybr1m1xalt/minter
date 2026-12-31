// ── What must never enter a distributable ────────────────────────────────────
//
// `scripts/package-app.cjs` copies the working directory into an app bundle. On
// 2026-12-31 that bundle was found to contain the developer's own `.env` —
// including a live OPENSEA_API_KEY — plus `.minter-cache/opensea_key_pool.json`,
// `.minter-logs/` run history and an empty `.minter-session/`. The ignore list
// named `wallets.json` and stopped there.
//
// The list lives here, not inline in the packager, so a test can assert it: the
// packager is the one place in this repo that turns local state into something
// other people run, and "remember to add it to the ignore list" is not a control.
//
// The three states have different jobs and identical rules — none of them are
// code:
//   `.env`              the operator's values, including API keys
//   `wallets.json`      encrypted keys (still not something to redistribute)
//   `.minter-session/`  live OpenSea cookies
//   `.minter-cache/`    the key pool, in plaintext
//   `.minter-logs/`     where runs happened, and to what

/** Root-relative paths (as @electron/packager sees them) that are never shipped. */
const IGNORE = [
  // the packaging output and the repository furniture
  /^\/release($|\/)/,
  /^\/\.git($|\/)/,
  /^\/\.github($|\/)/,
  /^\/test($|\/)/,
  /^\/docs($|\/)/,
  /^\/binaries($|\/)/,
  /^\/ui-check($|\/)/,
  /^\/nft-images($|\/)/,
  /^\/logs($|\/)/,
  /^\/src($|\/)/, // dist/ is what runs; the TypeScript sources are not
  /^\/tsconfig.*\.json$/,

  // operator state — the reason this module exists
  /^\/\.env$/, // the live file, keys and all
  /^\/\.env\.(?!example$)/, // .env.local, .env.backup, … but not .env.example
  /^\/\.minter-logs($|\/)/,
  /^\/\.minter-cache($|\/)/,
  /^\/\.minter-session($|\/)/,
  /^\/\.minter[^/]*$/, // anything else that starts .minter (wallet backups, etc.)
  /^\/wallets\.json$/,
  /^\/wallets[^/]*\.json$/, // wallets.plaintext-2026….json and friends
  /^\/minter-state\.json$/,

  // stray artifacts
  /^\/.*\.log$/,
];

/** True when the packager would drop this root-relative path. */
function isIgnored(relPath) {
  const p = relPath.startsWith("/") ? relPath : `/${relPath}`;
  return IGNORE.some((re) => re.test(p));
}

module.exports = { IGNORE, isIgnored };
