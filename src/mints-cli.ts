// `--mints <contract|target>` — report every mint-looking selector on a
// contract, classify what each needs and whether it is open now, then target
// several of them serially.
import { existsSync, readFileSync } from "node:fs";
import chalk from "chalk";
import { FunctionFragment, Wallet } from "ethers";
import { resolveChain } from "./chains";
import { challengeGateHint, detectChallengeGate } from "./challenge-detect";
import { MINT_SIGNATURES } from "./mint-generic";
import {
  inspectAllSelectors,
  printSelectorReport,
  type SelectorReport,
} from "./selector-inspect";
import { loadSuppliedAbi, resolveSiteAbi } from "./abi-source";
import { authGateRefusal, formatAuthGates, scanSiteAuthGates } from "./auth-scan";
import { probeSiteAuth, loginAndDiscover, type SiteAuthProfile } from "./site-auth";
import { probeInjectedSite, findBrowserExecutable, browserInstallHint } from "./site-browser";
import { makeSiteProofRetry, type ProofRetry } from "./site-proof-retry";
import { formatProofFailure, type ProofTraceEntry } from "./proof-diagnostics";
import { parsePriceSpec } from "./price-protection";
import { parseTarget, resolveTarget } from "./target-resolver";
import { loadHotWallets } from "./hot-cli";
import { askText, askYesNo } from "./prompt";
import { parseWhen, isValidWhen } from "./schedule";
import { waitForMintTime } from "./timer";
import {
  inspectMintSelectors, printSelectorTable, selectSelectorRanks, runSelectedMints, waitForPhase,
  proofRequirementError,
} from "./mint-inspect";
import type { RbfOptions } from "./rbf";
import { walletStopCode } from "./wallet-gate";
import { noStatedChain, statedChain } from "./chain-choice";

/**
 * `--quantity` is either one number for every selected selector, or
 * `rank:qty` pairs keyed by the ranks printed in the selector table.
 */
export function parseQuantitySpec(
  spec: string | null,
  ranks: number[]
): { defaultAmount: bigint; perRank: Map<number, bigint> } {
  const perRank = new Map<number, bigint>();
  if (!spec || !spec.trim()) return { defaultAmount: 1n, perRank };
  const s = spec.trim();
  const validQty = (n: number): boolean => Number.isSafeInteger(n) && n >= 1 && n <= 10_000;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (!validQty(n)) throw new Error(`invalid --quantity "${spec}": use 1..10000 or 1:2,3:4`);
    return { defaultAmount: BigInt(n), perRank };
  }
  for (const part of s.split(",")) {
    const m = part.trim().match(/^(\d+):(\d+)$/);
    if (!m) throw new Error(`invalid --quantity "${spec}": use N or 1:2,3:4`);
    const rank = Number(m[1]);
    const qty = Number(m[2]);
    if (!ranks.includes(rank)) {
      throw new Error(`--quantity rank ${rank} is not among selected selectors (${ranks.join(",")})`);
    }
    if (!validQty(qty)) throw new Error(`--quantity for rank ${rank} must be 1..10000`);
    perRank.set(rank, BigInt(qty));
  }
  return { defaultAmount: 1n, perRank };
}

/**
 * Resolve quantity against the on-chain per-wallet limits BEFORE any scheduling
 * wait. Both an over-limit request and a request below the available room are
 * shown, with a chance to adjust, so the operator never waits for a time only
 * to have the send skipped.
 */
