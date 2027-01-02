// A chain is never assumed.
//
// Two requirements, and this file pins both.
//
// 1. A wallet-file verb (`decrypt`, `encrypt`, `status`) is not a mint target.
//    It used to fall through to the mint path, so "decrypt" became the *contract*,
//    got resolved on Ethereum, and was then refused against the configured chain:
//      [resolveTarget] "decrypt" is on ethereum, not ink
//    A wallet file is not a contract, and knows nothing about chains.
//
// 2. Nothing states a chain but the operator. A wallet file holds keys that work
//    on every chain this tool serves, so no part of a key says "ethereum". The
//    old `|| "ethereum"` in eight commands meant a quiet `.env` put a run on
//    Ethereum — a decision nobody made. Each surface below refuses instead, and
//    names the flag and the chains it can serve.

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHAINS } from "../src/chains";
import { chainSlug } from "../src/target-resolver";
import { isKnownChain, noStatedChain, requireChain, statedChain } from "../src/chain-choice";
import { isWalletFileInvocation } from "../src/wallet-verbs";

const repo = path.join(__dirname, "..");
/** Source with comments stripped: prose describes history, code decides. */
function code(file: string): string {
  return fs
    .readFileSync(path.join(repo, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");
}

/** Run `fn` with console captured, so a refusal does not spray the test output. */
async function quiet<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  const write = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  console.log = write as typeof console.log;
  console.error = write as typeof console.error;
  try {
    const result = await fn();
    return { result, out: lines.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

// Every surface below is run with no --chain and no CHAIN, which is exactly the
// case that used to fall back to Ethereum.
const savedChain = process.env.CHAIN;

/**
 * Load a module and then blank the chain again.
 *
 * `beforeEach` deletes `process.env.CHAIN`, but several CLI modules call
 * `dotenv.config()` in their import path (see `src/env-origin.ts`), and dotenv
 * copies the project `.env` back into `process.env` at that moment. Deleting
 * before the import was therefore not enough: a developer whose `.env` says
 * `CHAIN=ethereum` had the chain silently restored, the CLI moved on to the
 * wallet check, and this file failed only on those machines — measuring the
 * local `.env` instead of the "no chain" case it claims to test.
 */
async function importWithNoChain<T>(load: () => Promise<T>): Promise<T> {
  const mod = await load();
  delete process.env.CHAIN;
  return mod;
}

beforeEach(() => {
  delete process.env.CHAIN;
});

afterEach(() => {
  if (savedChain === undefined) delete process.env.CHAIN;
  else process.env.CHAIN = savedChain;
});

describe("a wallet-file verb is not a mint target", () => {
  it("routes bare verbs, the wallet command, and dashed forms to the wallet file", () => {
    for (const argv of [["decrypt"], ["encrypt"], ["status"], ["wallet", "decrypt"], ["wallets", "status"], ["--wallet", "decrypt"]]) {
      expect(isWalletFileInvocation(argv).handled, argv.join(" ")).toBe(true);
    }
  });

  it("keeps `decrypt --wallets all` on the wallet file — --wallets selects mint senders, not a target", () => {
    const seen = isWalletFileInvocation(["decrypt", "--wallets", "all"]);
    expect(seen.handled).toBe(true);
    expect(seen.verb).toBe("decrypt");
  });

  it("does not steal a real target that happens to start with a verb", () => {
    // A chain, a time, a quantity: this is a mint that happens to be spelled
    // "status", and the target resolver is the right place for it.
    expect(isWalletFileInvocation(["status", "--chain", "base"]).handled).toBe(false);
    expect(isWalletFileInvocation(["decrypt", "--at", "in 5m"]).handled).toBe(false);
    expect(isWalletFileInvocation(["0xabc", "--chain", "base"]).handled).toBe(false);
  });
});

describe("statedChain", () => {
  it("says which chain and where it came from", () => {
    expect(statedChain("base")).toEqual({ key: "base", from: "--chain" });
    expect(statedChain("eth")).toEqual({ key: "ethereum", from: "--chain" });
    expect(statedChain(null, { CHAIN: "ink" } as NodeJS.ProcessEnv)).toEqual({
      key: "ink",
      from: "CHAIN in .env",
    });
  });

  it("states nothing when nothing was stated — the flag beats the environment, and neither is invented", () => {
    expect(statedChain(null, {} as NodeJS.ProcessEnv)).toEqual({ key: null, from: null });
    expect(statedChain("  ", {} as NodeJS.ProcessEnv).key).toBeNull();
    // --chain wins over a stale .env, which is the whole point of the flag.
    expect(statedChain("base", { CHAIN: "ethereum" } as NodeJS.ProcessEnv).key).toBe("base");
  });

  it("knows only the chains it can serve", () => {
    for (const c of CHAINS) expect(isKnownChain(statedChain(c.key).key)).toBe(true);
    expect(isKnownChain(null)).toBe(false);
    expect(isKnownChain("")).toBe(false);
  });
});

describe("chainSlug never invents Ethereum", () => {
  it("returns empty for empty input", () => {
    expect(chainSlug("")).toBe("");
    expect(chainSlug(null)).toBe("");
    expect(chainSlug(undefined)).toBe("");
    expect(chainSlug("   ")).toBe("");
  });

  it("still resolves aliases, so target parsing is unchanged", () => {
    expect(chainSlug("eth")).toBe("ethereum");
    expect(chainSlug("mainnet")).toBe("ethereum");
    expect(chainSlug("base")).toBe("base");
    expect(chainSlug("Ink")).toBe("ink");
    expect(chainSlug("xlayer")).toBe("xlayer");
    expect(chainSlug("X-Layer")).toBe("xlayer");
  });
});

describe("noStatedChain names the flag and the chains", () => {
  it("lists every chain this build serves", () => {
    const msg = noStatedChain("--hot");
    expect(msg).toContain("--chain");
    expect(msg).toContain("CHAIN in .env");
    for (const c of CHAINS) expect(msg).toContain(c.key);
  });

  it("requireChain throws that same message, and returns the key when there is one", () => {
    expect(() => requireChain("--fcfs")).toThrow(/no chain given/i);
    expect(() => requireChain("--fcfs", "base")).not.toThrow();
    expect(requireChain("--fcfs", "base")).toBe("base");
  });
});

describe("every surface refuses instead of assuming Ethereum", () => {
  it("--mints with no chain in the flag, the target or .env", async () => {
    const { runMintsCli } = await importWithNoChain(() => import("../src/mints-cli"));
    const { result, out } = await quiet(() => runMintsCli(["0x0000000000000000000000000000000000000001"]));
    expect(result).toBe(2);
    expect(out).toMatch(/no chain given/i);
    expect(out).toContain("--chain");
  });

  it("--mints still takes the chain named in the target", async () => {
    const { parseTarget } = await import("../src/target-resolver");
    // The target itself is a statement — this is how it reaches the resolver.
    expect(parseTarget("0x0000000000000000000000000000000000000001 on base").chain).toBe("base");
  });

  it("--hot with no chain", async () => {
    const { runHotCli } = await importWithNoChain(() => import("../src/hot-cli"));
    const { result, out } = await quiet(() => runHotCli([]));
    expect(result).toBe(2);
    expect(out).toMatch(/no chain given/i);
  });

  it("--tokens-hot with no chain", async () => {
    const { scanHotTokens } = await importWithNoChain(() => import("../src/token-hot"));
    const scan = await quiet(() => scanHotTokens({ windows: ["15m"], chains: [], top: 5, rpc: [], noEnrich: true }));
    expect(scan.result.noChain).toMatch(/no chain given/i);
    expect(scan.result.picks).toEqual([]);
  });

  it("--volume-sweep with no chain", async () => {
    const { runVolumeSweepCli } = await importWithNoChain(() => import("../src/volume-sweep"));
    const { result, out } = await quiet(() => runVolumeSweepCli([], () => {}));
    expect(result).toBe(2);
    expect(out).toMatch(/no chain given/i);
  });

  it("--reveal-scan with no chain", async () => {
    const { runRevealScanCli } = await importWithNoChain(() => import("../src/reveal-scan-cli"));
    const { result, out } = await quiet(() => runRevealScanCli(["0x0000000000000000000000000000000000000001"]));
    expect(result).toBe(2);
    expect(out).toMatch(/no chain given/i);
  });

  it("--confirm with no chain and no log to read one from", async () => {
    const { runConfirmCli } = await importWithNoChain(() => import("../src/confirm-cli"));
    const hash = "0x" + "11".repeat(32);
    const { result, out } = await quiet(() => runConfirmCli([hash]));
    expect(result).toBe(2);
    expect(out).toMatch(/no chain given/i);
  });

  it("--snipe with no chain states nothing, and takes CHAIN when it is set", async () => {
    const { parseArgs } = await import("../src/snipe-cli");
    expect(parseArgs([]).chainKey).toBe("");
    // The old parser of this command ignored CHAIN entirely and read balances on
    // Ethereum; the chain it reads on now is the one that was stated.
    process.env.CHAIN = "ink";
    expect(parseArgs([]).chainKey).toBe("ink");
    delete process.env.CHAIN;
    // --chain still wins over the environment.
    process.env.CHAIN = "ethereum";
    expect(parseArgs(["--chain", "base"]).chainKey).toBe("base");
    delete process.env.CHAIN;
  });

  it("--scatter and --fcfs refuse through the same sentence, as thrown errors", async () => {
    const { runScatterBranchCli } = await importWithNoChain(() => import("../src/scatter-mint"));
    const { runFcfsBranchCli } = await importWithNoChain(() => import("../src/wizard-fcfs-new"));
    // The log argument is only used after the chain is known, so a stub is enough:
    // the run must stop at the chain, before any wallet or RPC is touched.
    const log = { field: () => {}, message: () => {}, info: () => {}, warn: () => {} } as any;
    await expect(runScatterBranchCli(log, "0x0000000000000000000000000000000000000001")).rejects.toThrow(/no chain given/i);
    await expect(runFcfsBranchCli(log, "0x0000000000000000000000000000000000000001")).rejects.toThrow(/no chain given/i);
  });
});

describe("no `|| \"ethereum\"` is left in the source", () => {
  // The literal is allowed in the chain table and in comparisons; what is not
  // allowed is a default: `x || "ethereum"`, `x ?? "ethereum"`, `: "ethereum"`.
  const files = ["mints-cli", "confirm-cli", "reveal-scan-cli", "snipe-cli", "hot-cli", "token-hot", "volume-sweep", "seadrop-onchain", "scatter-mint", "fcfs-mint", "target-resolver"];
  for (const f of files) {
    it(`src/${f}.ts invents no chain`, () => {
      const text = code(`src/${f}.ts`);
      expect(text).not.toMatch(/\|\|\s*"ethereum"/);
      expect(text).not.toMatch(/\?\?\s*"ethereum"/);
    });
  }
});

describe("the window asks for a chain where the CLI has no other source", () => {
  it("marks the surfaces that cannot state a chain any other way as required", async () => {
    const { ACTIONS } = await import("../src/gui/actions");
    const field = (id: string) => ACTIONS.find((a) => a.id === id)!.fields.find((f) => f.key === "chain")!;
    // A sweep reads one named chain; a snipe reads a balance on one.
    expect(field("volume-sweep").required).toBe(true);
    expect(field("snipe").required).toBe(true);
    // A run log carries its chain, so `--last` does not need the field.
    expect(field("confirm").required).toBe(false);
    expect(field("confirm").help).toMatch(/log/i);
    // Every select starts on "nothing chosen" rather than a chain.
    expect(field("volume-sweep").options?.[0].value).toBe("");
    expect(field("snipe").options?.[0].value).toBe("");
  });
});
