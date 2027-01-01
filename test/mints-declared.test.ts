// Declaring a mint function on a contract that publishes no ABI.
//
// The drop that forced this: mathglyphs.xyz on Ink. The contract dispatches 53
// selectors, none verified, and the one that mints is `mint(string)` at 0xd85d3d27 —
// a formula argument, so no catalog entry can name it and no zero-arg probe can
// exercise it. The site's own JavaScript is the only place it is written down.
//
// The rules these tests hold:
//   1. A declared signature is checked against the dispatch table (a typo must not
//      invent a function) — and an unreadable table is not evidence of absence.
//   2. Declared arguments reach BOTH the inspection and the send, or the second one
//      encodes an empty argument and the contract answers "write a formula first".
//   3. The row it produces is an ordinary row: reported, targetable, schedulable.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTIONS, actionById } from "../src/gui/actions";

const src = (p: string): string => readFileSync(join(__dirname, "..", p), "utf8");

describe("--mint-fn", () => {
  const cli = src("src/mints-cli.ts");

  it("is parsed, and its arguments can be positional", () => {
    // One name for one flag: the window offers what the CLI parses (see gui-flags.test).
    expect(cli).toContain('a === "--mint-fn"');
    expect(cli).toContain("out.positionalArgs = parsed.map((v) => String(v))");
    // {args:[…], maxTotal:"0"} — a positional list and a value ceiling in one flag.
    expect(cli).toContain('if (k === "args" && Array.isArray(v)) out.positionalArgs = v.map((x) => String(x));');
  });

  it("derives the selector and refuses a signature the chain does not dispatch", () => {
    expect(cli).toContain("FunctionFragment.from(opts.mintFn)");
    expect(cli).toContain("does not dispatch it");
  });

  it("does not refuse when the dispatch table could not be read", () => {
    // An RPC that returned no code leaves `dispatched` empty; treating that as proof
    // of absence blamed the operator's signature for a transport failure.
    expect(cli).toContain("const tableKnown = Boolean(full && full.dispatchTableSize > 0)");
    expect(cli).toContain("if (tableKnown && dispatched && !dispatched.has(selector))");
  });

  it("sends the merged argument map, not the raw flag", () => {
    // The bug this pins: the report got arg0 from --args-json but the send path was
    // handed opts.explicitArgs, so the real tx encoded an empty string.
    const send = cli.slice(cli.indexOf("maxPriceWei,"));
    expect(send).toContain("explicitArgs: Object.keys(explicitArgs).length ? explicitArgs : undefined");
    expect(send).not.toContain("explicitArgs: opts.explicitArgs ?? undefined");
  });

  it("names the declared row like any other, so it can be selected and scheduled", () => {
    expect(cli).toContain("Declared mint function:");
    // The same report → --select → --at path every catalog row takes.
    expect(cli).toContain("suppliedAbi: declaredAbi.length ? [...(supplied?.abi ?? []), ...declaredAbi] : supplied?.abi");
  });

  it("is a field in the window as well as a flag", () => {
    const fetch = actionById("mints")!;
    const field = (fetch.fields ?? []).find((f) => f.key === "mintFn");
    expect(field?.flag).toBe("--mint-fn");
    expect(field?.placeholder).toBe("mint(string)");
    // Every action's fields are addressable by the renderer, which is how the window
    // produces the argv above without a second code path.
    expect(ACTIONS.some((a) => (a.fields ?? []).some((f) => f.flag === "--mint-fn"))).toBe(true);
  });
});

describe("an unnamed custom error keeps its selector", () => {
  it("reports the 4-byte code instead of 'unknown custom error'", () => {
    // 0x589ed34b is "Minting is not open yet" on a site whose own table says so; the
    // code is the only handle an operator has when no ABI names the error.
    const abiMint = src("src/abi-mint.ts");
    expect(abiMint).toContain("execution reverted (custom error ${rawSel})");
    expect(abiMint).toContain("const rawSel =");
  });
});

describe("an unhealthy endpoint is not a fact about the contract", () => {
  const resolver = src("src/rpc-resolver.ts");

  it("needs a head above zero, not just a chain id", () => {
    // An Ink gateway answered eth_chainId 200 and eth_blockNumber 0x0 while every
    // eth_call and eth_getCode returned 503. The report read that as "0 bytes of
    // code, 0 selectors" — a statement about the contract that was not true.
    expect(resolver).toContain('provider.send("eth_blockNumber", [])');
    expect(resolver).toContain("if (Number(BigInt(head)) > 0) return url;");
  });

  it("is consulted before every read and send that used urls[0]", () => {
    const mintInspect = src("src/mint-inspect.ts");
    expect(mintInspect).toContain("firstAnsweringUrl(urls, chain.chainId)");
    expect((mintInspect.match(/firstAnsweringUrl\(urls, chain\.chainId\)/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(src("src/selector-inspect.ts")).toContain("firstAnsweringUrl(urls, chain.chainId)");
  });

  it("lists both official Ink gateways", () => {
    const chains = src("src/chains.ts");
    expect(chains).toContain("https://rpc-gel.inkonchain.com");
    expect(chains).toContain("https://rpc-ten.inkonchain.com");
  });
});
