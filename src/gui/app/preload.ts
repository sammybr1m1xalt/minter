// The entire surface the window has. Everything below is a thin, shape-checked
// call into the main process; there is no Node, no fs, no child_process and no
// network in the renderer's world.
//
// Note what is NOT here: no way to read the wallet passphrase back, no way to run
// an arbitrary command line, and no way to reach argv other than through the
// action registry — the window cannot invent a flag the CLI does not have.
//
// This file is TypeScript rather than plain JavaScript on purpose: tsc only emits
// what it compiles, so a hand-written preload.js would be missing from dist/ and
// the window would start with no bridge at all.

import { contextBridge, ipcRenderer } from "electron";

type Line = { stream: "out" | "err"; line: string };
type Unsubscribe = () => void;

export interface MinterBridge {
  /** Version and commit of the build behind the window. */
  identity: () => Promise<{ version: string; commit: string; stamp: string; cliPath: string }>;
  listActions: () => Promise<unknown[]>;
  preview: (actionId: string, values: Record<string, unknown>) => Promise<unknown>;
  unlock: (passphrase: string) => Promise<unknown>;
  forget: () => Promise<unknown>;
  walletState: () => Promise<unknown>;
  run: (actionId: string, values: Record<string, unknown>) => Promise<unknown>;
  /**
   * Probe the picked contracts without running a command.
   *
   * No argv, because nothing is spawned: the main process imports `--hot`'s own
   * post-report probe and calls it on the addresses that were ticked.
   */
  probe: (actionId: string, values: Record<string, unknown>, addresses: string[]) => Promise<unknown>;
  stop: (jobId: string) => Promise<boolean>;
  /**
   * Price a run before it starts: balances, fee data, supply, and whether each
   * selected wallet can pay for its own mint. Addresses only — a private key
   * never crosses this bridge.
   */
  preflight: (actionId: string, values: Record<string, unknown>) => Promise<unknown>;
  /**
   * The last N finished runs, newest first, read from the local ledger.
   *
   * Addresses, argv and counts only: the ledger records what a run did, never what
   * it was signed with.
   */
  runsHistory: (limit?: number) => Promise<unknown[]>;
  listJobs: () => Promise<unknown[]>;
  replay: (jobId: string) => Promise<unknown>;
  onLine: (cb: (payload: { jobId: string } & Line) => void) => Unsubscribe;
  onEnd: (
    cb: (payload: { jobId: string; exitCode: number | null; endedAt: number; walletLocked?: boolean; stopRequested?: boolean }) => void
  ) => Unsubscribe;
}

const bridge: MinterBridge = {
  identity: () => ipcRenderer.invoke("app:identity"),
  listActions: () => ipcRenderer.invoke("actions:list"),
  preview: (actionId, values) => ipcRenderer.invoke("actions:preview", actionId, values),

  unlock: (passphrase) => ipcRenderer.invoke("wallet:unlock", passphrase),
  forget: () => ipcRenderer.invoke("wallet:forget"),
  walletState: () => ipcRenderer.invoke("wallet:state"),

  run: (actionId, values) => ipcRenderer.invoke("run:start", actionId, values),
  probe: (actionId, values, addresses) => ipcRenderer.invoke("run:probe", actionId, values, addresses),
  stop: (jobId) => ipcRenderer.invoke("run:stop", jobId),
  preflight: (actionId, values) => ipcRenderer.invoke("preflight", actionId, values),
  runsHistory: (limit) => ipcRenderer.invoke("runs:history", limit),
  listJobs: () => ipcRenderer.invoke("jobs:list"),
  replay: (jobId) => ipcRenderer.invoke("jobs:replay", jobId),

  onLine: (cb) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload as { jobId: string } & Line);
    ipcRenderer.on("job:line", handler);
    return () => ipcRenderer.removeListener("job:line", handler);
  },
  onEnd: (cb) => {
    const handler = (_e: unknown, payload: unknown) =>
      cb(payload as { jobId: string; exitCode: number | null; endedAt: number; walletLocked?: boolean; stopRequested?: boolean });
    ipcRenderer.on("job:end", handler);
    return () => ipcRenderer.removeListener("job:end", handler);
  },
};

contextBridge.exposeInMainWorld("minter", bridge);
