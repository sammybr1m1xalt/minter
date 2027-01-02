// The desktop app's driver, tested without Electron: the window is only a view
// over this class, so everything that can spend money is pinned here.
//
// Spawning is stubbed throughout; nothing in this file starts a process or talks
// to a chain.

import { describe, expect, it } from "vitest";
import { GuiDriver, displayCommand, shellQuote } from "../src/gui/app/driver";
import type { WalletPassCheck } from "../src/gui/wallet-check";

interface Spawned {
  argv: string[];
  env: Record<string, string | undefined>;
  stopCalled: boolean;
  emit: (stream: "out" | "err", line: string) => void;
  exit: (code: number | null) => void;
}

function stubSpawn() {
  const spawned: Spawned[] = [];
  const spawnImpl = (argv: string[], env: Record<string, string | undefined>, onLine: any, onExit: any) => {
    const rec: Spawned = {
      argv,
      env,
      stopCalled: false,
      emit: (stream, line) => onLine(stream, line),
      exit: (code) => onExit(code),
    };
    spawned.push(rec);
    return {
      stop: () => {
        rec.stopCalled = true;
      },
    };
  };
  return { spawned, spawnImpl };
}

const ok: WalletPassCheck = {
  state: "encrypted",
  path: "wallets.json",
  verified: true,
  usable: true,
  walletCount: 2,
  note: "unlocked wallets.json (2 wallets)",
};

function makeDriver(opts: { verify?: (p: string) => WalletPassCheck } = {}) {
  const { spawned, spawnImpl } = stubSpawn();
  const driver = new GuiDriver({
    spawnImpl: spawnImpl as any,
    execPath: "/usr/bin/node",
    scriptPath: "/repo/dist/index.js",
    verifyPassphrase: opts.verify ?? (() => ok),
  });
  return { driver, spawned };
}

describe("GuiDriver registry", () => {
  it("exposes every action and refuses an unknown one", () => {
    const { driver } = makeDriver();
    expect(driver.listActions().length).toBeGreaterThan(20);
    expect(driver.action("mints")).toBeTruthy();
    expect(() => driver.start("not-an-action", {})).toThrow(/unknown action/);
  });

  it("previews the command without running anything", () => {
    const { driver, spawned } = makeDriver();
    const { argv } = driver.preview("auth-scan", { target: "https://example.test/" });
    expect(argv).toEqual(["--auth-scan", "https://example.test/"]);
    expect(spawned.length).toBe(0);
  });

  it("refuses a form with a blank required field instead of spawning", () => {
    const { driver, spawned } = makeDriver();
    expect(() => driver.start("auth-scan", {})).toThrow(/Site URL is required/);
    expect(spawned.length).toBe(0);
  });
});

