// ── The desktop app's driver ─────────────────────────────────────────────────
//
// Everything the window can do lives here, with no Electron import in sight, so
// the whole thing is testable without a display: the window is a view over this
// class and nothing else.
//
// Same rule as the shell menu: it drives the CLI. `buildArgv` turns a form into a
// command line, the child is the real `dist/index.js`, and the app inherits every
// refusal the CLI already makes (--max-price, the contract screen, unknown ≠ zero,
// the auth-gate scan). No mint logic is re-implemented behind the buttons.

import { spawn as nodeSpawn } from "node:child_process";
import { CLI_ENTRY } from "./paths";
import { randomBytes } from "node:crypto";
import { ACTIONS, actionById, actionsWithFlags, buildArgv, type GuiAction } from "../actions";
import { checkWalletPassphrase, type WalletPassCheck } from "../wallet-check";
import { loadKeysFromFile, readWalletFilePath } from "../../wallet-file";
import { Wallet } from "ethers";
import { WALLET_LOCKED_EXIT } from "../../wallet-gate";
import { buildCommit, buildStamp, buildVersion } from "../../build-identity";
import { probePickedContracts } from "../../hot-cli";

export interface JobLine {
  stream: "out" | "err";
  line: string;
}

export interface Job {
  id: string;
  actionId: string;
  label: string;
  argv: string[];
  /**
   * What to print for this run when there is no command line to print.
   *
   * A pick is not a command: the window imports the probe and calls it, so the console
   * says `probing 0x… on xlayer` rather than inventing an argv (docs/tui-flow.md §16).
   */
  command?: string;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  lines: JobLine[];
  /** Lines dropped from the front of the buffer, counted out loud, never silently. */
  dropped: number;
  /** True when the child was handed WALLETS_PASSPHRASE (the value is never exposed). */
  walletUnlocked: boolean;
  /**
   * True when the window asked the child to stop.
   *
   * A stopped child now exits 143 (SIGTERM) rather than dying with no code, because
   * the CLI finishes its run log before leaving — see src/signals.ts. Without this
   * flag the window would read that as `exit 143` and report a failure for the one
   * exit the operator asked for.
   */
  stopRequested: boolean;
  /**
   * The child stopped because it needed a key and the wallet was locked (exit 3).
   *
   * Not a failure of the run: the screening output stands, nothing was signed, and
   * the next step is the passphrase — which the window asks for here, after the
   * run, because the child has no stdin to answer on and never did.
   */
  walletLocked: boolean;
  warnings: string[];
}

export interface ChildHandle {
  stop: () => void;
}

export type SpawnFn = (
  argv: string[],
  env: Record<string, string | undefined>,
  onLine: (stream: "out" | "err", line: string) => void,
  onExit: (code: number | null) => void
) => ChildHandle;

export interface DriverOptions {
  execPath?: string;
  /**
   * Set ELECTRON_RUN_AS_NODE=1 on the child. Inside the app, `process.execPath` is
   * the Electron binary, so without this every run would boot a second copy of
   * Electron with the CLI as its "app" — slower, and it never exits cleanly.
   */
  runAsNode?: boolean;
  scriptPath?: string;
  spawnImpl?: SpawnFn;
  maxLines?: number;
  maxJobs?: number;
  verifyPassphrase?: (pass: string) => WalletPassCheck;
}

export interface UnlockResult {
  held: boolean;
  note: string;
  wallet: WalletPassCheck | null;
}

type Listener = (event: "line", job: Job, line: JobLine) => void;
type EndListener = (event: "end", job: Job) => void;

/**
 * stdin is deliberately closed: the window has no terminal to inherit, and a child
 * that inherits one would steal keystrokes from the page. The cost is that a child
 * prompt can never be answered — so no child is allowed to reach one. Wallet
 * loaders ask `promptsAvailable()` first, and a run that needs a key exits with
 * WALLET_LOCKED_EXIT so the window can ask for the passphrase itself, after the
 * run (see src/wallet-gate.ts and src/prompt.ts).
 */