export async function adjustQuantities(
  reports: Awaited<ReturnType<typeof import("./mint-inspect").inspectMintSelectors>>,
  ranks: number[],
  quantities: { defaultAmount: bigint; perRank: Map<number, bigint> }
): Promise<{ defaultAmount: bigint; perRank: Map<number, bigint> }> {
  const out = {
    defaultAmount: quantities.defaultAmount,
    perRank: new Map(quantities.perRank),
  };
  for (const rank of ranks) {
    const report = reports[rank - 1];
    if (!report) continue;
    const allowlist = report.cls === "needs merkle proof";
    const limit = allowlist ? report.allowlistLimit : report.walletLimit;
    const used = allowlist ? report.mintedAllowlist : report.mintedTotal;
    if (limit == null || used == null) continue; // no getter: simulation still gates
    const allowed = limit - used;
    const current = out.perRank.get(rank) ?? out.defaultAmount;
    const over = Number(current) > allowed;

    if (!over && Number(current) === allowed) {
      console.log(chalk.gray(`  #${rank} ${report.selector}: quantity ${current} (all ${allowed} remaining)`));
      continue;
    }
    if (over) {
      console.log(
        chalk.yellow(
          `  ⚠ #${rank} ${report.selector}: quantity ${current} exceeds the on-chain limit ` +
            `(${limit} max, ${used} minted, ${allowed} left).`
        )
      );
    } else {
      console.log(
        chalk.yellow(
          `  ℹ #${rank} ${report.selector}: quantity ${current} is below the on-chain limit ` +
            `(${limit} max, ${used} minted, ${allowed} left — you can request up to ${allowed}).`
        )
      );
    }
    if (!process.stdin.isTTY) {
      if (over) throw new Error(`quantity ${current} for rank ${rank} exceeds the limit of ${allowed}`);
      continue;
    }
    for (;;) {
      const answer = (
        await askText(
          `  Adjust quantity for #${rank}? (1-${allowed}, blank = ${over ? "cancel" : `keep ${current}`}): `,
          ""
        )
      ).trim();
      if (!answer) {
        if (over) throw new Error(`quantity for rank ${rank} was not adjusted — nothing was sent`);
        break;
      }
      const n = Number(answer);
      if (!Number.isSafeInteger(n) || n < 1 || n > allowed) {
        console.log(chalk.yellow(`  Enter 1-${allowed}.`));
        continue;
      }
      out.perRank.set(rank, BigInt(n));
      console.log(chalk.green(`  ✓ #${rank} quantity set to ${n}.`));
      break;
    }
  }
  return out;
}

/** Off-chain mint data. Never fabricated — only what the operator supplies. */
export function parseProof(spec: string | null): string[] | undefined {
  if (!spec || !spec.trim()) return undefined;
  const parts = spec.split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return undefined;
  for (const p of parts) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(p)) {
      throw new Error(`--proof expects comma-separated bytes32 values (0x + 64 hex), got "${p}"`);
    }
  }
  return parts;
}

export function parseSignature(spec: string | null): string | undefined {
  if (!spec || !spec.trim()) return undefined;
  const s = spec.trim();
  if (!/^0x[0-9a-fA-F]{128}$|^0x[0-9a-fA-F]{130}$/.test(s)) {
    throw new Error("--signature expects 0x + 64 or 65 bytes of hex");
  }
  return s;
}

interface MintsArgs {
  target: string | null;
  chain: string | null;
  select: string | null;
  quantity: string | null;
  proof: string | null;
  signature: string | null;
  site: string | null;
  at: string | null;
  atGraceMs: number;
  watchPhase: number | null;
  watchTimeoutMs: number;
  /** --when-open: poll until the selector is live (and the site accepts). */
  whenOpen: boolean;
  /** --allow-gated: schedule despite a discovered third-party auth gate. */
  allowGated: boolean;
  openTimeoutMs: number;
  wallets: string | null;
  rpc: string[];
  rbf: boolean;
  yes: boolean;
  siteAuth: boolean;
  siteBrowser: boolean;
  abiFile: string | null;
  abiUrl: string | null;
  abiContract: string | null;
  abiFromSite: string | null;
  explicitArgs: Record<string, string> | null;
  /** Positional values for `--mint-fn`, in the order the function declares them. */
  positionalArgs: string[] | null;
  /**
   * A mint function the operator names by signature — `mint(string)` — for a contract
   * whose ABI nobody publishes. The selector is derived from the signature and then
   * checked against the dispatch table, so a typo cannot invent a function.
   */
  mintFn: string | null;
  maxPrice: string | null;
}

