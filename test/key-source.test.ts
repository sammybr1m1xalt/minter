// Reported: "--new says my Etherscan key is missing and I definitely have one."
// Both halves were true. The key was exported in a shell profile, which a window
// launched from a desktop entry does not inherit; and an *empty* export wins over
// .env, because dotenv never overrides an existing variable. Neither state is
// visible from `process.env` alone, so the key is resolved from both places and
// the answer names which one spoke.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hadEnvBeforeLoad } from "../src/env-origin";
import { keySource, missingKeyLines } from "../src/key-source";

function envFile(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "minter-key-"));
  const file = join(dir, ".env");
  writeFileSync(file, text, "utf8");
  return file;
}

describe("keySource", () => {
  it("prefers the environment and says so", () => {
    const s = keySource("ETHERSCAN_API_KEY", {
      env: { ETHERSCAN_API_KEY: "  fromshell  " } as NodeJS.ProcessEnv,
      envPath: envFile("ETHERSCAN_API_KEY=fromfile\n"),
    });
    expect(s.fromEnv).toBe("fromshell");
    expect(s.fromFile).toBe("fromfile");
    expect(s.value).toBe("fromshell");
    expect(s.shadowedByEmpty).toBe(false);
  });

  it("falls back to the project .env, which is the file a windowed run always reads", () => {
    const s = keySource("ETHERSCAN_API_KEY", {
      env: {} as NodeJS.ProcessEnv,
      envPath: envFile("CHAIN=base\nETHERSCAN_API_KEY=filequiz\n"),
    });
    expect(s.fromEnv).toBeNull();
    expect(s.value).toBe("filequiz");
  });

  it("treats an empty export as winning over a set .env — the sneaky one", () => {
    const s = keySource("ETHERSCAN_API_KEY", {
      env: { ETHERSCAN_API_KEY: "" } as NodeJS.ProcessEnv,
      envPath: envFile("ETHERSCAN_API_KEY=filequiz\n"),
    });
    expect(s.fromEnv).toBeNull();
    expect(s.fromFile).toBe("filequiz");
    expect(s.shadowedByEmpty).toBe(true);
    // No usable value: dotenv would not have overridden the empty export either.
    expect(s.value).toBeNull();
  });

  it("reads the shapes a key is actually written in, and not the ones it is not", () => {
    const shapes = keySource("ETHERSCAN_API_KEY", {
      env: {} as NodeJS.ProcessEnv,
      envPath: envFile(
        [
          "# ETHERSCAN_API_KEY=commentedout",
          'export ETHERSCAN_API_KEY = "quoted value"  # trailing note',
          "",
        ].join("\n")
      ),
    });
    expect(shapes.fromFile).toBe("quoted value");

    const commented = keySource("ETHERSCAN_API_KEY", {
      env: {} as NodeJS.ProcessEnv,
      envPath: envFile("# ETHERSCAN_API_KEY=nope\n"),
    });
    expect(commented.fromFile).toBeNull();

    const empty = keySource("ETHERSCAN_API_KEY", {
      env: {} as NodeJS.ProcessEnv,
      envPath: envFile("ETHERSCAN_API_KEY=\n"),
    });
    expect(empty.fromFile).toBeNull();
  });

  it("survives a .env that is not there at all", () => {
    const s = keySource("ETHERSCAN_API_KEY", {
      env: {} as NodeJS.ProcessEnv,
      envPath: join(tmpdir(), "minter-key-does-not-exist", ".env"),
    });
    expect(s.fromFile).toBeNull();
    expect(s.value).toBeNull();
    expect(s.shadowedByEmpty).toBe(false);
  });
});

describe("what the operator is told", () => {
  it("names the file it read, instead of saying \"not set\"", () => {
    const s = keySource("ETHERSCAN_API_KEY", {
      env: {} as NodeJS.ProcessEnv,
      envPath: "/home/someone/minter/.env",
    });
    const lines = missingKeyLines(s, "--new").join("\n");
    expect(lines).toMatch(/--new needs ETHERSCAN_API_KEY/);
    expect(lines).toContain("/home/someone/minter/.env");
    expect(lines).toMatch(/environment: not set/);
    // The guidance that resolves the reported confusion, in the message itself.
    expect(lines).toMatch(/shell/);
    expect(lines).toMatch(/\.env/);
  });

  it("names the empty export as the reason, when that is the reason", () => {
    const s = keySource("ETHERSCAN_API_KEY", {
      env: { ETHERSCAN_API_KEY: "   " } as NodeJS.ProcessEnv,
      envPath: envFile("ETHERSCAN_API_KEY=filequiz\n"),
    });
    const lines = missingKeyLines(s, "--new").join("\n");
    expect(lines).toMatch(/empty value/);
    expect(lines).toMatch(/wins over \.env/);
    expect(lines).toMatch(/filequiz|: set/);
    // And it must never print the value it did find.
    expect(lines).not.toContain("filequiz");
  });
});

