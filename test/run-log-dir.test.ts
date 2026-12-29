// ── The writer and the reader must agree about where the logs are ──────────
//
// Four modules used to derive `.minter-logs` for themselves — `logger.ts` (writes),
// `log-reader.ts` (reads the newest for `--confirm --last`), `confirm-cli.ts` (reads
// all of them for `--all`), `invocation-log.ts` (its own file). They agreed because
// all four compile into `dist/`; nothing enforced it. If one ever drifted, the run
// log would exist and `--confirm --last` would report "no run logs in .minter-logs/",
// which reads as "nothing was sent" — the worst possible way to be wrong.
//
// This test does not compare four copies of a string. It writes a log through the
// logger and finds it through the reader, in a directory given by MINTER_LOG_DIR so
// it runs anywhere.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { installRoot, runLogDir } from "../src/paths";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "minter-logdir-"));
const saved = process.env.MINTER_LOG_DIR;
afterEach(() => {
  if (saved === undefined) delete process.env.MINTER_LOG_DIR;
  else process.env.MINTER_LOG_DIR = saved;
});
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

describe("runLogDir", () => {
  it("is <install root>/.minter-logs when nothing overrides it", () => {
    delete process.env.MINTER_LOG_DIR;
    const dir = runLogDir({} as NodeJS.ProcessEnv, "/opt/minter/dist");
    expect(dir).toBe(path.resolve("/opt/minter/.minter-logs"));
  });

  it("does not treat a directory that merely ends in those letters as dist", () => {
    delete process.env.MINTER_LOG_DIR;
    expect(installRoot("/opt/minter/dist-backup")).toBe("/opt/minter/dist-backup");
    expect(installRoot("/opt/minter/dist")).toBe("/opt/minter");
  });

  it("honours MINTER_LOG_DIR, resolved against the caller's cwd", () => {
    expect(runLogDir({ MINTER_LOG_DIR: "/var/log/minter" } as NodeJS.ProcessEnv, "/x/dist")).toBe(
      "/var/log/minter"
    );
    const relative = runLogDir({ MINTER_LOG_DIR: "logs" } as NodeJS.ProcessEnv, "/x/dist");
    expect(relative).toBe(path.resolve(process.cwd(), "logs"));
  });

  it("ignores an empty or whitespace-only override", () => {
    expect(runLogDir({ MINTER_LOG_DIR: "   " } as NodeJS.ProcessEnv, "/opt/minter/dist")).toBe(
      path.resolve("/opt/minter/.minter-logs")
    );
  });
});

describe("what the logger writes, the reader finds", () => {
  it("finds the run just written, through the same resolver", async () => {
    process.env.MINTER_LOG_DIR = DIR;
    // Imported after the override so the module-level resolver in each is asked
    // the same question at the same time.
    const { createRunLogger } = await import("../src/logger");
    const { newestRunLog } = await import("../src/log-reader");

    const log = createRunLogger({ mode: "test", label: "agreement" });
    log.info("a line that has to survive");
    log.end();

    const found = newestRunLog();
    expect(found, `no run log under ${DIR}: ${fs.readdirSync(DIR).join(", ")}`).not.toBeNull();
    expect(path.dirname(found!)).toBe(DIR);
    expect(fs.readFileSync(found!, "utf8")).toContain("a line that has to survive");
  });
});
