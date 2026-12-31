// `--window` is one list, and 30m / 45m are on it everywhere.
//
// The table used to live in five modules with a sixth copy in the window's dropdown,
// and they had drifted: the scanners accepted `30m` and the inspect path did not;
// nobody accepted `45m`; the GUI offered a set that matched neither. These tests hold
// the single table, the parser's refusal, and the dropdown that is built from it.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  ACTIVITY_WINDOWS,
  WINDOW_LIST,
  WINDOW_SECONDS,
  isWindow,
  parseWindow,
  windowSeconds,
} from "../src/windows";
import { actionById } from "../src/gui/actions";

const ROOT = path.join(__dirname, "..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** Every feature that takes a --window. */
const FEATURES = ["hot-cli", "token-hot", "token-ape", "volume-sweep", "lp-inspect"];

describe("the window table", () => {
  it("has 30m and 45m, in seconds", () => {
    expect(WINDOW_SECONDS["30m"]).toBe(1800);
    expect(WINDOW_SECONDS["45m"]).toBe(2700);
    expect(windowSeconds("45m")).toBe(45 * 60);
    expect(isWindow("45m")).toBe(true);
  });

  it("keeps the windows that were already there", () => {
    for (const [key, secs] of Object.entries({
      "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "6h": 21600, "12h": 43200, "24h": 86400,
    })) {
      expect(WINDOW_SECONDS[key], key).toBe(secs);
    }
  });

  it("is in ascending order, so a menu reads sensibly", () => {
    const secs = Object.values(WINDOW_SECONDS);
    expect(secs).toEqual([...secs].sort((a, b) => a - b));
  });

  it("names every window when it refuses one", () => {
    expect(() => parseWindow("46m")).toThrow(/Unknown --window "46m"/);
    expect(() => parseWindow("46m")).toThrow(new RegExp(WINDOW_LIST.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  it("accepts case and whitespace, and returns the key", () => {
    expect(parseWindow(" 45M ")).toBe("45m");
    expect(parseWindow("30m")).toBe("30m");
  });

  it("can name the flag the caller actually used", () => {
    expect(() => parseWindow("nope", "--windows")).toThrow(/Unknown --windows "nope"/);
  });
});

describe("every feature reads that one table", () => {
  it("no module keeps a private copy", () => {
    for (const file of FEATURES) {
      const text = src(`src/${file}.ts`);
      expect(text, `${file} still defines WINDOW_SECONDS`).not.toMatch(/const WINDOW_SECONDS/);
      expect(text, `${file} still defines WINDOW_LIST`).not.toMatch(/const WINDOW_LIST/);
      expect(text, `${file} does not import the shared table`).toMatch(/from "\.\/windows"/);
    }
  });

  it("and the seconds it uses come from there", () => {
    // A feature that imports the table but keeps its own numbers would pass the
    // check above while still disagreeing about 45m.
    for (const file of [...FEATURES, "onchain-sweep"]) {
      expect(src(`src/${file}.ts`), `${file} hardcodes a window the shared table owns`)
        .not.toMatch(/^\s*"45m":\s*2700/m);
    }
  });
});

describe("the window's dropdown is built from the same list", () => {
  it("offers exactly the windows the CLI accepts", () => {
    for (const id of ["hot", "tokens-hot", "tokens-ape", "volume-sweep", "lp-inspect"]) {
      const action = actionById(id);
      expect(action, id).toBeTruthy();
      const field = action!.fields.find((f) => f.key === "window");
      expect(field, `${id} has no window field`).toBeTruthy();
      expect(field!.options?.map((o) => o.value), id).toEqual(Object.keys(WINDOW_SECONDS));
    }
  });

  it("so 30m and 45m are selectable, not just typeable", () => {
    const values = actionById("hot")!.fields.find((f) => f.key === "window")!.options!.map((o) => o.value);
    expect(values).toContain("30m");
    expect(values).toContain("45m");
  });
});

describe("OpenSea's activity buckets are a different list, and stay different", () => {
  it("is the API's four, untouched by any window added here", () => {
    expect([...ACTIVITY_WINDOWS]).toEqual(["5m", "1h", "4h", "24h"]);
    expect([...ACTIVITY_WINDOWS]).not.toContain("45m");
  });

  it("and both sweep modules take it from one place", () => {
    expect(src("src/volume-sweep.ts")).toMatch(/ACTIVITY_WINDOWS as VOL_WINDOWS/);
    expect(src("src/onchain-sweep.ts")).toMatch(/export const VOL_WINDOWS = ACTIVITY_WINDOWS/);
  });
});