describe("GuiDriver runs", () => {
  it("spawns the CLI with the built argv, and gives the child a colour-forced env", () => {
    const { driver, spawned } = makeDriver();
    driver.start("mints", { target: "0x0000000000000000000000000000000000000001", chain: "base" });
    expect(spawned[0].argv[0]).toBe("/usr/bin/node");
    expect(spawned[0].argv[1]).toBe("/repo/dist/index.js");
    expect(spawned[0].argv.slice(2)[0]).toBe("--mints");
    expect(spawned[0].argv).toContain("--chain");
    // chalk turns colour off when stdout is a pipe; the console pane parses ANSI.
    expect(spawned[0].env.FORCE_COLOR).toBe("1");
  });

  it("asks a fleet action for its event stream, in the argv it shows and the argv it runs", () => {
    // The window's fleet table is built from these events. If the flag were added
    // only at spawn time the preview would describe a different command than the
    // one about to run — and the panel would stay empty with no explanation.
    const { driver, spawned } = makeDriver();
    const preview = driver.preview("challenge", { url: "https://drop.test", chain: "ink" });
    expect(preview.argv.slice(-2)).toEqual(["--events", "json"]);
    driver.start("challenge", { url: "https://drop.test", chain: "ink" });
    expect(spawned[0].argv).toContain("--events");
    expect(spawned[0].argv[spawned[0].argv.indexOf("--events") + 1]).toBe("json");
  });

  it("does not add --events to an action that cannot emit them", () => {
    const { driver, spawned } = makeDriver();
    expect(driver.preview("doctor", {}).argv).not.toContain("--events");
    driver.start("doctor", {});
    expect(spawned[0].argv).not.toContain("--events");
  });

  it("streams lines to listeners and records them on the job", () => {
    const { driver, spawned } = makeDriver();
    const seen: string[] = [];
    driver.onLine((_e, job, line) => seen.push(`${job.id}:${line.stream}:${line.line}`));
    const { job } = driver.start("auth-scan", { target: "https://example.test/" });
    spawned[0].emit("out", "hello");
    spawned[0].emit("err", "careful");
    expect(seen.length).toBe(2);
    expect(seen[0]).toContain("out:hello");
    expect(job.lines.map((l) => l.line)).toEqual(["hello", "careful"]);
  });

  it("reports the exit code and ends exactly once", () => {
    const { driver, spawned } = makeDriver();
    const ends: (number | null)[] = [];
    driver.onEnd((_e, job) => ends.push(job.exitCode));
    driver.start("auth-scan", { target: "https://example.test/" });
    spawned[0].exit(0);
    expect(ends).toEqual([0]);
    expect(driver.running()).toBe(0);
  });

  it("drops old lines out loud rather than silently", () => {
    const { spawned, spawnImpl } = stubSpawn();
    const driver = new GuiDriver({ spawnImpl: spawnImpl as any, maxLines: 3, verifyPassphrase: () => ok });
    const { job } = driver.start("auth-scan", { target: "https://example.test/" });
    for (let i = 0; i < 6; i++) spawned[0].emit("out", `line ${i}`);
    expect(job.lines.length).toBe(3);
    expect(job.dropped).toBe(3);
    expect(job.lines.map((l) => l.line)).toEqual(["line 3", "line 4", "line 5"]);
  });

  it("records that a stop was asked for, so the window can call it a stop", () => {
    const { driver, spawned } = makeDriver();
    const { job } = driver.start("auth-scan", { target: "https://example.test/" });
    expect(job.stopRequested).toBe(false);
    driver.stop(job.id);
    expect(job.stopRequested).toBe(true);
    // The child answers a Stop with 143 now (it writes its run log first, see
    // src/signals.ts), and the flag is what keeps the window from calling that a
    // failure.
    const ends: { exitCode: number | null; stopRequested: boolean }[] = [];
    driver.onEnd((_e, j) => ends.push({ exitCode: j.exitCode, stopRequested: j.stopRequested }));
    spawned[0].exit(143);
    expect(ends).toEqual([{ exitCode: 143, stopRequested: true }]);
  });

  it("stops a job, and says so when there is nothing to stop", () => {
    const { driver, spawned } = makeDriver();
    const { job } = driver.start("auth-scan", { target: "https://example.test/" });
    expect(driver.stop(job.id)).toBe(true);
    expect(spawned[0].stopCalled).toBe(true);
    expect(driver.stop("nope")).toBe(false);
  });

  it("lists jobs without their line buffers", () => {
    const { driver, spawned } = makeDriver();
    driver.start("auth-scan", { target: "https://example.test/" });
    spawned[0].emit("out", "x");
    const jobs = driver.listJobs() as any[];
    expect(jobs[0].lineCount).toBe(1);
    expect(jobs[0].lines).toBeUndefined();
  });
});

describe("GuiDriver wallet", () => {
  it("refuses a passphrase that does not open the file, and holds nothing", () => {
    const { driver } = makeDriver({
      verify: () => ({ ...ok, verified: false, usable: false, walletCount: null, note: "wrong passphrase" }),
    });
    const res = driver.unlock("typo");
    expect(res.held).toBe(false);
    expect(res.note).toMatch(/wrong passphrase/);
    expect(driver.hasWalletPassphrase()).toBe(false);
  });

  it("holds a verified passphrase and reports it without echoing it", () => {
    const { driver } = makeDriver();
    const res = driver.unlock("correct horse battery staple");
    expect(res.held).toBe(true);
    expect(JSON.stringify(res)).not.toContain("correct horse");
    expect(driver.hasWalletPassphrase()).toBe(true);
    expect(driver.walletState().wallet?.walletCount).toBe(2);
  });

  it("gives the passphrase to the child's environment, never to argv", () => {
    const { driver, spawned } = makeDriver();
    const secret = "correct horse battery staple";
    driver.unlock(secret);
    driver.start("mints", { target: "0x0000000000000000000000000000000000000001", chain: "base" });
    expect(spawned[0].argv.join(" ")).not.toContain(secret);
    expect(spawned[0].env.WALLETS_PASSPHRASE).toBe(secret);
  });

  it("does not leak the passphrase into a run that cannot use it", () => {
    const { driver, spawned } = makeDriver();
    driver.unlock("secret-value");
    driver.start("doctor", {});
    expect(spawned[0].env.WALLETS_PASSPHRASE).toBeUndefined();
  });

  it("never reports a job's passphrase, only that a wallet was used", () => {
    const { driver } = makeDriver();
    driver.unlock("secret-value");
    driver.start("mints", { target: "0x0000000000000000000000000000000000000001", chain: "base" });
    const jobs = JSON.stringify(driver.listJobs());
    expect(jobs).not.toContain("secret-value");
    expect(driver.listJobs()[0].walletUnlocked).toBe(true);
  });

  it("forgets on request", () => {
    const { driver } = makeDriver();
    driver.unlock("secret-value");
    driver.forget();
    expect(driver.hasWalletPassphrase()).toBe(false);
    expect(driver.walletState().wallet).toBeNull();
  });

  it("rejects an empty passphrase without touching the file", () => {
    const { driver } = makeDriver({
      verify: () => {
        throw new Error("should not have been called");
      },
    });
    expect(driver.unlock("").held).toBe(false);
  });
});