const defaultSpawn: SpawnFn = (argv, env, onLine, onExit) => {
  const child = nodeSpawn(argv[0], argv.slice(1), {
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pump = (stream: "out" | "err") => (buf: Buffer) => {
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      if (line.trim() !== "") onLine(stream, line);
    }
  };
  child.stdout?.on("data", pump("out"));
  child.stderr?.on("data", pump("err"));
  child.on("error", (e) => {
    onLine("err", `could not start the CLI: ${e.message}`);
    onExit(null);
  });
  child.on("exit", (code) => onExit(code));
  return {
    stop: () => {
      try {
        child.kill("SIGTERM");
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        }, 3000);
        if (typeof t.unref === "function") t.unref();
      } catch {
        /* already gone */
      }
    },
  };
};

/** Quote a token for display, so the preview can be pasted into a shell. */
export function shellQuote(token: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(token) ? token : `'${token.replace(/'/g, `'\\''`)}'`;
}

/**
 * Append `--events json` for actions that support it.
 *
 * Done here, once, so the argv the window shows is the argv the child gets — the
 * preview and the run must never disagree about what is about to happen.
 */
function withEvents(action: GuiAction, argv: string[]): string[] {
  if (!action.events) return argv;
  if (argv.includes("--events")) return argv;
  return [...argv, "--events", "json"];
}

export class GuiDriver {
  private readonly execPath: string;
  private readonly runAsNode: boolean;
  private readonly scriptPath: string;
  private readonly spawnImpl: SpawnFn;
  private readonly maxLines: number;
  private readonly maxJobs: number;
  private readonly verifyPassphrase: (pass: string) => WalletPassCheck;

  private jobs: Job[] = [];
  private children = new Map<string, ChildHandle>();
  private lineListeners: Listener[] = [];
  private endListeners: EndListener[] = [];

  /** Held in this process's memory only — never argv, never disk, never a log. */
  private walletPassphrase: string | null = null;
  private walletReport: WalletPassCheck | null = null;

  constructor(opts: DriverOptions = {}) {
    this.execPath = opts.execPath ?? process.execPath;
    this.runAsNode = opts.runAsNode ?? Boolean((process.versions as Record<string, string | undefined>).electron);
    // A default that is right when nobody passes one: `dist/gui/app/driver.js` →
    // two levels up → `dist/index.js`. The Electron window and the browser server
    // both pass it explicitly; this keeps a third caller honest too.
    this.scriptPath = opts.scriptPath ?? CLI_ENTRY;
    this.spawnImpl = opts.spawnImpl ?? defaultSpawn;
    this.maxLines = opts.maxLines ?? 6000;
    this.maxJobs = opts.maxJobs ?? 50;
    this.verifyPassphrase = opts.verifyPassphrase ?? ((pass: string) => checkWalletPassphrase(pass));
  }

  // ── registry ───────────────────────────────────────────────────────────────

  /**
   * Which build is answering. The window prints this in its strip, because "did my
   * update land?" is unanswerable from a version number that only moves at releases —
   * a pull plus a rebuild leaves it identical, so the window looked unchanged even
   * when it was not.
   */
  identity(): { version: string; commit: string; stamp: string; cliPath: string } {
    const version = buildVersion();
    const commit = buildCommit();
    return { version, commit, stamp: buildStamp({ version, commit }), cliPath: this.scriptPath };
  }

  listActions(): GuiAction[] {
    // With their subcommand flags attached: the renderer's argv preview reads the
    // flag from the action instead of keeping a second copy of the table.
    return actionsWithFlags();
  }

  action(id: string): GuiAction | undefined {
    return actionById(id);
  }

  /** The command a set of form values would run, without running it. */
  preview(actionId: string, values: Record<string, unknown>): { argv: string[]; warnings: string[] } {
    const action = actionById(actionId);
    if (!action) throw new Error(`unknown action: ${actionId}`);
    const built = buildArgv(action, values);
    return { ...built, argv: withEvents(action, built.argv) };
  }

  // ── wallet ─────────────────────────────────────────────────────────────────

  /**
   * Verify the passphrase against the wallet file before holding it.
   *
   * "Held" is not "works": a typo, or an unlock on a machine with no wallet file,
   * must say so here rather than fail inside a child later.
   */
  unlock(passphrase: string): UnlockResult {
    if (typeof passphrase !== "string" || !passphrase) {
      return { held: false, note: "the passphrase was empty", wallet: null };
    }
    let check: WalletPassCheck;
    try {
      check = this.verifyPassphrase(passphrase);
    } catch (e: any) {
      this.walletReport = null;
      return { held: false, note: e?.message ?? "could not read the wallet file", wallet: null };
    }
    this.walletReport = check;
    if (!check.usable) {
      this.walletPassphrase = null;
      return { held: false, note: check.note, wallet: check };
    }
    this.walletPassphrase = passphrase;
    return { held: true, note: check.note, wallet: check };
  }

  forget(): void {
    this.walletPassphrase = null;
    this.walletReport = null;
  }

  hasWalletPassphrase(): boolean {
    return !!this.walletPassphrase;
  }

  walletState(): { held: boolean; wallet: WalletPassCheck | null } {
    return { held: !!this.walletPassphrase, wallet: this.walletReport };
  }

  /**
   * The addresses the CLI would use, and nothing else.
   *
   * Derived here so the window can price a run without a child, and so a
   * private key never crosses IPC — the whole point of keeping the passphrase in
   * this process. `status` mirrors `loadKeysFromFile`, because "no addresses"
   * has three meanings (no file, locked, malformed) and the window must not
   * print the same sentence for all of them.
   */
  walletAddresses(): { addresses: string[]; status: string; detail?: string } {
    const filePath = process.env.WALLETS_FILE || "wallets.json";
    const text = readWalletFilePath(filePath);
    if (text == null) return { addresses: [], status: "absent", detail: `no wallet file at ${filePath}` };
    const loaded = loadKeysFromFile(filePath, text, this.walletPassphrase);
    if (!loaded.keys.length) {
      return { addresses: [], status: loaded.status, ...(loaded.detail ? { detail: loaded.detail } : {}) };
    }
    const addresses: string[] = [];
    const seen = new Set<string>();
    for (const key of loaded.keys) {
      try {
        const address = new Wallet(key).address;
        if (seen.has(address)) continue;
        seen.add(address);
        addresses.push(address);
      } catch {
        /* a malformed key is not an address; it is already reported by status */
      }
    }
    return { addresses, status: loaded.status, ...(loaded.detail ? { detail: loaded.detail } : {}) };
  }

  /** Tests only: skip the file check and hold a passphrase directly. */
  _holdPassphraseForTest(pass: string | null): void {
    this.walletPassphrase = pass;
  }

  // ── jobs ───────────────────────────────────────────────────────────────────

  onLine(fn: Listener): void {
    this.lineListeners.push(fn);
  }

  onEnd(fn: EndListener): void {
    this.endListeners.push(fn);
  }

  start(actionId: string, values: Record<string, unknown>): { job: Job; warnings: string[] } {
    const action = actionById(actionId);
    if (!action) throw new Error(`unknown action: ${actionId}`);

    const built = buildArgv(action, values);
    const argv = withEvents(action, built.argv);
    const warnings = built.warnings;
    const id = randomBytes(6).toString("hex");
    const job: Job = {
      id,
      actionId: action.id,
      label: action.label,
      argv,
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      lines: [],
      dropped: 0,
      walletUnlocked: !!(action.needsWalletPass && this.walletPassphrase),
      walletLocked: false,
      stopRequested: false,
      warnings,
    };
    this.jobs.unshift(job);
    if (this.jobs.length > this.maxJobs) this.jobs.pop();

    // Say it in the strip under the form, before the run: a run that needs the
    // wallet and has no passphrase held will do all its reading and then stop at
    // the gate. That is the designed order, and the readout says so in advance.
    if (action.needsWalletPass && !this.walletPassphrase) {
      job.warnings.push(
        "No wallet passphrase is held: this run will do its reading first and stop where it needs a key, then ask for the passphrase here."
      );
    }

    const env: Record<string, string | undefined> = { ...process.env };
    if (action.needsWalletPass && this.walletPassphrase) env.WALLETS_PASSPHRASE = this.walletPassphrase;
    else delete env.WALLETS_PASSPHRASE;
    // The app's console parses ANSI, but chalk turns colour off when stdout is a
    // pipe. Ask for it explicitly so the log looks like the terminal's.
    env.FORCE_COLOR = "1";
    // This run is driven by the window, which is the menu. The CLI uses it to tell
    // "ranked, now pick" (exit 0, with a line saying so) from the headless case that
    // really has nobody to ask. An environment mark rather than a flag: a flag would
    // be one more thing in the operator's way on the command line.
    env.MINTER_GUI_DRIVEN = "1";
    if (this.runAsNode) env.ELECTRON_RUN_AS_NODE = "1";
    else delete env.ELECTRON_RUN_AS_NODE;

    const handle = this.spawnImpl(
      [this.execPath, this.scriptPath, ...argv],
      env,
      (stream, line) => {
        const entry: JobLine = { stream, line };
        job.lines.push(entry);
        if (job.lines.length > this.maxLines) {
          job.lines.shift();
          job.dropped++;
        }
        for (const fn of this.lineListeners) fn("line", job, entry);
      },
      (code) => {
        job.exitCode = code;
        job.walletLocked = code === WALLET_LOCKED_EXIT;
        job.endedAt = Date.now();
        this.children.delete(id);
        for (const fn of this.endListeners) fn("end", job);
      }
    );
    this.children.set(id, handle);
    return { job, warnings };
  }

  /**
   * Probe the picked contracts — in this process, by import, with no child and no argv.
   *
   * A report ends with rows; a tick chooses among them. Running the command that
   * produced the rows again is a scan nobody asked for, and a table the operator has
   * already read. A terminal does not do that either: after a report it continues into
   * the probe, in the process that already ran. The window cannot continue that
   * process, so it calls the same function — `probePickedContracts`, which is
   * `--hot`'s own post-report step (drop cap for the sending wallet, `probeHotLimit`,
   * the generic mint builder's screen, the simulation).
   *
   * Everything a child supplied still holds: the job is the same shape, its lines
   * stream through the same listeners, it ends with a code, and the wallet locked case
   * still reports exit 3 so the window can offer the passphrase.
   */
  probe(
    actionId: string,
    values: Record<string, unknown>,
    addresses: string[]
  ): { job: Job; warnings: string[] } {
    const action = actionById(actionId);
    if (!action) throw new Error(`unknown action: ${actionId}`);
    const picks = (addresses || []).map((a) => String(a).trim()).filter(Boolean);
    const chainKey = String(values.chain ?? "").trim();
    const warnings: string[] = [];
    if (!picks.length) warnings.push("Nothing was picked: no contract was probed.");
    if (action.needsWalletPass && !this.walletPassphrase) {
      warnings.push(
        "No wallet passphrase is held: the probe will stop where it needs a key, and the window will ask for it here."
      );
    }
    const id = randomBytes(6).toString("hex");
    const job: Job = {
      id,
      actionId: action.id,
      label: action.label,
      argv: [],
      command: `probing ${picks.join(", ")} on ${chainKey}`,
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      lines: [],
      dropped: 0,
      walletUnlocked: !!(action.needsWalletPass && this.walletPassphrase),
      walletLocked: false,
      stopRequested: false,
      warnings,
    };
    this.jobs.unshift(job);
    if (this.jobs.length > this.maxJobs) this.jobs.pop();

    const push = (stream: "out" | "err", line: string) => {
      const entry: JobLine = { stream, line };
      job.lines.push(entry);
      if (job.lines.length > this.maxLines) {
        job.lines.shift();
        job.dropped++;
      }
      for (const fn of this.lineListeners) fn("line", job, entry);
    };
    const control = { stopped: false };
    this.children.set(id, { stop: () => { control.stopped = true; } });

    // The probe prints through the same channels a child's stdout does, so its output
    // has to end up in the job rather than in the app's own console.
    const restore = captureStdio((stream, line) => push(stream, line));
    const priorPass = process.env.WALLETS_PASSPHRASE;
    if (action.needsWalletPass && this.walletPassphrase) process.env.WALLETS_PASSPHRASE = this.walletPassphrase;
    else delete process.env.WALLETS_PASSPHRASE;
    process.env.FORCE_COLOR = "1";

    void (async () => {
      let code = 2;
      try {
        const result = await probePickedContracts({
          addresses: picks,
          chain: chainKey,
          rpc: String(values.rpc ?? "")
            .split(/[\s,]+/)
            .filter(Boolean),
          wallets: values.wallets === undefined || values.wallets === "" ? null : String(values.wallets),
          newHours:
            values.newHours === undefined || values.newHours === "" ? null : Number(values.newHours),
          rbf: !!values.rbf,
          yes: !!values.yes,
          stop: () => control.stopped,
        });
        code = result.code;
      } catch (e: any) {
        push("err", `❌ the probe failed: ${e?.message ?? e}`);
        code = 2;
      } finally {
        restore();
        if (priorPass === undefined) delete process.env.WALLETS_PASSPHRASE;
        else process.env.WALLETS_PASSPHRASE = priorPass;
        job.exitCode = code;
        job.walletLocked = code === WALLET_LOCKED_EXIT;
        job.endedAt = Date.now();
        this.children.delete(id);
        for (const fn of this.endListeners) fn("end", job);
      }
    })();

    return { job, warnings };
  }

  stop(jobId: string): boolean {
    const handle = this.children.get(jobId);
    if (!handle) return false;
    // Marked before the kill: the exit can arrive before this function returns.
    const job = this.jobs.find((j) => j.id === jobId);
    if (job) job.stopRequested = true;
    handle.stop();
    return true;
  }

  /** Jobs without their line buffers, for the history list. */
  listJobs(): Omit<Job, "lines">[] {
    return this.jobs.map(({ lines, ...rest }) => ({ ...rest, lineCount: lines.length }) as any);
  }

  job(id: string): Job | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  running(): number {
    return this.children.size;
  }
}

/** The argv a human would type, for the preview line. */
export function displayCommand(argv: string[]): string {
  return ["minter", ...argv.map(shellQuote)].join(" ");
}

/**
 * Route `console.log`/`console.error` (and anything else writing to the process
 * streams) into a line callback, and give back the undo.
 *
 * The probe is CLI code: it prints with `console.log` and expects a terminal. In the
 * window there is no terminal to print to — the Output pane is the terminal — so the
 * lines are captured where they are written and pushed into the job.
 */
export function captureStdio(onLine: (stream: "out" | "err", line: string) => void): () => void {
  const savedOut = process.stdout.write.bind(process.stdout);
  const savedErr = process.stderr.write.bind(process.stderr);
  const buffer = { out: "", err: "" };
  const wrap = (stream: "out" | "err", saved: typeof savedOut) =>
    ((chunk: any, encoding?: any, cb?: any) => {
      buffer[stream] += String(chunk);
      const parts = buffer[stream].split("\n");
      buffer[stream] = parts.pop() ?? "";
      for (const line of parts) onLine(stream, line);
      // The callback shape of write() still has to be honoured by whoever called it.
      const done = typeof encoding === "function" ? encoding : cb;
      if (typeof done === "function") done();
      return true;
    }) as typeof savedOut;
  (process.stdout as any).write = wrap("out", savedOut);
  (process.stderr as any).write = wrap("err", savedErr);
  return () => {
    // Anything written without a trailing newline is still a line.
    if (buffer.out) onLine("out", buffer.out);
    if (buffer.err) onLine("err", buffer.err);
    buffer.out = "";
    buffer.err = "";
    (process.stdout as any).write = savedOut;
    (process.stderr as any).write = savedErr;
  };
}
