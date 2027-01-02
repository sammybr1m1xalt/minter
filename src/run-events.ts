// ── A run's state, as data ───────────────────────────────────────────────────
//
// The window used to have one way to show a run: text. That is fine for a
// command with eight lines and useless for a fleet — twenty wallets each moving
// solve → simulate → send → confirm, interleaved, is a wall nobody can read at
// a glance.
//
// So the CLI can describe itself: `--events json` writes one JSON object per
// line on stdout, and human-readable text goes to stderr instead. The window
// keeps the text in its console and renders the events as a live table.
//
// The schema is deliberately small and flat. Anything the window needs to draw
// a row is one object; anything it does not need is not invented here.
//
// WHY NOT PARSE THE HUMAN LINES? Because that couples the UI to prose. Every
// rewording of a log line would silently break the panel, and the failure mode
// is a blank screen that looks like the run died. A field is a promise; a
// sentence is not.

export type RunEventType =
  | "run-start"
  | "wallet"
  | "note"
  | "voucher-refused"
  | "mint"
  | "wallet-end"
  | "run-end";

export interface RunStartEvent {
  t: "run-start";
  at: number;
  /** The action id, so the window can label the panel. */
  action: string;
  wallets: Array<{ address: string; goal: number }>;
  parallel: number;
  budgetMs?: number;
  dryRun?: boolean;
}

export interface WalletStateEvent {
  t: "wallet";
  at: number;
  wallet: string;
  state: string;
  minted: number;
  goal: number;
}

export interface WalletNoteEvent {
  t: "note";
  at: number;
  wallet: string;
  line: string;
}

export interface VoucherRefusedEvent {
  t: "voucher-refused";
  at: number;
  wallet: string;
  reason: string;
}

export interface MintEvent {
  t: "mint";
  at: number;
  wallet: string;
  tokenId: string | null;
  block: number | null;
  hash: string;
  minted: number;
  goal: number;
}

export interface WalletEndEvent {
  t: "wallet-end";
  at: number;
  wallet: string;
  state: string;
  minted: number;
  goal: number;
  reason?: string;
}

export interface RunEndEvent {
  t: "run-end";
  at: number;
  minted: number;
  sends: number;
  refused: number;
  stopped: string;
  elapsedMs: number;
  /**
   * How many wallets took part.
   *
   * Sent so a run can be read after the window that watched it is gone: "1 mint from
   * 1/2 wallets" is the whole story, and a ledger with only the mint count cannot
   * say whether the fleet was too small or the drop was sold out.
   */
  wallets?: number;
}

export type RunEvent =
  | RunStartEvent
  | WalletStateEvent
  | WalletNoteEvent
  | VoucherRefusedEvent
  | MintEvent
  | WalletEndEvent
  | RunEndEvent;

export const RUN_EVENT_TYPES: readonly RunEventType[] = [
  "run-start",
  "wallet",
  "note",
  "voucher-refused",
  "mint",
  "wallet-end",
  "run-end",
];

/**
 * Parse one line, or return null.
 *
 * Deliberately strict: a line must be a single JSON object with a known `t`.
 * A run that prints a table line starting with `{` must not become a fake event,
 * and an unknown future type must be ignored rather than half-rendered.
 */
export function parseRunEvent(line: string): RunEvent | null {
  const text = String(line ?? "").trim();
  if (!text.startsWith("{") || text.length > 8192) return null;
  let value: any;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.t !== "string" || !RUN_EVENT_TYPES.includes(value.t as RunEventType)) return null;
  return value as RunEvent;
}

/** One line per event, newline-terminated, with no colour codes anywhere near it. */
export function serializeRunEvent(event: RunEvent): string {
  return JSON.stringify(event);
}

export interface EventSink {
  emit(event: RunEvent): void;
}

/**
 * Write events to a sink (stdout in the CLI).
 *
 * A sink must never be able to take a run down: a closed pipe, a window that
 * went away mid-run, a serialisation failure — none of those should stop a
 * wallet from minting. Failures are swallowed and forgotten.
 */
export function createEventSink(
  write: (line: string) => void,
  now: () => number = Date.now
): EventSink & { emitPartial(event: Omit<RunEvent, "at"> & { at?: number }): void } {
  return {
    emit(event: RunEvent) {
      try {
        write(serializeRunEvent(event));
      } catch {
        /* the run matters more than its description */
      }
    },
    emitPartial(event: Omit<RunEvent, "at"> & { at?: number }) {
      try {
        write(serializeRunEvent({ ...event, at: event.at ?? now() } as RunEvent));
      } catch {
        /* same */
      }
    },
  };
}
