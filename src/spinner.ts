// ── The spinner a signal has to be able to stop ─────────────────────────────
//
// `ora` hides the cursor while it runs. If a run is interrupted (Ctrl-C, the
// window's Stop) while a countdown spinner is live, the process dies before
// `stop()` and the operator's cursor never comes back — a terminal that looks
// broken long after minter exited.
//
// So spinners register themselves here, and the signal handler in `signals.ts`
// stops whatever is still running before it exits.

import type { Ora } from "ora";

let active: Ora | null = null;

/** Register the spinner that is running now. */
export function trackSpinner(spinner: Ora): void {
  active = spinner;
}

/** Stop whatever is running, if anything. Safe to call twice. */
export function stopTrackedSpinners(): void {
  const spinner = active;
  active = null;
  try {
    spinner?.stop();
  } catch {
    // A spinner that cannot stop is not worth failing an exit over.
  }
}
