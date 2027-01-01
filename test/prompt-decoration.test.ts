// The prompt layer owns the `  › …: ` decoration, so the question it is handed must
// be bare. Two call sites passed a string that already carried it, and a real
// terminal printed the marker twice:
//
//     ›   › ranks (e.g. 1,3,5 / 1-3 / all), blank = none: : 1
//
// (captured from a pty run of `--hot`, see docs/tui-flow.md §13). A pipe hid it,
// because a piped run never redraws the line the way a terminal does.
//
// The second half of this file covers the other half of the same trace: stdin that
// ends *between* two questions. The close handler used to act only when a waiter was
// already pending, so an answer stream that ran out during the work between questions
// left nothing behind — the next question set a waiter on a closed interface, and
// Node, its work done, exited 0. A run that stopped at "Enable replace-by-fee?"
// looked like a run that had finished.

import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const root = path.resolve(__dirname, "..");

/** Fresh copy of the prompt module, so one test's latched state cannot leak into the next. */
async function freshPrompt(): Promise<typeof import("../src/prompt")> {
  vi.resetModules();
  return await import("../src/prompt");
}

/** Put a fake stdin in front of the prompt layer; returns the function that undoes it. */
function useStdin(fake: NodeJS.ReadStream): () => void {
  const original = Object.getOwnPropertyDescriptor(process, "stdin")!;
  Object.defineProperty(process, "stdin", {
    value: fake,
    configurable: true,
    enumerable: original.enumerable,
    writable: true,
  });
  return () => Object.defineProperty(process, "stdin", original);
}

/** closedAbort's line goes through console.log, not the prompt's own write. */
function captureConsoleLog(): { text: () => string; stop: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args: any[]) => {
    lines.push(args.map(String).join(" "));
  });
  return { text: () => lines.join("\n"), stop: () => spy.mockRestore() };
}

function captureStdout(): { text: () => string; stop: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: any) => {
    chunks.push(String(chunk));
    return true;
  });
  return { text: () => chunks.join(""), stop: () => spy.mockRestore() };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  vi.restoreAllMocks();
});

describe("the prompt layer owns the decoration", () => {
  it("prints `  › …: ` exactly once for a bare question", async () => {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    cleanups.push(useStdin(stdin));
    const out = captureStdout();
    cleanups.push(out.stop);
    const p = await freshPrompt();

    const answer = p.askText("ranks (e.g. 1,3,5 / 1-3 / all), blank = none", "");
    stdin.write("1\n");
    expect(await answer).toBe("1");

    const text = out.text();
    expect(text).toContain("ranks (e.g. 1,3,5 / 1-3 / all), blank = none: ");
    // The defect in one assertion: the marker appeared twice, the colon twice.
    expect(text.split("›")).toHaveLength(2);
    expect(text).not.toContain(": :");
  });

  it("no call site hands askText/askYesNo/ask a question that already has the marker", () => {
    // A source guard rather than a runtime one: the defect was an argument, and every
    // prompt is handed a literal on one line, so this catches the whole class.
    const offenders: string[] = [];
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) return e.name === "app" ? [] : walk(p); // src/gui/app is assets
        return p.endsWith(".ts") ? [p] : [];
      });
    const call = /(?:^|[^\w.])ask(?:Text|YesNo|Number|Choice|Choices|Hidden)?\(\s*[`"']([^`"']*)/;
    for (const file of walk(path.join(root, "src"))) {
      fs.readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          const m = call.exec(line);
          if (m && m[1].includes("›")) {
            offenders.push(`${path.relative(root, file)}:${i + 1}  ${line.trim()}`);
          }
        });
    }
    expect(offenders).toEqual([]);
  });
});

describe("stdin that ends between two questions", () => {
  it("says so and leaves 130 instead of exiting 0 at the next question", async () => {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    cleanups.push(useStdin(stdin));
    const out = captureStdout();
    cleanups.push(out.stop);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const said = captureConsoleLog();
    cleanups.push(said.stop);
    const p = await freshPrompt();

    const first = p.askText("first answer", "");
    stdin.write("one\n");
    expect(await first).toBe("one");

    // The stream ends while no question is open — the shape of a piped answer file
    // running out during the RPC work between two asks.
    stdin.end();
    await new Promise((r) => setTimeout(r, 30));

    // Deliberately not awaited: the abort never resolves, which is the point — it must
    // not race finish() and surface as "the run died: uncaught exception".
    void p.askText("second answer", "");
    await new Promise((r) => setTimeout(r, 120));

    expect(said.text()).toContain("Input closed — aborting. Nothing was sent.");
    // finish() drains stdout before it exits, so the code arrives a beat later.
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(130), { timeout: 3000 });
  });

  it("aborts even when the stream had already ended before the first question", async () => {
    // No interface existed to hear the end, so readline never emits `close` for it.
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    cleanups.push(useStdin(stdin));
    const out = captureStdout();
    cleanups.push(out.stop);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const said = captureConsoleLog();
    cleanups.push(said.stop);
    const p = await freshPrompt();

    stdin.end();
    await new Promise((r) => setTimeout(r, 30));

    void p.askText("only answer", "");
    await new Promise((r) => setTimeout(r, 120));

    expect(said.text()).toContain("Input closed — aborting. Nothing was sent.");
    // finish() drains stdout before it exits, so the code arrives a beat later.
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(130), { timeout: 3000 });
  });

  it("still answers normally when the stream is alive", async () => {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    cleanups.push(useStdin(stdin));
    const out = captureStdout();
    cleanups.push(out.stop);
    const p = await freshPrompt();

    const first = p.askText("first answer", "");
    stdin.write("one\n");
    expect(await first).toBe("one");

    // …work between the questions, exactly where an ending used to land unnoticed…
    await new Promise((r) => setTimeout(r, 30));

    const second = p.askText("second answer", "");
    stdin.write("two\n");
    expect(await second).toBe("two");
  });
});