function parseMintsArgs(args: string[]): MintsArgs {
  const out: MintsArgs = {
    target: null, chain: null, select: null, quantity: null,
    proof: null, signature: null, site: null, at: null, atGraceMs: 120_000,
    watchPhase: null, watchTimeoutMs: 3_600_000,
    whenOpen: false, allowGated: false, openTimeoutMs: 1_800_000,
    wallets: null, rpc: [], rbf: false, yes: false, siteAuth: false, siteBrowser: false,
    abiFile: null, abiUrl: null, abiContract: null, abiFromSite: null, explicitArgs: null,
    positionalArgs: null, mintFn: null, maxPrice: null,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = (flag: string): string => {
      const raw = args[++i];
      if (raw === undefined || raw === "" || raw.startsWith("-")) throw new Error(`${flag} requires a value.`);
      return raw;
    };
    if (a === "--chain") out.chain = value(a).toLowerCase();
    else if (a === "--rpc") out.rpc.push(value(a));
    else if (a === "--select") out.select = value(a);
    else if (a === "--quantity" || a === "-q" || a === "--amount") out.quantity = value(a);
    else if (a === "--proof") out.proof = value(a);
    else if (a === "--signature") out.signature = value(a);
    else if (a === "--site") out.site = value(a);
    else if (a === "--at") out.at = value(a);
    else if (a === "--at-grace") {
      const ms = Number(value(a));
      if (!Number.isFinite(ms) || ms < 0) throw new Error("--at-grace must be a non-negative number of ms.");
      out.atGraceMs = ms;
    } else if (a === "--when-open" || a === "--open") out.whenOpen = true;
    else if (a === "--allow-gated") out.allowGated = true;
    else if (a === "--open-timeout") {
      const n = Number(value(a));
      if (!Number.isFinite(n) || n <= 0) throw new Error("--open-timeout must be a positive number of milliseconds.");
      out.openTimeoutMs = Math.floor(n);
    } else if (a === "--watch-phase") {
      const n = Number(value(a));
      if (!Number.isInteger(n) || n < 0) throw new Error("--watch-phase must be a non-negative integer.");
      out.watchPhase = n;
    } else if (a === "--watch-timeout") {
      const ms = Number(value(a));
      if (!Number.isFinite(ms) || ms < 1000) throw new Error("--watch-timeout must be at least 1000 ms.");
      out.watchTimeoutMs = ms;
    } else if (a === "--wallets" || a === "-w") out.wallets = value(a);
    else if (a === "--rbf") out.rbf = true;
    else if (a === "--abi-file") out.abiFile = value(a);
    else if (a === "--abi-url") out.abiUrl = value(a);
    else if (a === "--abi-contract") out.abiContract = value(a);
    else if (a === "--abi-from-site") out.abiFromSite = value(a);
    else if (a === "--max-price" || a === "--maxprice") out.maxPrice = value(a);
    else if (a === "--mint-fn") out.mintFn = value(a);
    else if (a === "--args-json") {
      // Values this tool cannot derive — a permit id and its signature, a terms
      // id, an expiry — supplied by the operator, keyed by ABI parameter name.
      const raw = value(a);
      let text = raw;
      if (raw.startsWith("@") || existsSync(raw)) text = readFileSync(raw.startsWith("@") ? raw.slice(1) : raw, "utf8");
      try {
        const parsed = JSON.parse(text);
        // An object is keyed by ABI parameter name. An ARRAY is for --mint-fn, whose
        // parameter names nobody knows: they are positional, arg0..argN.
        if (Array.isArray(parsed)) {
          out.positionalArgs = parsed.map((v) => String(v));
        } else {
          if (!parsed || typeof parsed !== "object") throw new Error("expected a JSON object or array");
          const out2: Record<string, string> = {};
          for (const [k, v] of Object.entries(parsed)) {
            // With --mint-fn the arguments are positional and the parameter names are
            // unknown, so they go under "args" and everything else (a value ceiling:
            // maxTotal / value) stays addressable by name. Without this the two could
            // not be supplied in one flag, and a payable mint with no ceiling is
            // refused — correctly — after the wait.
            if (k === "args" && Array.isArray(v)) out.positionalArgs = v.map((x) => String(x));
            else out2[k] = String(v);
          }
          out.explicitArgs = out2;
        }
      } catch (e: any) {
        console.error(chalk.red(`\n❌ --args-json: ${e?.message ?? e}\n`));
        process.exit(2);
      }
    }
    else if (a === "--site-auth") out.siteAuth = true;
    else if (a === "--site-browser") out.siteBrowser = true;
    else if (a === "--yes" || a === "-y") out.yes = true;
    else if (a.startsWith("-")) throw new Error(`Unknown --mints option: ${a}`);
    else if (!out.target) out.target = a;
    else throw new Error(`Unexpected extra argument: ${a}`);
  }
  return out;
}