describe("what the process inherited, before any .env", () => {
  it("knows the difference between a shell export and a file, at load time", () => {
    // PATH is inherited; the key the tests write into a temp .env is not. The
    // snapshot is taken when this module first loads, which the CLI forces with
    // `import "./env-origin"` above its dotenv.config() calls.
    expect(hadEnvBeforeLoad("PATH")).toBe(true);
    expect(hadEnvBeforeLoad("MINTER_TEST_KEY_THAT_IS_NEVER_SET")).toBe(false);
  });

  it("reports a file-sourced key as coming from the file", () => {
    const s = keySource("MINTER_TEST_KEY_THAT_IS_NEVER_SET", {
      env: { MINTER_TEST_KEY_THAT_IS_NEVER_SET: "fromfile" } as NodeJS.ProcessEnv,
      envPath: envFile("MINTER_TEST_KEY_THAT_IS_NEVER_SET=fromfile\n"),
    });
    // Same value in both places and not exported before load: the file is the story.
    expect(s.value).toBe("fromfile");
    expect(s.origin).toBe(".env");
  });
});

describe("what the file it read actually contains", () => {
  it("lists the names, so a key in a different .env is visible as a different file", () => {
    const s = keySource("ETHERSCAN_API_KEY", {
      env: {} as NodeJS.ProcessEnv,
      envPath: envFile("CHAIN=ethereum\nOPENSEA_API_KEY=abc\n"),
    });
    expect(s.fileNames).toEqual(["CHAIN", "OPENSEA_API_KEY"]);
    const msg = missingKeyLines(s, "--new").join("\n");
    // The exact sentence that ends the argument about whose .env it is.
    expect(msg).toMatch(/assigns CHAIN, OPENSEA_API_KEY/);
    expect(msg).not.toContain("abc");
  });

  it("counts the shapes people write, and not the commented ones", () => {
    const s = keySource("ETHERSCAN_API_KEY", {
      env: {} as NodeJS.ProcessEnv,
      envPath: envFile(
        "\uFEFF# a comment\n\n  export CHAIN = \"ethereum\"  # chosen\n#ETHERSCAN_API_KEY=nope\n;OLD=x\nRPC_TIMEOUT_MS=12000\n"
      ),
    });
    expect(s.fileNames).toEqual(["CHAIN", "RPC_TIMEOUT_MS"]);
    // BOM stripped: the first name is still a name.
    expect(s.fileNames[0]).toBe("CHAIN");
  });

  it("names a near miss that differs only by case, because .env names are case-sensitive", () => {
    const s = keySource("ETHERSCAN_API_KEY", {
      env: {} as NodeJS.ProcessEnv,
      envPath: envFile("etherscan_api_key=abc123\n"),
    });
    expect(s.value).toBeNull();
    expect(s.caseNearMiss).toBe("etherscan_api_key");
    expect(missingKeyLines(s, "--new").join("\n")).toMatch(/differs only by case/);
  });

  it("says so when the file is not there at all", () => {
    const s = keySource("ETHERSCAN_API_KEY", {
      env: {} as NodeJS.ProcessEnv,
      envPath: "/nonexistent/dir/.env",
    });
    expect(s.fileNames).toEqual([]);
    const msg = missingKeyLines(s, "--new").join("\n");
    expect(msg).toMatch(/no ETHERSCAN_API_KEY/);
    expect(msg).toMatch(/does not exist, or it assigns nothing/);
  });

  it("wraps itself, because the transcript does not wrap and a cut-off fix is no fix", () => {
    const long = "/very/deep/install/path/that/is/long/on/purpose/nested/again/.env";
    const states = [
      keySource("ETHERSCAN_API_KEY", { env: {} as NodeJS.ProcessEnv, envPath: long }),
      keySource("ETHERSCAN_API_KEY", {
        env: {} as NodeJS.ProcessEnv,
        envPath: envFile("etherscan_api_key=abc123\n"),
      }),
      keySource("ETHERSCAN_API_KEY", {
        env: { ETHERSCAN_API_KEY: "" } as NodeJS.ProcessEnv,
        envPath: envFile("ETHERSCAN_API_KEY=abc123\n"),
      }),
    ];
    for (const s of states) {
      for (const line of missingKeyLines(s, "--new")) {
        // The file path line is however long the install path is; everything the
        // message adds around it has to fit the terminal.
        if (line.includes(s.envPath)) continue;
        expect(line.length).toBeLessThanOrEqual(78);
      }
    }
  });
});
