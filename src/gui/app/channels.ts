// ── One channel table, three transports ─────────────────────────────────────
//
// The window can reach the driver over Electron's IPC, over HTTP, or over WebKit's
// script-message channel. Those are transports; *what* each channel does is this file,
// and it is deliberately the only copy: `registerIpc` in main.ts, `handleChannel` over
// HTTP and the GTK message handler all have to answer the same shapes, or the renderer
// renders one and breaks on another.
//
// Which failures are values (`{ ok: false, error }`) rather than exceptions is part of
// the contract: the renderer shows those two differently.

import type { GuiDriver } from "./driver";

export function handleChannel(d: GuiDriver, channel: string, args: unknown[]): unknown {
  switch (channel) {
    case "app:identity":
      return d.identity();
    case "actions:list":
      return d.listActions();
    case "actions:preview":
      return { ok: true, ...d.preview(String(args[0]), (args[1] ?? {}) as Record<string, unknown>) };
    case "wallet:unlock":
      return d.unlock(String(args[0] ?? ""));
    case "wallet:forget":
      d.forget();
      return { held: false };
    case "wallet:state":
      return d.walletState();
    case "run:start": {
      const { job, warnings } = d.start(String(args[0]), (args[1] ?? {}) as Record<string, unknown>);
      return { ok: true, jobId: job.id, argv: job.argv, warnings };
    }
    case "run:probe": {
      // A pick is not a command: the driver imports the probe and runs it here.
      const { job, warnings } = d.probe(
        String(args[0]),
        (args[1] ?? {}) as Record<string, unknown>,
        (args[2] ?? []) as string[]
      );
      return { ok: true, jobId: job.id, argv: job.argv, command: job.command, warnings };
    }
    case "run:stop":
      return d.stop(String(args[0]));
    case "jobs:list":
      return d.listJobs();
    case "jobs:replay": {
      const job = d.job(String(args[0]));
      return job ? { lines: job.lines, exitCode: job.exitCode } : null;
    }
    default:
      throw new Error(`unknown channel: ${channel}`);
  }
}

