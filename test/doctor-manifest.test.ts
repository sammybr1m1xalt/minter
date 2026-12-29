import { describe, expect, it } from "vitest";
import { manifestDrift, sameExceptAllowScripts } from "../src/doctor";

// Reported: `npm install node-gtk` failed with ERESOLVE blaming vitest/@types/node.
// The cause was a `package.json` that had been rewritten by `npm audit fix` — a
// different dependency graph, with majors nobody chose — and the error named whichever
// package was being installed at the time. Doctor now says it before anything installs.

describe("a manifest that differs from the commit", () => {
  it("is reported as drift, with the two commands that undo it", () => {
    const check = manifestDrift(["package.json"]);
    expect(check.level).toBe("warn");
    expect(check.label).toContain("package.json");
    expect(check.detail).toMatch(/ERESOLVE/);
    expect(check.detail).toContain("git checkout -- package.json package-lock.json && npm ci");
  });

  it("names both manifests when both are modified", () => {
    const check = manifestDrift(["package.json", "package-lock.json"]);
    expect(check.level).toBe("warn");
    expect(check.label).toContain("package.json and package-lock.json");
    expect(check.label).toMatch(/differ/);
  });

  it("says nothing about other files: they are not a dependency graph", () => {
    expect(manifestDrift(["src/index.ts", "README.md"]).level).toBe("ok");
  });

  it("passes only when both match", () => {
    const check = manifestDrift([]);
    expect(check.level).toBe("ok");
    expect(check.detail).toMatch(/match git HEAD/);
  });
});

describe("an approval is not a dependency change", () => {
  // `npm approve-scripts` (npm >= 11.16) writes `allowScripts` into package.json. That is
  // the fix this tool recommends for a held install script, so reporting it as manifest
  // drift would make the remedy and the diagnosis contradict each other.
  const base = { name: "minter", version: "1.7.14", devDependencies: { electron: ">=41.0.0" } };

  it("sees only allowScripts as a different file", () => {
    const approved = { ...base, allowScripts: { "electron@41.7.1": true } };
    expect(sameExceptAllowScripts(approved, base)).toBe(true);
    expect(manifestDrift(["package.json"], { allowScriptsOnly: true }).level).toBe("info");
  });

  it("still calls a real dependency change a change", () => {
    const bumped = { ...base, devDependencies: { electron: "^42.0.0" } };
    expect(sameExceptAllowScripts(bumped, base)).toBe(false);
    // and the drift warning stands, whatever the caller says about approvals
    expect(manifestDrift(["package.json"], { allowScriptsOnly: false }).level).toBe("warn");
  });

  it("is not fooled by a lockfile that moved too", () => {
    expect(manifestDrift(["package.json", "package-lock.json"], { allowScriptsOnly: true }).level).toBe("warn");
  });
});
