// Is Electron actually installed?
//
// `npm run build` does not need it: the CLI is the product and the window is
// optional. `npm run build:app` and `npm run app` do, and failing with tsc's
// "Cannot find module 'electron'" tells the operator nothing useful, so say what
// to run instead.
//
// --soft: skip rather than fail (used by typecheck:app, which must not break a
// checkout that only wants the CLI).

const soft = process.argv.includes("--soft");

let installed = false;
try {
  require.resolve("electron");
  installed = true;
} catch (e) {
  installed = false;
}

if (!installed) {
  console.log("");
  console.log("  The window needs Electron, which is a devDependency:");
  console.log("");
  console.log("      npm run setup:window    # installs what the window needs (recommended)");
  console.log("      npm install             # …or install devDependencies yourself");
  console.log("");
  console.log("  The CLI does not need it — `npm run build` and `npm start` work as they are.");
  console.log("  Over SSH or without a display, `npm start -- --gui` gives the same actions as a menu.");
  console.log("");
  if (!soft) process.exit(1);
}
process.exit(0);
