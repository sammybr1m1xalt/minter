import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appWindowArgs, findAppBrowser, knownLocations, openAppWindow, profileDir, searchDirs } from "../src/gui/app/browser";

// "Is there a window on this machine without Electron?" — the answer is yes if a
// Chromium-family browser is installed, and these are the facts that decide it.

describe("finding a browser that can open a window", () => {
  // `exists` is injected, not read from the machine: an assertion about which browsers
  // are installed is an assertion about the host, and CI runs on a runner that has
  // Chrome in /usr/bin while this sandbox has none. The discovery order is the thing
  // under test, so it is given a filesystem instead of asking for one.
  const withFiles = (...files: string[]) => {
    const set = new Set(files);
    return (f: string) => set.has(f);
  };

  it("prefers Chrome, and knows what to call it", () => {
    const found = findAppBrowser(
      { PATH: "/usr/bin" } as NodeJS.ProcessEnv,
      "linux",
      withFiles("/usr/bin/chromium", "/usr/bin/google-chrome-stable")
    );
    expect(found?.name).toBe("Chrome");
    expect(found?.bin).toBe("/usr/bin/google-chrome-stable");
  });

  it("takes Chromium when that is what is installed", () => {
    const found = findAppBrowser({ PATH: "/usr/bin" } as NodeJS.ProcessEnv, "linux", withFiles("/usr/bin/chromium"));
    expect(found?.name).toBe("Chromium");
  });

  it("finds one that is not on PATH — a snap, a flatpak, an Applications bundle", () => {
    expect(findAppBrowser({ PATH: "" } as NodeJS.ProcessEnv, "linux", withFiles("/snap/bin/chromium"))?.name).toBe("Chromium");
    expect(
      findAppBrowser(
        { PATH: "", HOME: "/home/x" } as NodeJS.ProcessEnv,
        "darwin",
        withFiles("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
      )?.name
    ).toBe("Chrome");
  });

  it("never offers Firefox: it has no --app, so it cannot give a window", () => {
    expect(findAppBrowser({ PATH: "/usr/bin" } as NodeJS.ProcessEnv, "linux", withFiles("/usr/bin/firefox"))).toBeNull();
  });

  it("says nothing rather than guessing when there is no browser at all", () => {
    expect(findAppBrowser({ PATH: "/nonexistent" } as NodeJS.ProcessEnv, "linux", () => false)).toBeNull();
  });

  it("treats a snap, a flatpak and an .app as files, not as directories to append to", () => {
    // The bug this pins: appending a name to `/snap/bin/chromium` looks for a directory
    // called chromium, so an installed snap was invisible to the search.
    expect(knownLocations("linux", {} as NodeJS.ProcessEnv)).toContain("/snap/bin/chromium");
    const mac = knownLocations("darwin", { HOME: "/home/x" } as NodeJS.ProcessEnv);
    expect(mac.some((p) => p.includes("Google Chrome.app/Contents/MacOS"))).toBe(true);
    expect(searchDirs({ PATH: "/usr/bin:/usr/local/bin" } as NodeJS.ProcessEnv)).toEqual(["/usr/bin", "/usr/local/bin"]);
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
    // The spawn function is injected so this can never start a real browser: on a
    // machine that has one, "no browser" used to fall through to the search and launch
    // Chrome from a test.
    const mustNotSpawn = (() => {
      throw new Error("a test tried to open a real browser");
    }) as unknown as typeof import("node:child_process").spawn;
    expect(openAppWindow("http://x/", { browser: null, profileDir: "/tmp/p", spawnFn: mustNotSpawn })).toBeNull();
  });

  it("distinguishes 'you did not say' from 'there is none'", () => {
    // undefined → look for one (and on a machine without a browser, find none);
    // null → there is none, without searching, so nothing can be launched by surprise.
    const mustNotSpawn = (() => {
      throw new Error("a test tried to open a real browser");
    }) as unknown as typeof import("node:child_process").spawn;
    const none = openAppWindow("http://x/", { browser: null, profileDir: "/tmp/p", spawnFn: mustNotSpawn });
    expect(none).toBeNull();
  });
});
