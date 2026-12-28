// ── The window's stderr filter ───────────────────────────────────────────────
//
// The report: `--gui` spammed the shell with
//
//   [67311:1228/223845.688815:ERROR:ui/gfx/x/atom_cache.cc:236] Add application/vnd.portal.filetransfer to kAtomsToCache
//   [67311:1228/223845.689133:ERROR:ui/gfx/x/atom_cache.cc:236] Add application/vnd.portal.files to kAtomsToCache
//
// Chromium's X11 backend interns those atoms (the xdg-desktop-portal drag-and-drop
// MIME types) and logs each one at ERROR. No app can decline to register atoms it
// does not own, so the only place to fix it is the launch that inherits stdio.
//
// What is tested here: the exact lines from that report disappear, everything else
// survives — including the lines that look similar and the ones that matter.

import { describe, expect, it } from "vitest";
import { createNoiseFilter, isChromiumNoise, noiseNote } from "../src/gui/noise";

const REPORTED = [
  "[67311:1228/223845.688815:ERROR:ui/gfx/x/atom_cache.cc:236] Add application/vnd.portal.filetransfer to kAtomsToCache",
  "[67311:1228/223845.689133:ERROR:ui/gfx/x/atom_cache.cc:236] Add application/vnd.portal.files to kAtomsToCache",
];

describe("what counts as the noise", () => {
  it("matches the lines from the report", () => {
    for (const line of REPORTED) expect(isChromiumNoise(line)).toBe(true);
  });

  it("matches the same announcement from other code paths and atoms", () => {
    expect(
      isChromiumNoise("[81118:1211/002137.018125:ERROR:ui/gfx/x/atom_cache.cc:233] Add chromium/x-drag-id to kAtomsToCache")
    ).toBe(true);
  });

  it("leaves every other line alone", () => {
    const passThrough = [
      // A real failure the operator needs.
      "[1:1:1228/223845.1:ERROR:gpu_init.cc:102] Passthrough is not supported, GL is disabled",
      "[2:2:1228/223845.2:FATAL:electron_main_delegate.cc:1] Unable to start",
      "  opening the minter window… (Electron 45.0.0)",
      // Similar, and not the same thing: a different file, and a line that merely
      // mentions the atom cache.
      "[3:3:1228/223845.3:ERROR:ui/gfx/x/x11_types.cc:1] XOpenDisplay failed",
      "note: atom_cache.cc said nothing about chromium/x-drag-id this time",
      "",
    ];
    for (const line of passThrough) expect(isChromiumNoise(line), line).toBe(false);
  });
});

describe("the filter over a stream", () => {
  it("drops the reported lines and keeps the rest, in order", () => {
    const f = createNoiseFilter();
    const out = f.push(`${REPORTED[0]}\nopening the window\n${REPORTED[1]}\nexit 0\n`);
    expect(out).toEqual(["opening the window", "exit 0"]);
    expect(f.dropped).toBe(2);
  });

  it("holds a line that arrives in pieces, and never leaks half of one", () => {
    const f = createNoiseFilter();
    // A real write can end mid-line; half a noise line must not be printed, and
    // half a real line must not be lost.
    expect(f.push("[67311:1228/223845.688815:ERROR:ui/gfx/x/atom_")).toEqual([]);
    expect(f.push("cache.cc:236] Add application/vnd.portal.filetransfer to kAtomsToCache\n")).toEqual([]);
    expect(f.push("a real line split acr")).toEqual([]);
    expect(f.push("oss writes\n")).toEqual(["a real line split across writes"]);
    expect(f.dropped).toBe(1);
  });

  it("flushes an unterminated last line when the child exits", () => {
    const f = createNoiseFilter();
    expect(f.push("no trailing newline")).toEqual([]);
    expect(f.flush()).toEqual(["no trailing newline"]);
    expect(f.flush()).toEqual([]);
  });

  it("passes everything through on MINTER_GUI_STDERR=all", () => {
    const f = createNoiseFilter({ show: true });
    expect(f.push(`${REPORTED.join("\n")}\n`)).toEqual(REPORTED);
    expect(f.dropped).toBe(0);
    expect(noiseNote(f.dropped, true)).toBeNull();
  });
});

describe("the note that admits the filter ran", () => {
  it("says how many lines were set aside, and how to get them back", () => {
    expect(noiseNote(2)).toBe(
      "  (2 lines of Chromium's X11 atom-cache chatter not shown — MINTER_GUI_STDERR=all keeps them)"
    );
    expect(noiseNote(1)).toContain("1 line of");
  });

  it("says nothing when nothing was dropped — an all-clear would be noise itself", () => {
    expect(noiseNote(0)).toBeNull();
  });
});
