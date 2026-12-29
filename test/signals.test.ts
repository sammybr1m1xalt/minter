// ── A run that is stopped still writes its record ───────────────────────────
//
// The bug: `logger.ts` writes the run log once, at the end, and says log.end()
// MUST run on every exit path. Ctrl-C and the window's Stop (SIGTERM) are exit
// paths the code does not own — Node's default for both is "die now, run nothing".
// So an interrupted send lost the only record of its transaction hashes, and
// `--confirm --last` had nothing to read: "did my mint land?" became unanswerable
// precisely when it mattered.
//
// These tests use a real child process and a real signal, because the whole
// question is what the operating system does to a Node process — a stubbed
// `process.kill` would prove nothing.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  SIGNAL_EXITS,
  crashNote,
  installSignalHandlers,
  resetSignalHandlersForTest,
  signalNote,
} from "../src/signals";

const ROOT = path.join(__dirname, "..");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "minter-signals-"));
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

// ts-node is a devDependency, but running the TypeScript directly is slow and
// brittle here; the compiled CLI in dist/ is what ships, so that is what is tested.
const ENTRY = path.join(ROOT, "dist", "index.js");
const hasBuild = fs.existsSync(ENTRY);

/** A script that opens a run log, writes to it, prints READY, then waits to be killed. */
const SCRIPT = `
const { createRunLogger } = require(${JSON.stringify(path.join(ROOT, "dist", "logger.js"))});
const { installSignalHandlers } = require(${JSON.stringify(path.join(ROOT, "dist", "signals.js"))});
installSignalHandlers();
const log = createRunLogger({ mode: "test", label: "stopped" });
log.field("tx_hash", "0x" + "ab".repeat(32));
log.info("broadcast attempted");
console.log("READY");
setInterval(() => {}, 1000); // a live run: it would otherwise exit on its own
`;

function runAndKill(signal: NodeJS.Signals): Promise<{ code: number | null; out: string; logs: string[] }> {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(DIR, "run-"));
    const child = spawn(process.execPath, ["-e", SCRIPT], {
      env: { ...process.env, MINTER_LOG_DIR: dir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      out += d;
      if (out.includes("READY")) child.kill(signal);
    });
    child.stderr.on("data", (d: string) => (out += d));
    child.on("error", reject);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("the child never reached READY"));
    }, 15000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out, logs: fs.readdirSync(dir).filter((f) => f.startsWith("run-")) });
    });
  });
}

describe("a signal ends the run, not the record of it", () => {
  it("writes the log on SIGTERM, and exits 143", async () => {
    if (!hasBuild) return; // `npm run build` has not run here; CI always builds first
    const { code, out, logs } = await runAndKill("SIGTERM");
    expect(logs.length, `no run log was written (output: ${out})`).toBe(1);
    const text = fs.readFileSync(path.join(DIR, fs.readdirSync(DIR).find((d) => d.startsWith("run-"))!, logs[0]), "utf8");
    // The two things the file exists for: what was attempted, and the hash.
    expect(text).toContain("broadcast attempted");
    expect(text).toContain("0x" + "ab".repeat(32));
    expect(out).toContain("stopped by SIGTERM");
    expect(code).toBe(SIGNAL_EXITS.SIGTERM);
  }, 30000);

  it("writes the log on SIGINT, and exits 130", async () => {
    if (!hasBuild) return;
    const { code, out, logs } = await runAndKill("SIGINT");
    expect(logs.length, `no run log was written (output: ${out})`).toBe(1);
    expect(out).toContain("Ctrl-C");
    expect(code).toBe(SIGNAL_EXITS.SIGINT);
  }, 30000);
});

describe("a second signal", () => {
  it("leaves immediately instead of writing the log twice", () => {
    resetSignalHandlersForTest();
    const lines: string[] = [];
    const exits: number[] = [];
    let flushes = 0;
    installSignalHandlers(
      {
        stopSpinner: () => {},
        flushLog: () => {
          flushes++;
          return true;
        },
        write: (text) => lines.push(text),
        exit: (code) => exits.push(code),
      },
      { force: true }
    );
    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGTERM", "SIGTERM");
    // One log write, two exits: the second press is honoured, not re-done.
    expect(flushes).toBe(1);
    expect(exits).toEqual([143, 143]);
    expect(lines.join("")).toContain("again");
    resetSignalHandlersForTest();
  });
});

describe("what the handler says", () => {
  it("names the signal and the reason a shell user recognises", () => {
    expect(signalNote("SIGINT")).toContain("Ctrl-C");
    expect(signalNote("SIGTERM")).toContain("stop requested");
    expect(signalNote("SIGHUP")).toContain("terminal went away");
    expect(signalNote("SIGTERM")).toContain("run log");
  });

  it("uses the shell's own convention for the exit code", () => {
    expect(SIGNAL_EXITS).toEqual({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143 });
  });

  it("a crash says what died, not just that something did", () => {
    expect(crashNote("unhandled rejection", new Error("socket hang up"))).toContain("socket hang up");
    expect(crashNote("uncaught exception", "plain string")).toContain("plain string");
    expect(crashNote("uncaught exception", undefined)).toContain("undefined");
  });
});
