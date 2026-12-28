// What must exist in dist/ before `node dist/index.js` can do anything.
//
// index.js requires ./gui/launch lazily, only for --gui, so a dist/ with one but
// not the other looks fine until the moment the window is asked for. Two scripts
// ask "is the CLI built?" (setup.cjs, start.cjs); they ask it here so they cannot
// answer differently.
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");

/** Absolute paths of every file the CLI needs at runtime. */
const DIST_ARTIFACTS = ["dist/index.js", "dist/gui/launch.js"].map((rel) => path.join(ROOT, rel));

/** True when every artifact is present. */
function distBuilt(fs = require("node:fs")) {
  return DIST_ARTIFACTS.every((file) => {
    try {
      return fs.existsSync(file);
    } catch (e) {
      return false;
    }
  });
}

module.exports = { DIST_ARTIFACTS, distBuilt };
