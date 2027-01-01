// ── The window around a pick: how old is the table, is it alive, what was it ──
//
// Three things the window could not say, all of them consequences of the same
// change (`docs/tui-flow.md` §9): a pick no longer re-runs the scan that produced
// the row, so the row's age is now the operator's only guard; a scan that is paging
// prints nothing, so silence had to become visible; and the table the pick came from
// used to vanish the moment the pick ran, taking the row's context with it.
//
// The renderer has no DOM in this suite, so these read the source the way
// `tui-findings.test.ts` does for the argv preview — but each assertion names a
// behaviour that a future edit could break silently, and two of them are checked
// against the live window as well.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..");
const app = fs.readFileSync(path.join(ROOT, "src/gui/app/renderer/app.js"), "utf8");
const css = fs.readFileSync(path.join(ROOT, "src/gui/app/renderer/app.css"), "utf8");

describe("the rail says how old the table is", () => {
  it("uses the timestamp that was already being recorded", () => {
    // `at: Date.now()` was written on every report and read nowhere before this.
    expect(app).toMatch(/state\.reported = \{/);
    expect(app).toMatch(/at: Date\.now\(\)/);
    expect(app).toContain('` · scanned ${VM.fmtDuration(Date.now() - state.reported.at)} ago`');
  });

  it("keeps the label honest while the rail sits there", () => {
    // A frozen "scanned 3s ago" that has been on screen for ten minutes is worse
    // than no label: it is a number that was true once.
    expect(app).toContain("function startAgeTick()");
    expect(app).toContain('document.querySelector(".rp-age")');
    expect(app).toMatch(/node\.textContent = ` · scanned \$\{VM\.fmtDuration\(Date\.now\(\) - state\.reported\.at\)\} ago`/);
    expect(app).toMatch(/startTimer\(\);\s*\n\s*startAgeTick\(\);/);
  });

  it("is styled as a quiet aside next to the count", () => {
    expect(css).toContain(".rp-age {");
  });
});

describe("a silent run says it is silent", () => {
  it("stamps every line, and the start", () => {
    expect(app).toMatch(/api\.onLine\(\(\{ jobId, stream, line \}\) => \{[\s\S]{0,900}?state\.lastLineAt = Date\.now\(\);/);
    expect(app).toContain("state.lastLineAt = Date.now();");
  });

  it("remarks on silence in the readout, not as a new control", () => {
    expect(app).toContain("const QUIET_AFTER_MS = 20_000;");
    expect(app).toMatch(/quietMs >= QUIET_AFTER_MS \? ` · no output for \$\{VM\.fmtDuration\(quietMs\)\}`/);
  });

  it("measures silence from the start of the run before any line arrives", () => {
    expect(app).toMatch(/Date\.now\(\) - \(state\.lastLineAt \|\| state\.startedAt\)/);
  });
});

describe("the run before this one stays readable", () => {
  it("is painted at run start, through the renderer rather than around it", () => {
    // Clearing #out by hand was how the fold missed its one chance to appear.
    expect(app).toMatch(/state\.prev = previous;\s*\n\s*state\.lines = \[\];/);
    expect(app).toMatch(/state\.lastExitWord = null;\s*\n(\s*\/\/[^\n]*\n)+\s*rerenderConsole\(\);/);
  });

  it("is folded, not dropped, when the next run starts", () => {
    expect(app).toContain("function paintPrevRun()");
    expect(app).toContain("previous run · ");
    expect(app).toMatch(/paintPrevRun\(\);\s*\n\s*for \(const entry of state\.lines\)/);
  });

  it("is snapshotted before the new job replaces lastArgv", () => {
    // After `await api.run(...)` the argv and the exit word describe the *new* job;
    // taking the snapshot there labels the old output with the new command.
    const snapshotAt = app.indexOf("const previous = state.lines.length");
    // A pick runs the probe instead of a command, so the two calls are one expression.
    const runAt = app.indexOf("const res = probeAddresses");
    expect(snapshotAt).toBeGreaterThan(0);
    expect(runAt).toBeGreaterThan(0);
    expect(snapshotAt).toBeLessThan(runAt);
    expect(app).toContain("state.prev = previous;");
  });

  it("stays out of state.lines, so Table and Copy describe one run", () => {
    // The fold renders from state.prev; splicing two runs into state.lines would
    // make the Table tab parse the previous run's rows as if they were current.
    const fold = app.slice(app.indexOf("function paintPrevRun()"), app.indexOf("function rerenderConsole()"));
    expect(fold).toContain("state.prev");
    expect(fold).not.toContain("state.lines.push");
    expect(app).toMatch(/state\.prev = previous;\s*\n\s*state\.lines = \[\];/);
  });

  it("goes away when the operator presses clear", () => {
    expect(app).toMatch(/\$\("clear"\)\.addEventListener\("click", \(\) => \{\s*\n\s*state\.lines = \[\];\s*\n\s*state\.prev = null;/);
  });

  it("is styled as a fold above the live output", () => {
    expect(css).toContain(".prev-run {");
    expect(css).toContain(".prev-sum {");
  });
});
