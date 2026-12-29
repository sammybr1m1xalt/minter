import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appWindowArgs, findAppBrowser, openAppWindow, profileDir, searchPaths } from "../src/gui/app/browser";

// "Is there a window on this machine without Electron?" — the answer is yes if a
// Chromium-family browser is installed, and these are the facts that decide it.

describe("finding a browser that can open a window", () => {
  const bin = (names: string[]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browsers-"));
    for (const n of names) fs.writeFileSync(path.join(dir, n), "");
    return { dir, env: { PATH: dir } as NodeJS.ProcessEnv };
  };

  it("prefers Chrome, and knows what to call it", () => {
    const { env } = bin(["chromium", "google-chrome-stable"]);
    const found = findAppBrowser(env, "linux");
    expect(found?.name).toBe("Chrome");
    expect(found?.bin.endsWith("google-chrome-stable")).toBe(true);
  });

  it("takes Chromium when that is what is installed", () => {
    const { env } = bin(["chromium"]);
    expect(findAppBrowser(env, "linux")?.name).toBe("Chromium");
  });

  it("never offers Firefox: it has no --app, so it cannot give a window", () => {
    const { env } = bin(["firefox"]);
    expect(findAppBrowser(env, "linux")).toBeNull();
  });

  it("says nothing rather than guessing when there is no browser", () => {
    expect(findAppBrowser({ PATH: "/nonexistent" } as NodeJS.ProcessEnv, "linux")).toBeNull();
  });

  it("looks where a distro or an AppImage actually puts things", () => {
    const dirs = searchPaths("linux", { PATH: "/usr/bin" } as NodeJS.ProcessEnv);
    expect(dirs).toContain("/snap/bin/chromium");
    // macOS browsers are apps, not PATH entries.
    const mac = searchPaths("darwin", { PATH: "/usr/bin" } as NodeJS.ProcessEnv);
    expect(mac.some((d) => d.includes("Google Chrome.app/Contents/MacOS"))).toBe(true);
  });
});

describe("the arguments that make a URL a window", () => {
  it("asks for an app window, not a tab", () => {
    const args = appWindowArgs("http://127.0.0.1:9000/?t=abc", "/home/x/.minter-window");
    expect(args).toContain("--app=http://127.0.0.1:9000/?t=abc");
    // The whole point: no address bar, no tabs.
    expect(args.some((a) => a.startsWith("--user-data-dir="))).toBe(true);
    expect(args).toContain("--no-first-run");
  });

  it("keeps minter out of the operator's own browser profile", () => {
    const args = appWindowArgs("http://x/", "/home/x/.minter-window");
    expect(args).toContain("--user-data-dir=/home/x/.minter-window");
    expect(profileDir({ HOME: "/home/x" } as NodeJS.ProcessEnv)).toBe("/home/x/.minter-window");
  });

  it("passes the URL as one argument, so a query string cannot become flags", () => {
    const args = appWindowArgs("http://x/?t=--danger", "/p");
    expect(args.filter((a) => a.includes("--danger"))).toEqual(["--app=http://x/?t=--danger"]);
  });
});

describe("opening it", () => {
  it("spawns detached and unref'd, so the window outlives the shell", () => {
    const calls: Array<{ cmd: string; args: string[]; opts: unknown }> = [];
    const fakeSpawn = ((cmd: string, args: string[], opts: unknown) => {
      calls.push({ cmd, args, opts });
      return { unref: () => {} };
    }) as unknown as typeof import("node:child_process").spawn;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-"));
    const win = openAppWindow("http://127.0.0.1:1/?t=t", {
      browser: { bin: "/usr/bin/google-chrome-stable", name: "Chrome" },
      profileDir: dir,
      spawnFn: fakeSpawn,
    });
    expect(win?.browser.name).toBe("Chrome");
    expect(calls[0].cmd).toBe("/usr/bin/google-chrome-stable");
    expect((calls[0].opts as { detached?: boolean }).detached).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns null — not a throw — when there is no browser to open", () => {
    expect(openAppWindow("http://x/", { browser: null, profileDir: "/tmp/p" })).toBeNull();
  });
});
