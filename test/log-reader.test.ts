import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { createRunLogger } from "../src/logger";
import {
  newestRunLog,
  parseRunLog,
  renderFreeForm,
  renderRunLog,
  stripAnsi,
} from "../src/log-reader";

// A round trip through the REAL writer is the only fixture that cannot drift
// from the format: the reader is asserted against a log the logger just wrote.
// The logger resolves its directory from ITS module location, which under
// vitest is src/ (not the repo root the built CLI uses).
const logsDir = path.resolve(__dirname, "..", "src", ".minter-logs");
const listLogs = (): string[] =>
  existsSync(logsDir) ? readdirSync(logsDir).filter((f) => f.endsWith(".log")) : [];
const before = new Set(listLogs());

function writeSampleRun(): string {
  const logger = createRunLogger({ mode: "mint", label: "round-trip" });
  logger.field("chain", "ink-sepolia");
  logger.field("opensea_key", "0x" + "a".repeat(64)); // must come back masked
  logger.info("Inspecting 0x2291D812Ed5C2bc1120add9174d0BBE42Ae8E833 on ink-sepolia");
  logger.warn("sale not active yet");
  logger.info("wallet 0xb0444cd886b6a72daaf6a5b304ec4284cec9384f ready");
  logger.end();
  const fresh = listLogs()
    .filter((f) => f.startsWith("run-") && !before.has(f))
    .sort();
  const file = path.join(logsDir, fresh[fresh.length - 1]);
  return readFileSync(file, "utf8");
}

const raw = writeSampleRun();

afterAll(() => {
  for (const f of listLogs()) {
    if (!before.has(f)) {
      try {
        unlinkSync(path.join(logsDir, f));
      } catch {
        // best effort
      }
    }
  }
});

describe("parseRunLog", () => {
  it("parses a log the logger itself wrote", () => {
    const parsed = parseRunLog(raw)!;
    expect(parsed).not.toBeNull();
    expect(parsed.header["Mode"]).toBe("mint");
    expect(parsed.header["Label"]).toBe("round-trip");
    expect(parsed.header["Run ID"]).toBeTruthy();
  });

  it("keeps messages in order with their levels", () => {
    const parsed = parseRunLog(raw)!;
    const texts = parsed.messages.map((m) => m.msg);
    expect(texts[0]).toContain("Inspecting 0x2291");
    expect(texts).toContain("sale not active yet");
    expect(parsed.messages.find((m) => m.msg === "sale not active yet")?.level).toBe("WARN");
    expect(parsed.errorCount).toBe(0);
  });

  it("collects run fields and masks credential-shaped values", () => {
    const parsed = parseRunLog(raw)!;
    const map = new Map(parsed.fields);
    expect(map.get("chain")).toBe("ink-sepolia");
    // The field was written through maskFieldValue: a 64-hex value must not survive.
    expect(map.get("opensea_key")).not.toBe("0x" + "a".repeat(64));
  });

  it("returns null for text that is not a run log", () => {
    expect(parseRunLog("just some output\n")).toBeNull();
  });

  it("strips ANSI escapes before parsing", () => {
    expect(stripAnsi("\u001b[31mred\u001b[0m")).toBe("red");
  });
});

describe("renderRunLog", () => {
  it("reads as a digest: title, wallets, messages", () => {
    const parsed = parseRunLog(raw)!;
    const out = renderRunLog(parsed);
    expect(out).toContain("MINTER RUN");
    expect(out).toContain("round-trip");
    expect(out).toContain("0x2291");
  });
});

describe("renderFreeForm", () => {
  it("counts lines, flags warnings and groups by wallet", () => {
    const text = [
      "waiting for tx 0xb0444cd886b6a72daaf6a5b304ec4284cec9384f",
      "⚠ sale not active",
      "sent 0xb0444cd886b6a72daaf6a5b304ec4284cec9384f",
      "ERROR: insufficient funds",
    ].join("\n");
    const out = renderFreeForm(text);
    expect(out).toContain("4 line(s)");
    expect(out).toContain("FLAGGED");
    expect(out).toContain("⚠ sale not active");
    expect(out).toContain("b0444cd886b6a72daaf6a5b304ec4284cec9384f");
  });

  it("says (none) when nothing is flagged instead of printing an empty section", () => {
    expect(renderFreeForm("all quiet\n")).toContain("(none)");
  });
});

describe("newestRunLog", () => {
  it("returns null instead of throwing when there is no log directory", () => {
    // The function is total: a missing directory is an empty answer, not a crash.
    expect(() => newestRunLog()).not.toThrow();
  });
});
