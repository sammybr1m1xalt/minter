// ── A real window, from the browser the machine already has ──────────────────
//
// Chromium-family browsers can open one page as an application window: title bar,
// icon, taskbar entry, no tabs, no address bar, no bookmarks. That is a window, not
// a browser tab, and it needs nothing installed that a desktop does not already have.
//
// So the ladder for a machine with no Electron is:
//   1. an installed Chrome/Chromium/Brave/Edge/Vivaldi, driven with --app
//   2. the default browser, as a tab (the plain web mode)
//   3. the shell menu
//
// Detection is separate from spawning, and the arguments are built by a pure
// function, because "which browser" is testable and "did a window appear" is not.

import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

export interface AppBrowser {
  /** The executable to run. */
  bin: string;
  /** What to call it in the report. */
  name: string;
}

/** Executable names, per platform, in the order we would rather use them. */
const NAMES: Record<string, string[]> = {
  linux: ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "brave-browser", "microsoft-edge", "vivaldi"],
  darwin: ["Google Chrome", "Chromium", "Brave Browser", "Microsoft Edge", "Vivaldi"],
  win32: ["chrome.exe", "msedge.exe", "brave.exe", "vivaldi.exe"],
};

const PRETTY: Record<string, string> = {
  "google-chrome-stable": "Chrome",
  "google-chrome": "Chrome",
  chromium: "Chromium",
  "chromium-browser": "Chromium",
  "brave-browser": "Brave",
  "microsoft-edge": "Edge",
  vivaldi: "Vivaldi",
  "Google Chrome": "Chrome",
  Chromium: "Chromium",
  "Brave Browser": "Brave",
  "Microsoft Edge": "Edge",
  Vivaldi: "Vivaldi",
  "com.google.Chrome": "Chrome",
  "chrome.exe": "Chrome",
  "msedge.exe": "Edge",
  "brave.exe": "Brave",
  "vivaldi.exe": "Vivaldi",
};

function platformKey(platform: NodeJS.Platform): string {
  return platform === "darwin" ? "darwin" : platform === "win32" ? "win32" : "linux";
}

/** Directories to look for a browser by name: PATH, which is where installs land. */
export function searchDirs(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? "").split(path.delimiter).filter(Boolean);
}

/**
 * Exact files that are browsers, for the places that are not "a directory with a name
 * in it": a snap, a flatpak export, a macOS .app bundle, a Windows Program Files path.
 */
export function knownLocations(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  if (platform === "darwin") {
    for (const name of NAMES.darwin ?? []) {
      out.push(`/Applications/${name}.app/Contents/MacOS/${name}`);
      if (env.HOME) out.push(path.join(env.HOME, "Applications", `${name}.app`, "Contents", "MacOS", name));
    }
  }
  if (platform === "win32") {
    const roots = [env["PROGRAMFILES"], env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean) as string[];
    for (const root of roots) {
      out.push(
        path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
      );
    }
  }
  if (platform === "linux") out.push("/snap/bin/chromium", "/var/lib/flatpak/exports/bin/com.google.Chrome");
  return out;
}

/**
 * The first Chromium-family browser on this machine, or null.
 *
 * Firefox is deliberately absent: it has no `--app`, so it cannot give a window —
 * and a tab is what happens anyway when nothing is found.
 */
export function findAppBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = (f) => {
    try {
      return fs.statSync(f).isFile();
    } catch (e) {
      return false;
    }
  }
): AppBrowser | null {
  const key = platformKey(platform);
  const names = NAMES[key] ?? [];

  // By name, in preference order, over PATH — so a Chrome in ~/.local/bin is chosen
  // over a Chromium in /usr/bin.
  for (const name of names) {
    for (const dir of searchDirs(env)) {
      const candidate = path.join(dir, name);
      if (exists(candidate)) return { bin: candidate, name: PRETTY[name] ?? name };
    }
  }
  // Then the exact places that are files rather than "name in a directory". These are
  // absolute paths on purpose: appending a name to `/snap/bin/chromium` looks for a
  // directory called chromium, which is why a snap install used to be invisible.
  for (const candidate of knownLocations(platform, env)) {
    if (!exists(candidate)) continue;
    const base = path.basename(candidate);
    return { bin: candidate, name: PRETTY[base] ?? PRETTY[base.replace(/\.desktop$/, "")] ?? base };
  }
  return null;
}

/**
 * The arguments that make one URL a window.
 *
 * `--user-data-dir` matters twice over: it keeps minter out of the operator's normal
 * profile (no history, no session, no extensions), and it is what lets a second
 * `minter` start its own window instead of a tab in the first one.
 */
export function appWindowArgs(url: string, profileDir: string): string[] {
  return [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    "--class=minter",
    // Open at the window's designed width (the same 1440x1000 frame as the
    // screenshots), so the three-column layout is there on first paint.
    "--window-size=1440,1000",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
  ];
}

export interface AppWindow {
  child: ChildProcess;
  browser: AppBrowser;
}

/**
 * Open the URL as a window. Detached, so the CLI is not the window's parent: closing
 * the window must not take the shell's job with it, and ctrl-c in the terminal stops
 * the server, which is what makes the page useless.
 */
export function openAppWindow(
  url: string,
  opts: { browser?: AppBrowser | null; profileDir: string; spawnFn?: typeof spawn } = {
    profileDir: "",
  }
): AppWindow | null {
  // `undefined` means "you did not say — go and look"; `null` means "there is none".
  // `??` collapsed those two into one, so asking for no window started a search — and
  // on a machine that had a browser, opened one anyway.
  const browser = opts.browser === undefined ? findAppBrowser() : opts.browser;
  if (!browser) return null;
  try {
    fs.mkdirSync(opts.profileDir, { recursive: true });
  } catch (e) {
    /* the browser will create it */
  }
  const spawnFn = opts.spawnFn ?? spawn;
  const child = spawnFn(browser.bin, appWindowArgs(url, opts.profileDir), {
    detached: true,
    stdio: "ignore",
  });
  child.unref?.();
  return { child, browser };
}

/** Where the window's private profile lives. */
export function profileDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME ?? env.USERPROFILE ?? ".";
  return path.join(home, ".minter-window");
}
