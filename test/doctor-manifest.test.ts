import { describe, expect, it } from "vitest";
import { manifestDrift } from "../src/doctor";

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