export async function runMintsCli(args: string[]): Promise<number> {
  const opts = parseMintsArgs(args);
  const proofTrace: ProofTraceEntry[] = [];
  let proof: string[] | undefined;
  let signature: string | undefined;
  try {
    proof = parseProof(opts.proof);
    signature = parseSignature(opts.signature);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`));
    return 2;
  }
  if (!opts.target) {
    console.error(chalk.red("\n❌ Pass a contract address, a known-platform link, or a custom mint site URL.\n"));
    return 2;
  }

  let contract: string;
  let siteUrl: string | undefined;
  // --chain (this command) → the chain named in the target → CHAIN in .env →
  // refuse. The old line ended in `?? "ethereum"`, which turned a quiet .env into
  // a decision to resolve the contract on Ethereum.
  const stated = statedChain(opts.chain);
  let chainKey = stated.key ?? "";
  try {
    const parsed = parseTarget(opts.target);
    if (parsed.chain && stated.from !== "--chain") chainKey = parsed.chain;
    if (!chainKey) {
      console.error(
        chalk.red(`\n❌ ${noStatedChain("--mints", "Or name the chain in the target, e.g. `0xabc… on base` or an OpenSea link that carries one.")}\n`)
      );
      return 2;
    }
    if (parsed.platform === "site") siteUrl = parsed.url;
    if (opts.site) siteUrl = opts.site; // explicit site even when target is a contract
    const resolved = await resolveTarget(parsed, process.env.OPENSEA_API_KEY || "", chainKey);
    if (!resolved) {
      console.error(chalk.red(`\n❌ Could not resolve "${opts.target}" to a contract. Nothing was inspected.\n`));
      return 2;
    }
    contract = resolved.contract;
    chainKey = resolved.chainKey;
    proofTrace.push({
      label: "Target",
      detail: siteUrl
        ? `custom site ${siteUrl} → contract ${contract}`
        : `bare contract ${contract} — no site URL attached`,
    });
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`));
    return 2;
  }

  const chain = resolveChain(chainKey);
  if (!chain) {
    console.error(chalk.red(`\n❌ Unknown chain "${chainKey}".\n`));
    return 2;
  }

  // ── Third-party auth gates, BEFORE anything is scheduled ──────────────────
  //
  // A site can require an identity the chain knows nothing about: ScrapCage needs
  // a linked X account before /api/packs/permit will issue the permit the
  // contract demands. A headless run cannot complete that, so scheduling it burns
  // the window and reports a failure that has nothing to do with the chain.
  // Scanned here — before --at, --when-open or any wait — so the refusal costs a
  // second instead of an hour.
  if (siteUrl) {
    const gate = await scanSiteAuthGates(siteUrl, { probeRoutes: true, timeoutMs: 8000 }).catch((e: any) => null);
    if (gate) {
      console.log("");
      for (const line of formatAuthGates(gate).split("\n")) console.log(chalk.gray(`  ${line}`));
      const refusal = authGateRefusal(gate, {
        allowGated: opts.allowGated,
        hasExplicitArgs: !!opts.explicitArgs,
      });
      if (refusal) {
        console.error(chalk.red(`\n❌ ${refusal}\n`));
        return 2;
      }
      if (gate.verdict === "third-party" || gate.verdict === "human-challenge") {
        if (opts.allowGated) console.log(chalk.yellow("  --allow-gated: continuing despite the gate above."));
        else if (opts.explicitArgs) {
          console.log(
            chalk.yellow("  --args-json supplies parameters this tool cannot obtain — continuing.") +
              chalk.gray(" (the gate itself still applies at the site)")
          );
        }
      }
    }
  }

  const wallets = await loadHotWallets(opts.wallets);
  if (!wallets) return walletStopCode();
  const from = wallets[0].address;

  // Probe the site read-only and report what it can do. Login / browser work is
  // deferred until a gated selector is actually picked, so nothing is signed or
  // launched for a mint that does not need it.
  let siteProfile: SiteAuthProfile | null = null;
  if (siteUrl) {
    console.log(chalk.gray(`\n  Custom site: ${siteUrl}`));
    siteProfile = await probeSiteAuth(siteUrl, 12_000);
    if (!siteProfile) {
      console.log(chalk.yellow("    ⚠ Could not read the site over HTTP."));
      proofTrace.push({ label: "Site probe", detail: "could not read the page or bundles over HTTP" });
    } else {
      console.log(
        chalk.gray(`    Auth mechanism: ${siteProfile.kind} — ${siteProfile.evidence.join(" · ")}`)
      );
      proofTrace.push({
        label: "Site probe",
        detail: `${siteProfile.kind} — ${siteProfile.evidence.join(" · ")}`,
      });
    }
    console.log(chalk.gray("    Proof will be fetched automatically if you select a gated selector."));
  }

  console.log(chalk.gray(`\nInspecting ${contract} on ${chain.name} as ${from}…`));

  // An unverified contract has no names and no derivable mint candidates, so the
  // catalog can only guess. Accept the ABI the site publishes instead.
  let supplied: Awaited<ReturnType<typeof loadSuppliedAbi>> | null = null;
  if (opts.abiFile || opts.abiUrl) {
    try {
      supplied = await loadSuppliedAbi({
        file: opts.abiFile ?? undefined,
        url: opts.abiUrl ?? undefined,
        contract: opts.abiContract ?? undefined,
      });
      console.log(chalk.gray(`  ABI: ${supplied.label} (${supplied.abi.length} fragments)`));
    } catch (e: any) {
      console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`));
      return 2;
    }
  } else {
    // No ABI handed over: try the site's own protocol manifest, which is the
    // only naming source for an unverified deployment. A failure here is not
    // fatal — the report simply stays unnamed, and says so.
    const origin = opts.abiFromSite ?? siteUrl;
    if (origin) {
      try {
        supplied = await resolveSiteAbi(origin, contract);
        console.log(chalk.gray(`  ABI: ${supplied.label} (${supplied.abi.length} fragments)`));
      } catch (e: any) {
        console.log(chalk.yellow(`  ⚠ Could not discover an ABI from ${origin}: ${e?.message ?? e}`));
        console.log(chalk.gray("    Pass --abi-file / --abi-url, or --abi-contract to disambiguate."));
      }
    }
  }

  // Full function surface first. --mints used to print only the mint catalog,
  // which is a filter, not a report: a contract could expose 44 functions and
  // show 3. The dispatch table is reported in full and the catalog ranks below it.
  let dispatched: Set<string> | undefined;
  let full: SelectorReport | null = null;
  try {
    const report = await inspectAllSelectors(contract, chain, {
      rpc: opts.rpc,
      apiKey: process.env.ETHERSCAN_API_KEY,
      abi: supplied?.abi,
      abiLabel: supplied?.label,
      // Discovery only: report the surface without calling it. Probing is what
      // this command does later, per candidate, on the selectors it targets.
      probe: "none",
    });
    printSelectorReport(report, chain);
    full = report;
    // Presence in the bytecode, not membership of the compiler's ascending run:
    // a real drop's mint(uint256,uint256,bytes) sat outside the run and the
    // catalog was filtered against the run, so a mintable contract read as
    // unmintable. Every discovered constant counts here; probing decides the rest.
    dispatched = new Set(report.bytecodeSelectors);
  } catch (e: any) {
    console.log(chalk.yellow(`\n  ⚠ Full selector report unavailable: ${e?.message ?? e}`));
    console.log(chalk.gray("    Continuing with the mint catalog only — the surface above is incomplete."));
  }
  // ── A mint function the operator declares ─────────────────────────────────
  //
  // Some drops publish no ABI at all — the site's own JavaScript calls
  // `mint(string)` and nothing on chain names it. The catalog then finds nothing and
  // the run is a dead end, even though the operator knows exactly which function
  // mints and when it opens. Naming it here turns it into an ordinary candidate:
  // selector derived from the signature, checked against the dispatch table (a typo
  // must not invent a function), arguments supplied positionally, and from there the
  // normal report / --select / --at path applies.
  let declaredAbi: any[] = [];
  const explicitArgs: Record<string, string> = { ...(opts.explicitArgs ?? {}) };
  if (opts.mintFn) {
    let frag: FunctionFragment;
    try {
      frag = FunctionFragment.from(opts.mintFn);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ --mint-fn "${opts.mintFn}": ${e?.message ?? e}\n`));
      return 2;
    }
    const selector = frag.selector.toLowerCase();
    // Only a dispatch table we actually read can contradict the signature. An RPC that
    // returned no code leaves the set empty, and "empty" is not evidence of absence —
    // refusing on it blamed the operator's signature for a transport failure.
    const tableKnown = Boolean(full && full.dispatchTableSize > 0);
    if (tableKnown && dispatched && !dispatched.has(selector)) {
      console.error(
        chalk.red(
          `\n❌ --mint-fn ${opts.mintFn} → ${selector}, and the contract does not dispatch it.\n` +
          "   The signature is wrong somewhere; nothing was probed or sent.\n"
        )
      );
      return 2;
    }
    const inputs = frag.inputs.map((inp, i) => ({
      name: `arg${i}`,
      type: inp.type,
      components: (inp as any).components,
    }));
    if (opts.positionalArgs) {
      if (opts.positionalArgs.length !== inputs.length) {
        console.error(
          chalk.red(
            `\n❌ --args-json has ${opts.positionalArgs.length} value(s); ${opts.mintFn} takes ${inputs.length}.\n`
          )
        );
        return 2;
      }
      inputs.forEach((inp, i) => { explicitArgs[inp.name] = opts.positionalArgs![i]; });
    }
    declaredAbi = [
      { type: "function", name: frag.name, inputs, outputs: [], stateMutability: "payable" },
    ];
    const named = inputs.length
      ? (opts.positionalArgs
          ? `args ${JSON.stringify(opts.positionalArgs)}`
          : `⚠ ${inputs.length} argument(s) — pass --args-json '["…"]' or this row is skipped with the reason`)
      : "no arguments";
    console.log(
      chalk.gray(
        `  Declared mint function: ${opts.mintFn} → ${selector} · ` +
        `${tableKnown ? "in the dispatch table" : "dispatch table unreadable — unchecked, not assumed"} · ${named}`
      )
    );
  }

  const numericQty =
    opts.quantity && /^\d+$/.test(opts.quantity.trim()) ? BigInt(opts.quantity.trim()) : 1n;
  const reports = await inspectMintSelectors(contract, chain, from, {
    apiKey: process.env.ETHERSCAN_API_KEY,
    rpc: opts.rpc,
    amount: numericQty,
    proof,
    signature,
    explicitArgs: Object.keys(explicitArgs).length ? explicitArgs : undefined,
    suppliedAbi: declaredAbi.length ? [...(supplied?.abi ?? []), ...declaredAbi] : supplied?.abi,
    dispatched,
    siteUrl,
  });
  if (!reports.length) {
    // A dead end that does not say what IS on the contract is the least useful thing
    // this command can print. The dispatch surface above is the answer to "so what
    // can it do?" — repeat its shape here, in the run's own words, and name the way
    // to get the rest named. Same text in the terminal and in the window: the window
    // relays this output, it does not re-render it.
    console.log(
      chalk.yellow(
        "\nNo mint selector answered — nothing in the mint catalog reached this contract" +
        " and no verified ABI named one."
      )
    );
    // No selector reached this contract: say what IS in the code that looks like a
    // mint, so "nothing callable here" never reads as "nothing to mint here".
    if (full) {
      const inCode = MINT_SIGNATURES.filter((m) => full.bytecodeSelectors.includes(m.selector.toLowerCase()));
      if (inCode.length) {
        console.log(chalk.yellow(`\n  The code holds ${inCode.length} mint selector(s) the run could not use:`));
        for (const m of inCode.slice(0, 6)) {
          const needs = m.needs === "signature" ? " — needs an off-chain signature (voucher)" : m.needs === "proof" ? " — needs a merkle proof" : "";
          console.log(chalk.gray(`    ${m.selector}  ${m.sig}${needs}`));
        }
        console.log(
          chalk.gray(
            `    Target one directly:  --mint-fn "${inCode[0].sig}" --args-json '[…]'` +
              (inCode[0].needs === "signature" ? "  (the signature comes from the drop's own API)" : "")
          )
        );
      }
    }

    // Nothing callable is a different thing from nothing mintable: a challenge
    // gate lives off-chain, and this is where a user used to be left guessing.
    const gate = siteUrl ? await detectChallengeGate(siteUrl).catch(() => null) : null;
    const gateHint = gate ? challengeGateHint(gate) : null;
    if (gateHint) console.log(chalk.yellow(`\n  ⚠ ${gateHint}`));

    if (full) {
      const named = full.rows.filter((r) => r.signature && r.kind !== "error");
      console.log(
        chalk.gray(
          `\n  The contract dispatches ${full.dispatchTableSize} selector(s): ` +
          `${full.matched} named by an ABI, ${full.namedBySignature} by standard signature, ` +
          `${full.unknownName} unknown · ${full.answered} answered a zero-arg call.`
        )
      );
      if (named.length) {
        console.log(chalk.gray("  Named selectors it dispatches:"));
        for (const r of named) {
          console.log(
            chalk.gray(`    ${r.selector}  ${(r.signature ?? "").padEnd(44)} ${r.probe}`)
          );
        }
      } else {
        console.log(chalk.gray("  No selector on it has a known name — supply an ABI to read them."));
      }
      console.log(
        chalk.gray(
          `\n  Full surface:  npm start -- --selectors ${contract} --chain ${chain.key}\n` +
          `  Add names:     --abi-file <path> | --abi-url <url> | --abi-from-site <site url>\n` +
          `  Know the mint: --mint-fn "mint(string)" --args-json '["…"]' ` +
          `(then --at <time> schedules it)`
        )
      );
    }
    console.log(chalk.gray("  Nothing was sent."));
    return 2;
  }
  printSelectorTable(reports, chain);

  let ranks: number[];
  try {
    ranks = await selectSelectorRanks(reports, opts.select);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`));
    return 2;
  }
  if (!ranks.length) {
    console.log(chalk.gray("\nNo selectors selected. Nothing was sent."));
    return 0;
  }

  // A gated selector needs its proof/signature BEFORE any scheduling wait. If
  // a site is attached, acquire it now that we know a gated selector was picked.
  let proofErr = proofRequirementError(reports, ranks, proof, signature);
  // A bare contract has no site attached — ask for one NOW, only because a
  // gated selector was picked, then probe it the same way as a site target.
  if (proofErr && !siteUrl && process.stdin.isTTY) {
    console.log(chalk.gray(`\n  ${proofErr}`));
    const typed = (await askText("Mint site URL for proof? (blank = cancel): ", "")).trim();
    if (typed) {
      siteUrl = typed;
      console.log(chalk.gray(`  Probing ${siteUrl}…`));
      siteProfile = await probeSiteAuth(siteUrl, 12_000);
      if (siteProfile) {
        console.log(
          chalk.gray(
            `  Auth mechanism: ${siteProfile.kind} — ${siteProfile.evidence.join(" · ")}`
          )
        );
      } else {
        console.log(chalk.yellow("  ⚠ Could not read the site over HTTP."));
      }
    }
  }
  if (proofErr && siteUrl) {
    console.log(chalk.gray(`\n  ${proofErr}`));
    console.log(chalk.gray(`  Fetching proof from the attached site (${siteUrl})…`));
    const profile = siteProfile ?? await probeSiteAuth(siteUrl, 12_000);
    siteProfile = profile;
    if (profile?.kind === "siwe") {
      const consent = opts.siteAuth ||
        (process.stdin.isTTY && (await askYesNo("Sign in to this site now to fetch proof?", true)));
      if (consent) {
        const r = await loginAndDiscover(siteUrl, new Wallet(wallets[0].key), profile, {
          chainId: chain.chainId,
        });
        console.log(chalk.gray(`  ${r.note}`));
        proofTrace.push({
          label: "SIWE login",
          detail: `${r.note}${r.proof?.length ? ` · ${r.proof.length} proof value(s)` : ""}`,
        });
        proof = r.proof;
        signature = r.signature;
      } else {
        proofTrace.push({ label: "SIWE login", detail: "not authorised — no signature was made" });
      }
    } else if (!findBrowserExecutable()) {
      console.log(chalk.yellow(`  ⚠ ${browserInstallHint()}`));
      proofTrace.push({ label: "Browser simulation", detail: browserInstallHint() });
    } else {
      const r = await probeInjectedSite(siteUrl, new Wallet(wallets[0].key), {
        chainId: chain.chainId,
      });
      if (r) console.log(chalk.gray(`  ${r.note}`));
      proofTrace.push({
        label: "Browser simulation",
        detail: r
          ? `${r.note}${r.clickAttempted ? " · connect control clicked" : " · no connect control clicked"}` +
            (r.observed.length ? ` · responses: ${r.observed.join(", ")}` : "")
          : "browser probe returned no result",
      });
      proof = r?.proof;
      signature = r?.signature;
    }
    proofErr = proofRequirementError(reports, ranks, proof, signature);
  }
  let retryProof: ProofRetry | undefined;
  if (proofErr) {
    // Proof can be unavailable because the site has not published it yet, OR
    // because this wallet is not on its allowlist. Say both, then let the user
    // opt into re-probing at fire time — a schedule without proof is otherwise
    // pointless for a gated selector.
    const scheduled = !!opts.at || opts.watchPhase !== null || opts.whenOpen;
    if (scheduled && siteUrl) {
      console.log(
        chalk.yellow(
          `\n  ⚠ ${proofErr}\n` +
            "    Proof may not be published until the phase is live — or this wallet may not be allowlisted.\n" +
            "    You can still schedule and re-probe the site when the mint fires."
        )
      );
      const accept =
        opts.siteAuth || opts.siteBrowser ||
        (process.stdin.isTTY &&
          (await askYesNo("Re-probe this site for proof at fire time?", true)));
      if (accept) {
        retryProof = makeSiteProofRetry(
          siteUrl, new Wallet(wallets[0].key), chain.chainId, siteProfile
        );
        console.log(chalk.green("  ✓ Will re-probe for proof at fire time."));
        proofErr = null;
      }
    }
  }
  if (proofErr) {
    proofTrace.push({
      label: "--proof / --signature",
      detail: `not supplied${proof?.length ? ` (proof has ${proof.length} value(s))` : ""}`,
    });
    const report = reports[ranks[0] - 1];
    console.error(
      chalk.red(
        `\n❌ ${formatProofFailure(proofErr, proofTrace, {
          siteUrl,
          wallet: from,
          limits: report?.limits,
          scheduled: !!opts.at || opts.watchPhase !== null || opts.whenOpen,
        })}\n\nNothing was scheduled or sent.\n`
      )
    );
    return 2;
  }

  // Quantity is settled BEFORE any scheduled wait. With no flag, ask now so
  // the limit check and any adjustment happen while the user is still here.
  if (!opts.quantity && process.stdin.isTTY) {
    const answer = (
      await askText("How many NFTs per selected selector? (blank = 1, or 1:2,3:4): ", "")
    ).trim();
    if (answer) opts.quantity = answer;
  }

  let quantities: { defaultAmount: bigint; perRank: Map<number, bigint> };
  try {
    quantities = parseQuantitySpec(opts.quantity, ranks);
    quantities = await adjustQuantities(reports, ranks, quantities);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`));
    return 2;
  }
  console.log(
    chalk.gray(
      `  quantities: ${ranks.map((r) => `#${r}=${quantities.perRank.get(r) ?? quantities.defaultAmount}`).join(", ")}`
    )
  );

  let atMs: number | undefined;
  if (opts.at) {
    if (!isValidWhen(opts.at)) {
      console.error(
        chalk.red(
          `\n❌ --at "${opts.at}" is not a recognised time. Use ISO 8601, unix seconds/ms, ` +
            `"in 5m", "6h", "6:00", or "26:12:18:18:30".\n`
        )
      );
      return 2;
    }
    atMs = parseWhen(opts.at) * 1000;
    console.log(
      chalk.gray(
        `  Operator-supplied fire time: ${new Date(atMs).toLocaleString()} (local) — ` +
          `each selector is re-probed before firing.`
      )
    );
    await waitForMintTime(new Date(atMs), 0);
  }

  // A contract with an owner-controlled phase has no start timestamp to
  // schedule against: watch the getter and fire when it reaches the chosen
  // phase instead.
  if (opts.watchPhase !== null) {
    const ready = await waitForPhase(contract, chain, opts.watchPhase, {
      rpc: opts.rpc,
      timeoutMs: opts.watchTimeoutMs,
    });
    if (!ready) return 2;
  }

  const rbfEnabled =
    opts.rbf ||
    (process.stdin.isTTY &&
      (await askYesNo("Enable replace-by-fee if a mint has no receipt after 2.5s?", false)));
  const rbf: RbfOptions | undefined = rbfEnabled ? { enabled: true } : undefined;

  // --max-price was accepted by the CLI and ignored on this path, so a capped
  // run could still spend without a ceiling. Resolve it to wei once, per unit
  // quantity, and enforce it on each plan.
  let maxPriceWei: bigint | null = null;
  if (opts.maxPrice) {
    try {
      const spec = parsePriceSpec(opts.maxPrice, Number(numericQty));
      maxPriceWei = spec?.isUnlimited ? null : spec?.maxPriceWei ?? null;
      console.log(chalk.gray(`  Max price: ${spec?.display ?? "unlimited"}`));
    } catch (e: any) {
      console.error(chalk.red(`\n❌ --max-price: ${e?.message ?? e}\n`));
      return 2;
    }
  }
  if (opts.whenOpen) {
    console.log(
      chalk.gray(
        `  --when-open: each selected selector is polled until it simulates clean ` +
          `(and the site, if any, accepts) — up to ${Math.round(opts.openTimeoutMs / 1000)}s per selector.`
      )
    );
  }

  return runSelectedMints(reports, ranks, contract, chain, {
    wallets: opts.wallets,
    yes: opts.yes,
    rbf,
    rpc: opts.rpc,
    amount: quantities.defaultAmount,
    amounts: quantities.perRank,
    proof,
    signature,
    retryProof,
    atMs,
    atGraceMs: opts.atGraceMs,
    maxPriceWei,
    // The merged map, not the raw flag: --mint-fn's positional values live in
    // `explicitArgs.arg0…`, and the send path needs them or it encodes an empty
    // argument and the contract answers "write a formula first".
    explicitArgs: Object.keys(explicitArgs).length ? explicitArgs : undefined,
    whenOpen: opts.whenOpen,
    siteUrl,
    openTimeoutMs: opts.openTimeoutMs,
  });
}
