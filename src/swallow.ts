// ── Swallowed errors, kept where they can be inspected ──────────────────────
//
// This codebase deliberately swallows a lot: a price getter that reverts, a
// site endpoint that will not answer, a metadata fetch that times out. Each of
// those is the right call — none of them should stop a mint — but an empty
// `catch {}` also throws away the ONE piece of information needed to explain a
// surprising report ("limits: unknown", "price: ?").
//
// `swallow(e, ctx)` records the error in a small ring buffer instead of dropping
// it. Nothing is printed by default: the buffer is inert unless `--debug` (or
// MINTER_DEBUG=1) asks for it, so normal output stays as quiet as before. When
// asked, the dump names the context, the message, and the code — enough to tell
// "the node does not support eth_call at that block" from "the getter reverted",
// which show up identically as a null in the report.
//
// Two rules:
//   * Recording never throws. A diagnostic that can crash a mint is worse than
//     no diagnostic.
//   * The buffer is bounded. A log scan can swallow thousands of errors and the
//     last couple of hundred are the ones that matter.

export interface SwallowedError {
  /** ms since epoch. */
  at: number;
  /** Where it happened: `doctor.ts:probeRpc`. */
  ctx: string;
  /** Error message, or a description of the non-Error value. */
  message: string;
  /** JSON-RPC / Node error code when there is one. */
  code: string | null;
  /** First line of the stack, when an Error was thrown. */
  where: string | null;
}

const DEFAULT_CAPACITY = 200;
let capacity = DEFAULT_CAPACITY;
let ring: SwallowedError[] = [];
let dropped = 0;
let logging = false;

/** Turn recording on for a whole process (`--debug`). */
export function enableSwallowLogging(on = true): void {
  logging = on;
}

export function swallowLoggingEnabled(): boolean {
  return logging;
}

/** Resize the ring (tests use a small one). Keeps the newest entries. */
export function setSwallowCapacity(n: number): void {
  if (!Number.isFinite(n) || n <= 0) return;
  capacity = Math.floor(n);
  if (ring.length > capacity) ring = ring.slice(-capacity);
}

function describe(e: unknown): { message: string; code: string | null; where: string | null } {
  try {
    if (e instanceof Error) {
      const code = (e as any).code;
      const stackLine = (e.stack ?? "").split("\n")[1]?.trim() ?? null;
      return {
        message: e.message || e.name,
        code: code == null ? null : String(code),
        where: stackLine,
      };
    }
    if (typeof e === "string") return { message: e, code: null, where: null };
    if (e && typeof e === "object") {
      const anyE = e as any;
      const message =
        typeof anyE.message === "string"
          ? anyE.message
          : typeof anyE.reason === "string"
            ? anyE.reason
            : JSON.stringify(e)?.slice(0, 200) ?? String(e);
      const code = anyE.code ?? anyE?.info?.error?.code ?? null;
      const data = anyE.data ?? anyE?.info?.error?.data;
      return {
        message: typeof data === "string" && data.length <= 200 ? `${message} (data: ${data})` : message,
        code: code == null ? null : String(code),
        where: null,
      };
    }
    return { message: String(e), code: null, where: null };
  } catch {
    // Describing the error must never raise a second one.
    return { message: "unprintable error", code: null, where: null };
  }
}

/**
 * Record a caught error and continue.
 *
 * Returns null so it can be used as the whole body of a catch block:
 *   `} catch (e) { return swallow(e, "price.ts:read"); }`
 */
export function swallow(e: unknown, ctx: string): null {
  try {
    const entry: SwallowedError = { at: Date.now(), ctx, ...describe(e) };
    ring.push(entry);
    if (ring.length > capacity) {
      ring.shift();
      dropped++;
    }
    if (logging) {
      process.stderr.write(`[debug] swallowed ${ctx}: ${entry.message}\n`);
    }
  } catch {
    // Never let diagnostics break the caller.
  }
  return null;
}

/** Swallow and substitute a fallback value in one expression. */
export function swallowWith<T>(e: unknown, ctx: string, fallback: T): T {
  swallow(e, ctx);
  return fallback;
}

/** Newest-last snapshot of what has been swallowed. */
export function recentSwallows(): SwallowedError[] {
  return ring.slice();
}

export function swallowedCount(): number {
  return ring.length + dropped;
}

/** Entries evicted by the ring, so a dump never implies "this is everything". */
export function droppedSwallows(): number {
  return dropped;
}

export function resetSwallows(): void {
  ring = [];
  dropped = 0;
}

/**
 * Human-readable dump for `--debug`.
 *
 * Identical (context, message) pairs are collapsed with a count and the stack
 * line is dropped: a scan that swallows one revert 300 times must read as one
 * line saying `300×`, not 300 lines that bury the other twelve failures.
 * Empty string when nothing was swallowed.
 */
export function formatSwallowed(opts: { limit?: number; stack?: boolean } = {}): string {
  if (!ring.length) return "";
  const limit = opts.limit ?? 60;
  const shown = ring.slice(-limit);
  const groups: Array<{ at: number; ctx: string; message: string; code: string | null; where: string | null; count: number }> = [];
  const index = new Map<string, number>();
  for (const s of shown) {
    const key = `${s.ctx}\u0000${s.message}\u0000${s.code ?? ""}`;
    const at = index.get(key);
    if (at != null) {
      groups[at].count++;
      continue;
    }
    index.set(key, groups.length);
    groups.push({ at: s.at, ctx: s.ctx, message: s.message, code: s.code, where: s.where, count: 1 });
  }
  const total = swallowedCount();
  const lines = [
    `swallowed errors (${groups.length} distinct, ${shown.length} of ${total} recorded${
      dropped ? `, ${dropped} evicted` : ""
    }):`,
  ];
  for (const g of groups) {
    const time = new Date(g.at).toISOString().slice(11, 19);
    const msg = g.message.length > 160 ? `${g.message.slice(0, 160)}…` : g.message;
    lines.push(
      `  ${time} ${g.ctx}: ${msg}${g.code ? ` [code ${g.code}]` : ""}${g.count > 1 ? ` (${g.count}×)` : ""}`
    );
    if (opts.stack && g.where) lines.push(`      ${g.where}`);
  }
  return lines.join("\n");
}