describe("display helpers", () => {
  it("quotes tokens the way a shell would need them", () => {
    expect(shellQuote("--chain")).toBe("--chain");
    expect(shellQuote("in 5 minutes")).toBe("'in 5 minutes'");
    expect(displayCommand(["--mints", "0xabc", "--at", "in 5 m"])).toBe("minter --mints 0xabc --at 'in 5 m'");
  });
  it("runs jobs as plain node, so a job never spawns a second Electron", () => {
    const { spawned, spawnImpl } = stubSpawn();
    const driver = new GuiDriver({
      spawnImpl: spawnImpl as any,
      runAsNode: true,
      verifyPassphrase: () => ok,
    });
    driver.start("auth-scan", { target: "https://example.test/" });
    expect(spawned[0].env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("does not claim node mode when the driver is not inside Electron", () => {
    const { spawned, spawnImpl } = stubSpawn();
    const driver = new GuiDriver({
      spawnImpl: spawnImpl as any,
      runAsNode: false,
      verifyPassphrase: () => ok,
    });
    driver.start("auth-scan", { target: "https://example.test/" });
    expect(spawned[0].env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });
});

// A pick is a contract, not a command. §16: the window must not re-run the command
// that produced the rows it is picking from — so the probe is imported and called in
// the main process, and there is no argv at all.
describe("a pick is probed, not re-run", () => {
  // vitest intercepts console itself, so a test that wants to see the probe's output
  // has to route console through the process stream the driver captures.
  const consoleToStdout = () => {
    const real = console.log;
    console.log = (...args: any[]) => process.stdout.write(args.map(String).join(" ") + "\n");
    return () => { console.log = real; };
  };

  it("spawns nothing, has no command line, and says what it is doing", async () => {
    const spawner = stubSpawn();
    const driver = new GuiDriver({ spawnImpl: spawner.spawnImpl });
    const ended = new Promise<any>((resolve) => driver.onEnd((_e, job) => resolve(job)));
    const restoreConsole = consoleToStdout();

    // An unknown chain is enough to pin the wiring: it refuses before any chain call,
    // so this test stays offline and the refusal comes from the probe's own code.
    const { job } = driver.probe("hot", { chain: "no-such-chain" }, ["0x228765a3c18065c923f23a0ccb6c7cefb3ea2223"]);
    const done = await ended;
    restoreConsole();

    expect(spawner.spawned.length).toBe(0); // nothing was launched
    expect(done.argv).toEqual([]); // and there is no command line to show
    expect(done.command).toBe("probing 0x228765a3c18065c923f23a0ccb6c7cefb3ea2223 on no-such-chain");
    const text = done.lines.map((l: any) => l.line).join("\n");
    expect(text).toMatch(/Unknown chain "no-such-chain"/);
    expect(text).toMatch(/Nothing was sent/); // never assume a chain
    expect(done.exitCode).toBe(2);
    expect(job.id).toBe(done.id);
  });

  it("gives the process its streams back when the probe ends", async () => {
    const driver = new GuiDriver({ spawnImpl: stubSpawn().spawnImpl });
    const ended = new Promise<any>((resolve) => driver.onEnd((_e, job) => resolve(job)));
    const restoreConsole = consoleToStdout();
    const { job } = driver.probe("hot", { chain: "no-such-chain" }, ["0x228765a3c18065c923f23a0ccb6c7cefb3ea2223"]);
    await ended;
    restoreConsole();

    const before = job.lines.length;
    process.stdout.write("a line written after the probe ended\n");
    expect(job.lines.length).toBe(before); // not captured: the patch was undone
  });
});
