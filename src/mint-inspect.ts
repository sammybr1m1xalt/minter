// Mint-selector inspector: enumerate every mint-looking function on a contract,
// say what each needs and whether it is open now, then target several of them
// serially. The raw pieces (ABI candidates, param roles, revert classification)
// already existed; this module surfaces them instead of collapsing to one plan.
import chalk from "chalk";
import { noTargetLine, windowDriven } from "./gui-driven";
import { JsonRpcProvider, Wallet, Interface, id as keccakId } from "ethers";
import { CHAINS, explorerTx, formatNative, resolveChain, type ChainProfile } from "./chains";
import { firstAnsweringUrl, resolveRpcsForChain } from "./rpc-resolver";
import {
  fetchAbi, deriveMintCandidates, classifyParam, synthFromAbi, probeAbiCandidate,
  readPriceFromAbi, readPaymentFromRevert, type AbiMintCandidate,
} from "./abi-mint";
import {
  MINT_SIGNATURES, buildGenericMintTx, buildSeaDropGenericTx, detectPrice,
  isPlanBroadcastable, type MintSelector,
} from "./mint-generic";
import { classifyRevert } from "./simulate";
import { buildAbiPlan, exceedsPriceCap, planValueFor } from "./abi-plan";
import { isValidWhen, parseWhen } from "./schedule";
import { fetchSiteLimits } from "./site-limits";
import { waitForReportOpen } from "./when-open";
import { waitForMintTime } from "./timer";
import { parseRpcEndpoints, waitForReceipt } from "./rpc-blast";
import { createRbfMonitor, type RbfOptions } from "./rbf";
import { askText, askYesNo } from "./prompt";
import { loadHotWallets } from "./hot-cli";
import { parseTargetRanks, PROMPT_PICK_LABEL } from "./hot-cli";
import { swallow } from "./swallow";
import { walletStopCode } from "./wallet-gate";
import { rpcProvider } from "./rpc-provider";

// `mintSeaDrop` on the collection is SeaDrop-singleton-only. Targeting it as a
// raw selector from an EOA always reverts OnlyAllowedSeaDrop. The public stage
// that the selector represents is mintPublic on the singleton, which is also
// what buildGenericMintTx uses when it is NOT forced. Keep the literal derived
// from the signature so a typo cannot silently leave the trap in place.
const SEADROP_ENTRY_SELECTOR = keccakId("mintSeaDrop(address,uint256)").slice(0, 10);

export interface SelectorReport {
  rank: number;
  selector: string;
  signature: string;
  cls: string;
  status: string;
  /** Stage liveness, including for selectors whose proof we cannot supply. */
  stage: string;
  /** On-chain start times / phase value, or why none exists. */
  opens: string;
  detail: string;
  price: string;
  /**
   * Null when the price is genuinely unknown ("?" in the table). It used to be
   * 0n, which downstream code cannot tell apart from a free mint.
   */
  priceWei: bigint | null;
  /**
   * Where this row's price came from. A contract-wide getter answers for one
   * function at a time and is only an estimate for the rest; "revert" is the
   * contract stating the required payment for this selector's own calldata;
   * "none" means nothing answered and the cell reads ? rather than 0.0.
   */
  priceSource?: string;
  limits: string;
  limitExceeded: boolean;
  walletLimit: number | null;
  allowlistLimit: number | null;
  mintedTotal: number | null;
  mintedAllowlist: number | null;
  exists: boolean;
  buildable: boolean;
  /** True when the selector came from an ABI rather than the guess catalog. */
  fromAbi: boolean;
  /** True when that selector is actually present in the contract's runtime code. */
  inRuntime: boolean;
  candidate: AbiMintCandidate;
  mintSelector: MintSelector | null;
}

/**
 * Fail-fast check before any scheduling: a proof/signature-gated selector can
 * only be targeted when that off-chain data is already available. The tool
 * never fabricates it, so asking the user to wait for a schedule that can only
 * be skipped is worse than refusing up front.
 */
export function proofRequirementError(
  reports: SelectorReport[],
  ranks: number[],
  proof?: string[],
  signature?: string
): string | null {
  for (const rank of ranks) {
    const r = reports[rank - 1];
    if (!r) continue;
    if (r.cls === "needs merkle proof" && !(proof?.length)) {
      return `#${rank} ${r.selector} (${r.signature}) needs a merkle proof — none available (--proof).`;
    }
    if (r.cls === "needs signature / third-party" && !signature) {
      return `#${rank} ${r.selector} (${r.signature}) needs a mint signature — none available (--signature).`;
    }
  }
  return null;
}

/** Turn an ABI candidate into a synthesizable MintSelector when possible. */
function toMintSelector(c: AbiMintCandidate): MintSelector | null {
  const args: MintSelector["args"] = [];
  for (const input of c.inputs) {
    const role = classifyParam(input.name, input.type);
    if (role === "unknown") return null;
    args.push(
      role === "recipient" ? "to"
        : role === "quantity" ? "amount"
          : role === "tokenId" ? "id"
            : role === "proof" ? "proof"
              : role === "signature" ? "signature"
                : "data"
    );
  }
  const needs = args.includes("proof") ? "proof" : args.includes("signature") ? "signature" : undefined;
  return { sig: c.signature, selector: c.selector, args, needs, weight: 1 };
}

/** A candidate for a catalog-only selector (no verified ABI needed). */
function catalogCandidate(s: MintSelector): AbiMintCandidate {
  const iface = new Interface([`function ${s.sig} payable`]);
  const fn = iface.fragments[0] as any;
  return {
    name: fn.name,
    signature: s.sig,
    selector: s.selector,
    inputs: (fn.inputs ?? []).map((i: any) => ({ name: i.name, type: i.type, internalType: i.internalType })),
    stateMutability: "payable",
    payable: true,
  };
}

function classifyCandidate(c: AbiMintCandidate): string {
  const roles = c.inputs.map((i) => classifyParam(i.name, i.type));
  if (roles.includes("proof")) return "needs merkle proof";
  if (roles.includes("signature")) return "needs signature / third-party";
  if (roles.includes("unknown")) return "structured / unclassifiable";
  return "public-shaped (no proof)";
}

/**
 * Read whatever timing the contract actually exposes. Many contracts have no
 * start timestamp at all — an owner flips a phase enum — so the honest answer
 * may be "owner-controlled, no on-chain time".
 */
async function readOpensInfo(
  address: string,
  provider: JsonRpcProvider,
  abi: any[]
): Promise<string> {
  if (!abi.length) return "no verified ABI — timing unknown";
  const iface = new Interface(abi);
  const parts: string[] = [];
  const viewFns = iface.fragments.filter(
    (f) =>
      f.type === "function" &&
      ((f as any).stateMutability === "view" || (f as any).stateMutability === "pure") &&
      f.inputs.length === 0
  ) as any[];

  for (const g of viewFns.filter((f) =>
    /^uint/.test(f.outputs?.[0]?.type ?? "") &&
    /start|open|begin|sale|time|at$/i.test(f.name) &&
    !/ended|reveal|firstrequest|owner|callback|cooldown|delay/i.test(f.name)
  ).slice(0, 8)) {
    try {
      const raw = await provider.call({ to: address, data: iface.encodeFunctionData(g.name, []) });
      const v = iface.decodeFunctionResult(g.name, raw)[0];
      if (typeof v !== "bigint") continue;
      const n = Number(v);
      parts.push(
        n === 0
          ? `${g.name}: not set`
          : n > 1_000_000_000 && n < 10_000_000_000
            ? `${g.name}: ${new Date(n * 1000).toISOString()}`
            : `${g.name}: ${n}`
      );
    } catch (e) {
      swallow(e, "mint-inspect.ts:readOpensInfo");
      // A getter that exists but reverts says nothing about timing.
    }
  }
  for (const g of viewFns.filter((f) =>
    /^(phase|currentPhase|stage|currentStage|salePhase|saleState|state)$/i.test(f.name)
  ).slice(0, 2)) {
    try {
      const raw = await provider.call({ to: address, data: iface.encodeFunctionData(g.name, []) });
      const v = iface.decodeFunctionResult(g.name, raw)[0];
      parts.push(`${g.name}: ${typeof v === "bigint" ? v.toString() : v}`);
    } catch (e) {
      swallow(e, "mint-inspect.ts:readOpensInfo");
      // Ignore unreadable phase getters.
    }
  }
  return parts.length ? parts.join(" · ") : "no on-chain start time (phase may be owner-controlled)";
}

/** Poll a `phase()`-style getter until it reaches `target`. Read-only. */
export async function waitForPhase(
  address: string,
  chain: ChainProfile,
  target: number,
  opts: { rpc?: string[]; timeoutMs?: number; intervalMs?: number } = {}
): Promise<boolean> {
  const urls = resolveRpcsForChain(chain.key, opts.rpc ?? []).urls;
  if (!urls.length) throw new Error("no RPC configured for the watch");
  // A dead first endpoint is not a contract that reverts: read through one that
    // answers, and only fall back to urls[0] when nobody does.
    const primary = (await firstAnsweringUrl(urls, chain.chainId)) ?? urls[0];
    const provider = rpcProvider(primary, chain.chainId, { staticNetwork: true });
  const iface = new Interface(["function phase() view returns (uint8)"]);
  const data = iface.encodeFunctionData("phase", []);
  const deadline = Date.now() + (opts.timeoutMs ?? 3_600_000);
  const interval = opts.intervalMs ?? 2000;
  try {
    for (;;) {
      try {
        const raw = await provider.call({ to: address, data });
        const value = Number(iface.decodeFunctionResult("phase", raw)[0]);
        if (value === target) {
          console.log(chalk.green(`  ✓ phase() is now ${target} — proceeding.`));
          return true;
        }
        console.log(chalk.gray(`  … waiting: phase() = ${value}, want ${target}`));
      } catch (e: any) {
        console.log(chalk.gray(`  … phase() unreadable (${e?.shortMessage ?? e?.message ?? e})`));
      }
      if (Date.now() >= deadline) {
        console.log(chalk.yellow("  ⚠ phase watch timed out — nothing was sent."));
        return false;
      }
      await new Promise((r) => setTimeout(r, interval));
    }
  } finally {
    provider.destroy();
  }
}

interface WalletLimitInfo {
  text: string;
  walletLimit: number | null;
  allowlistLimit: number | null;
  mintedTotal: number | null;
  mintedAllowlist: number | null;
  publicExceeded: boolean;
  allowlistExceeded: boolean;
}

/** Read per-wallet limit getters and compare them with the requested amount. */
async function readWalletLimits(
  address: string,
  provider: JsonRpcProvider,
  abi: any[],
  from: string,
  quantity: bigint
): Promise<WalletLimitInfo> {
  const empty: WalletLimitInfo = {
    text: "no per-wallet limit getter", walletLimit: null, allowlistLimit: null,
    mintedTotal: null, mintedAllowlist: null, publicExceeded: false, allowlistExceeded: false,
  };
  if (!abi.length) return { ...empty, text: "no verified ABI — limits unknown" };
  const iface = new Interface(abi);
  const values: Record<string, any> = {};
  for (const name of ["walletLimit", "allowlistLimit", "mintedBy"]) {
    if (!iface.fragments.some((f) => f.type === "function" && (f as any).name === name)) continue;
    try {
      const data = iface.encodeFunctionData(name, name === "mintedBy" ? [from] : []);
      const raw = await provider.call({ to: address, data });
      values[name] = iface.decodeFunctionResult(name, raw);
    } catch (e) {
      swallow(e, "mint-inspect.ts:readWalletLimits");
      // A getter that reverts gives no limit information.
    }
  }
  if (!Object.keys(values).length) return empty;

  const num = (v: any): number | null => {
    if (v == null) return null;
    const n = Number(typeof v === "bigint" ? v : v[0]);
    return Number.isFinite(n) ? n : null;
  };
  const walletLimit = num(values.walletLimit?.[0]);
  const allowlistLimit = num(values.allowlistLimit?.[0]);
  const minted = values.mintedBy
    ? { total: Number(values.mintedBy[0]), allowlist: Number(values.mintedBy[1]) }
    : null;
  const parts: string[] = [];
  if (walletLimit != null) parts.push(`walletLimit=${walletLimit}`);
  if (allowlistLimit != null) parts.push(`allowlistLimit=${allowlistLimit}`);
  if (minted) {
    parts.push(`mintedBy(${from.slice(0, 8)}…): total=${minted.total}, allowlist=${minted.allowlist}`);
  }
  let publicExceeded = false;
  let allowlistExceeded = false;
  if (walletLimit != null && minted) {
    const left = walletLimit - minted.total;
    parts.push(left >= Number(quantity) ? `public: ${left} left` : `public: need ${quantity}, only ${left} left`);
    publicExceeded = left < Number(quantity);
  }
  if (allowlistLimit != null && minted) {
    const left = allowlistLimit - minted.allowlist;
    parts.push(
      left >= Number(quantity) ? `allowlist: ${left} left` : `allowlist: need ${quantity}, only ${left} left`
    );
    allowlistExceeded = left < Number(quantity);
  }
  return {
    text: parts.join(" · "),
    walletLimit, allowlistLimit,
    mintedTotal: minted?.total ?? null,
    mintedAllowlist: minted?.allowlist ?? null,
    publicExceeded, allowlistExceeded,
  };
}

/** Read-only re-check just before a scheduled broadcast. */
export async function selectorIsLive(
  address: string,
  chain: ChainProfile,
  from: string,
  report: SelectorReport,
  opts: { rpc?: string[]; amount?: bigint; proof?: string[]; signature?: string } = {}
): Promise<{ live: boolean; reason: string }> {
  const urls = resolveRpcsForChain(chain.key, opts.rpc ?? []).urls;
  if (!urls.length) return { live: false, reason: "no RPC" };
  // A dead first endpoint is not a contract that reverts: read through one that
    // answers, and only fall back to urls[0] when nobody does.
    const primary = (await firstAnsweringUrl(urls, chain.chainId)) ?? urls[0];
    const provider = rpcProvider(primary, chain.chainId, { staticNetwork: true });
  try {
    const synth = synthFromAbi(report.candidate, {
      to: from,
      amount: opts.amount ?? 1n,
      tokenId: 0n,
      proof: opts.proof,
      signature: opts.signature,
    });
    if (!synth.ok) return { live: false, reason: synth.reason ?? "cannot build calldata" };
    const probe = await probeAbiCandidate(
      address, provider, report.candidate, synth.args ?? [], from, report.priceWei ?? 0n
    );
    if (probe.wouldSucceed) return { live: true, reason: "simulation succeeded" };
    if (!probe.exists) return { live: false, reason: probe.error ?? "selector absent" };
    return { live: false, reason: classifyRevert(probe.error)?.label ?? probe.error ?? "reverted" };
  } finally {
    provider.destroy();
  }
}

/**
 * Enumerate and probe all mint-looking selectors. `from` is the wallet used
 * for the read-only eth_call simulation; nothing is broadcast here.
 */
export async function inspectMintSelectors(
  address: string,
  chain: ChainProfile,
  from: string,
  opts: {
    apiKey?: string; rpc?: string[]; amount?: bigint; timeoutMs?: number;
    proof?: string[]; signature?: string;
    /** Operator-supplied argument values for parameters this tool cannot derive
     *  (permit ids, expiries, terms ids) — keyed by ABI parameter name. */
    explicitArgs?: Record<string, string>;
    /** ABI supplied by the caller (--abi-file / --abi-url); wins over explorer lookups. */
    suppliedAbi?: any[];
    /** Selectors the contract really dispatches, when known. Catalog entries outside
     *  this set are reported as not-dispatched instead of being probed as stages. */
    dispatched?: Set<string>;
    /** Site that owns the contract. Its published limits (playerCap, supply,
     *  accepting) are reported next to the on-chain ones, labelled as published. */
    siteUrl?: string | null;
  } = {}
): Promise<SelectorReport[]> {
  const amount = opts.amount ?? 1n;
  const urls = resolveRpcsForChain(chain.key, opts.rpc ?? []).urls;
  if (!urls.length) return [];
  // A dead first endpoint is not a contract that reverts: read through one that
    // answers, and only fall back to urls[0] when nobody does.
    const primary = (await firstAnsweringUrl(urls, chain.chainId)) ?? urls[0];
    const provider = rpcProvider(primary, chain.chainId, { staticNetwork: true });
  try {
    const supplied = Array.isArray(opts.suppliedAbi) && opts.suppliedAbi.length
      ? opts.suppliedAbi
      : null;
    const got = supplied
      ? { abi: supplied, source: "supplied" as any }
      : await fetchAbi(chain.chainId, address, {
          etherscanKey: opts.apiKey,
          timeoutMs: opts.timeoutMs ?? 8000,
        });
    const abi = got.abi ?? [];
    const entries: Array<{ candidate: AbiMintCandidate; ms: MintSelector | null; source: "abi" | "catalog" }> = [];
    const seen = new Set<string>();
    for (const c of deriveMintCandidates(abi)) {
      entries.push({ candidate: c, ms: toMintSelector(c), source: "abi" });
      seen.add(c.selector.toLowerCase());
    }
    // The hardcoded catalog still probes contracts with no verified ABI — but only
    // for selectors the contract actually dispatches. Probing a signature the
    // implementation never installed ("buy(uint256)" on a contract whose buy takes
    // seven args) reports a phantom stage and hides the real entry point.
    const dispatched = opts.dispatched && opts.dispatched.size ? opts.dispatched : null;
    let catalogSkipped = 0;
    for (const s of MINT_SIGNATURES) {
      if (seen.has(s.selector.toLowerCase())) continue;
      if (dispatched && !dispatched.has(s.selector.toLowerCase())) {
        catalogSkipped++;
        continue;
      }
      entries.push({ candidate: catalogCandidate(s), ms: s, source: "catalog" });
      seen.add(s.selector.toLowerCase());
    }
    if (catalogSkipped) {
      console.log(chalk.gray(
        `  ${catalogSkipped} catalog signature(s) skipped — that constant is not in this contract's code`
      ));
    }

    // ABI path first (names + types are known), then the derived/seed probe with
    // the dispatch table as the filter. The old code ran the eleven-name list on
    // the no-ABI path only, so an unverified contract with a getter called
    // anything else reported an unknown price on every row.
    let priceInfo: { price: bigint; getter?: string; reader?: string } | null = abi.length
      ? await readPriceFromAbi(address, provider, abi, amount)
      : null;
    if (!priceInfo) {
      const guessed = await detectPrice(address, provider, amount, {
        abi: abi.length ? abi : null,
        dispatched,
        // priceOf(address) prices THIS wallet; without it the reader is probed with
        // 0x…0001 and the answer belongs to nobody.
        from,
      }).catch(() => null);
      if (guessed) priceInfo = { price: guessed.price, getter: `${guessed.reader} (${guessed.source})` };
    }
    const price = priceInfo?.price ?? 0n;
    const opens = await readOpensInfo(address, provider, abi);
    const limits = await readWalletLimits(address, provider, abi, from, amount);
    // The contract is not the whole story: a site can cap pulls per wallet with
    // no corresponding getter (ScrapCage: playerCap 5/day, invisible on-chain).
    // Reported as published, and never merged into the on-chain numbers.
    if (opts.siteUrl) {
      const site = await fetchSiteLimits(opts.siteUrl, from, { timeoutMs: 5000 }).catch((e: any) => ({
        ok: false,
        text: `site limits unavailable: ${e?.message ?? e}`,
        packs: [],
        wallet: null,
      }));
      limits.text = `${limits.text} · ${site.text}`;
    }

    const reports: SelectorReport[] = [];
    // Probe every catalog entry. The previous 24-entry cap silently hid any
    // selector whose rank sat past the cut, so a contract could report "no
    // selectors" while a live mint sat at #25.
    for (const { candidate, ms, source } of entries) {
      const cls = classifyCandidate(candidate);
      const synth = synthFromAbi(candidate, {
        to: from, amount, tokenId: 0n, proof: opts.proof, signature: opts.signature,
        explicitArgs: opts.explicitArgs,
      });

      // Price is a property of the selector, not of the contract. The table
      // used to read one getter once (readPriceFromAbi) and stamp that number
      // on every row — 0.0 on all of them when no known getter answered, even
      // with payable functions in the list. Ask the contract about this
      // calldata first; fall back to the shared getter as a labelled estimate.
      let rowPrice = price;
      let priceSource = priceInfo ? `getter:${(priceInfo as any).getter ?? (priceInfo as any).reader ?? "price"}` : "none";
      if (candidate.payable && synth.ok) {
        try {
          const payIface = new Interface([`function ${candidate.signature} payable`]);
          const paid = await readPaymentFromRevert(
            address, provider,
            payIface.encodeFunctionData(candidate.name, synth.args ?? []),
            from, { abi }
          );
          if (paid) {
            rowPrice = paid.price;
            priceSource = paid.error ? `revert:${paid.error}` : "revert";
          }
        } catch (e) {
          swallow(e, "mint-inspect.ts:inspectMintSelectors");
          // Keep the contract-level estimate; it is labelled as such.
        }
      }
      if (!synth.ok) {
        // The ABI says the function exists; we cannot supply its real proof.
        // A READ-ONLY probe with a dummy proof tells us whether the stage is
        // open: "not eligible / invalid merkle" means it is live and only the
        // proof is missing; "not active / not started" means it opens later.
        let stage = "UNKNOWN";
        const dummy = synthFromAbi(candidate, {
          to: from,
          amount,
          tokenId: 0n,
          proof: opts.proof ?? ["0x" + "00".repeat(32)],
          signature: opts.signature ?? "0x" + "00".repeat(65),
          explicitArgs: opts.explicitArgs,
        });
        if (dummy.ok) {
          // Decode the custom error from the ABI, not just ethers' generic
          // "unknown custom error" text — NotOnAllowlist() means the stage is
          // live and only the proof is missing, WrongPhase() means it is not.
          const iface = new Interface([
            ...(abi.length ? abi : []),
            `function ${candidate.signature}${candidate.payable ? " payable" : ""}`,
          ]);
          const callData = iface.encodeFunctionData(candidate.signature, dummy.args ?? []);
          try {
            await provider.call({ to: address, from, data: callData, value: rowPrice });
            stage = "LIVE (dummy proof passed — verify)";
          } catch (e: any) {
            const raw = e?.data ?? e?.info?.error?.data ?? e?.error?.data;
            let errorName = "";
            try {
              errorName = iface.parseError(raw)?.name ?? "";
            } catch (e) {
              swallow(e, "mint-inspect.ts:exists");
              // Older ABI or an error the interface does not know.
            }
            const text = `${errorName} ${e?.reason ?? e?.shortMessage ?? ""}`;
            if (/notonallowlist|invalidmerkle|noteligible|invalidproof/i.test(text)) {
              stage = "LIVE (needs your proof/signature)";
            } else if (/wrongphase|notactive|notstarted|closed/i.test(text)) {
              stage = "NOT ACTIVE (wrong phase)";
            } else {
              const pattern = classifyRevert(text);
              stage =
                pattern?.label === "wallet not eligible" ||
                pattern?.label === "signature invalid or expired"
                  ? "LIVE (needs your proof/signature)"
                  : pattern?.label === "sale not active" || pattern?.label === "sale has not started"
                    ? "NOT ACTIVE (opens later)"
                    : pattern?.label === "sale has ended"
                      ? "ENDED"
                      : errorName
                        ? `GATED (${errorName})`
                        : "GATED";
            }
          }
        }
        reports.push({
          rank: 0, selector: candidate.selector, signature: candidate.signature, cls,
          status: "GATED", stage, opens,
          limits: limits.text,
          limitExceeded: cls === "needs merkle proof" ? limits.allowlistExceeded : limits.publicExceeded,
          walletLimit: limits.walletLimit, allowlistLimit: limits.allowlistLimit,
          mintedTotal: limits.mintedTotal, mintedAllowlist: limits.mintedAllowlist,
          detail: synth.reason ?? "cannot build calldata",
          price: priceSource === "none" ? "?" : formatNative(rowPrice, chain.chainId),
          priceWei: priceSource === "none" ? null : rowPrice, priceSource,
          exists: true, buildable: false,
          fromAbi: source === "abi",
          inRuntime: source === "abi" || (dispatched ? dispatched.has(candidate.selector.toLowerCase()) : true),
          candidate, mintSelector: ms,
        });
        continue;
      }
      const probe = await probeAbiCandidate(address, provider, candidate, synth.args ?? [], from, rowPrice);
      let status: string;
      let detail: string;
      if (probe.wouldSucceed) {
        status = "ACTIVE";
        detail = "simulated successfully from this wallet";
      } else if (probe.exists) {
        // The supplied ABI knows errors the generic decoder does not. Without
        // this, a role-gated mint reads "execution reverted (unknown custom
        // error)" instead of naming the missing role.
        const named = decodeRevertWithAbi(abi, probe.revertData);
        const pattern = classifyRevert(named ? named.name : probe.error);
        if (named && /AccessControlUnauthorizedAccount|AccessControlBadConfirmation/i.test(named.name)) {
          // A role check means this function is not a public mint at all.
          status = "GATED";
          detail = `needs an operator role (${named.name}${named.args ? `(${named.args})` : ""})`;
        } else {
          status = pattern?.label ? pattern.label.toUpperCase() : "GATED";
          detail = named
            ? `${named.name}${named.args ? `(${named.args})` : ""}`
            : probe.error ?? "reverted";
        }
      } else {
        status = "UNKNOWN";
        detail = probe.error ?? "no answer — selector may be absent";
      }
      reports.push({
        rank: 0, selector: candidate.selector, signature: candidate.signature, cls,
        status,
        stage: status === "ACTIVE" ? "LIVE (simulated)" : status,
        opens,
        limits: limits.text,
        limitExceeded: cls === "needs merkle proof" ? limits.allowlistExceeded : limits.publicExceeded,
        walletLimit: limits.walletLimit, allowlistLimit: limits.allowlistLimit,
        mintedTotal: limits.mintedTotal, mintedAllowlist: limits.mintedAllowlist,
        detail,
        price: priceSource === "none" ? "?" : formatNative(rowPrice, chain.chainId),
        priceWei: priceSource === "none" ? null : rowPrice, priceSource,
        exists: probe.exists || abi.length > 0,
        // Buildable means "we can encode this right now", which is what the
        // send path needs. A catalog hit encodes through buildGenericMintTx; an
        // ABI row encodes through synthFromAbi from the same args that were just
        // simulated. Anything else is not buildable, and says why in `detail`.
        buildable: ms != null || (source === "abi" && synth.ok),
        fromAbi: source === "abi",
        inRuntime: source === "abi" || (dispatched ? dispatched.has(candidate.selector.toLowerCase()) : true),
        candidate, mintSelector: ms,
      });
    }

    for (const r of reports) {
      if (r.limitExceeded) {
        r.status = "LIMIT EXCEEDED";
        r.stage = "LIMIT EXCEEDED";
        r.detail = `${r.detail} · ${r.limits}`;
      }
    }
    rankMintReports(reports);
    return reports;
  } finally {
    provider.destroy();
  }
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function printSelectorTable(reports: SelectorReport[], chain: ChainProfile): void {
  console.log(chalk.bold.white(`\nMint selectors on ${chain.name} (${reports.length} found)`));
  console.log(chalk.gray("  # | selector | function | class | status | stage | price | note"));
  for (const r of reports) {
    console.log(
      `  ${String(r.rank).padStart(2)} | ${r.selector} | ${clip(r.signature, 36).padEnd(36)} | ` +
        `${clip(r.cls, 22).padEnd(22)} | ${clip(r.status, 14).padEnd(14)} | ` +
        `${clip(r.stage, 32).padEnd(32)} | ${r.price} | ${clip(r.detail, 50)}`
    );
  }
  const sources = [...new Set(reports.map((r) => r.priceSource).filter(Boolean))] as string[];
  if (sources.length) {
    const describe = (src: string) =>
      src === "revert" || src.startsWith("revert:")
        ? `contract-reported required payment${src.includes(":") ? ` (${src.split(":")[1]})` : ""}`
        : src === "none"
          ? "unknown — no price getter answered and no payment error observed (? = not 0)"
          : `shared getter ${src.split(":")[1]} (an estimate for other selectors)`;
    console.log(chalk.gray(`  Price source: ${sources.map(describe).join(" · ")}`));
  }
  console.log(chalk.gray(`  Opens: ${reports[0]?.opens ?? "unknown"}`));
  console.log(chalk.gray(`  Limits: ${reports[0]?.limits ?? "unknown"}`));
  console.log(
    chalk.gray(
      "  Status is a READ-ONLY simulation from this wallet, not a promise: 'not active' can open later; " +
        "proof/signature selectors need data this tool never fabricates."
    )
  );
}

/**
 * Order candidate mints so the ones that demonstrably exist come first.
 *
 * Ranking purely by status put a GATED selector above a live one: on the PressINK
 * contract `claim(uint256[])` (which needs token ids nobody has) ranked #1 while
 * `mint(uint256)` — a payable call that simulates cleanly — ranked #4 as UNKNOWN.
 * Provenance wins over label: a selector the contract really dispatches outranks
 * one that only exists in the guess catalog, then status, then payable, then the
 * simpler signature.
 */
/**
 * Name a revert against the contract's own ABI.
 *
 * The generic decoder in mint-generic knows a handful of well-known errors, so a
 * role check on ScrapCage's workshop ABI (AccessControlUnauthorizedAccount) came
 * out as "execution reverted (unknown custom error)" — unactionable — even
 * though the site publishes the error signature.
 */
export function decodeRevertWithAbi(
  abi: any[],
  revertData?: string
): { name: string; args: string } | null {
  if (!revertData || !abi?.length) return null;
  try {
    const parsed = new Interface(abi as any).parseError(revertData);
    if (!parsed) return null;
    const args = (parsed.args ?? []).map((a: any) => String(a));
    return { name: parsed.name, args: args.join(", ") };
  } catch (e) {
    swallow(e, "mint-inspect.ts:args");
    return null;
  }
}

export function rankMintReports(reports: SelectorReport[]): void {
  const order: Record<string, number> = {
    ACTIVE: 0, "SALE NOT ACTIVE": 1, "SALE HAS NOT STARTED": 1,
    "LIMIT EXCEEDED": 2, "SALE HAS ENDED": 3, "WALLET NOT ELIGIBLE": 3,
    "MAX SUPPLY EXCEEDED": 3, "STAGE SUPPLY EXCEEDED": 3,
    "QUANTITY EXCEEDS THE PER-WALLET CAP": 3, "INVALID MINT QUANTITY": 3,
    "PRICE CHANGED SINCE THE PAYLOAD WAS BUILT": 3,
    "SIGNATURE INVALID OR EXPIRED": 3, "MINT NOT AUTHORISED": 3,
    GATED: 4, UNKNOWN: 5,
  };
  const key = (r: SelectorReport) =>
    (r.inRuntime ? 0 : 1) * 10000 +
    (r.fromAbi ? 0 : 1) * 1000 +
    (order[r.status] ?? 6) * 100 +
    (r.candidate.payable ? 0 : 1) * 10 +
    Math.min(r.candidate.inputs.length, 9);
  reports.sort((a, b) => key(a) - key(b) || a.selector.localeCompare(b.selector));
  reports.forEach((r, i) => (r.rank = i + 1));
}

/** Resolve a rank spec interactively or from --select. */
export async function selectSelectorRanks(
  reports: SelectorReport[],
  spec?: string | null,
  hint?: string
): Promise<number[]> {
  if (hint) console.log(chalk.gray(`  ${hint}`));
  if (spec) return parseTargetRanks(spec, reports.length, "--select");
  if (!process.stdin.isTTY) {
    // A window has a menu on screen — this very table, ticked — so having no
    // terminal is not a failure there. In a pipe it is: say which flag works.
    const cue = noTargetLine(reports.length, windowDriven(), "selectors", "--select <ranks> (or 1,3 / 1-3 / all)");
    console.log((cue.refusal ? chalk.red : chalk.gray)(` ${cue.line}`));
    if (!cue.refusal) return [];
    throw new Error("no TTY: pass --select <ranks> to target selectors headlessly");
  }
  for (;;) {
    const raw = (
      await askText("target which selectors? (1,3 / 1-3 / all), blank = none", "")
    ).trim();
    if (!raw || /^none$/i.test(raw)) return [];
    try {
      return parseTargetRanks(raw, reports.length, PROMPT_PICK_LABEL);
    } catch (e: any) {
      console.log(chalk.red(`  ✗ ${e?.message ?? e}`));
    }
  }
}

/** Build and send one plan per chosen selector, in order, reporting each. */
export async function runSelectedMints(
  reports: SelectorReport[],
  ranks: number[],
  address: string,
  chain: ChainProfile,
  opts: {
    /** NFTs per selector (default 1) and per-rank overrides. */
    amount?: bigint;
    amounts?: Map<number, bigint>;
    /** Off-chain mint data, supplied by the operator or discovered from a site. */
    proof?: string[];
    signature?: string;
    /** Values the operator supplied for parameters this tool cannot derive. */
    explicitArgs?: Record<string, string>;
    /**
     * Hard ceiling on what a single transaction may spend, from --max-price.
     * The selector path used to ignore the flag entirely: the report printed a
     * table and the send went out with no cap at all.
     */
    maxPriceWei?: bigint | null;
    /**
     * Re-probe the site for proof at fire time. Used when proof was unavailable
     * at schedule time (a phase-locked site, or a wallet not yet allowlisted).
     */
    retryProof?: () => Promise<{ proof?: string[]; signature?: string; note: string }>;
    wallets?: string | null;
    yes?: boolean;
    rbf?: RbfOptions;
    rpc?: string[];
    /** Operator-supplied fire time (unix seconds); re-checks liveness first. */
    atMs?: number;
    atGraceMs?: number;
    /** --when-open: poll until the selector simulates clean AND the site accepts. */
    whenOpen?: boolean;
    /** Site that fronts the contract — its `accepting`/supply gate the wait. */
    siteUrl?: string | null;
    /** How long to keep polling for an open mint (default 30 min). */
    openTimeoutMs?: number;
    openPollMs?: number;
  } = {}
): Promise<number> {
  const defaultAmount = opts.amount ?? 1n;
  // Mutable: a fire-time re-probe may supply proof that was not available when
  // the schedule was set.
  let proof = opts.proof;
  let signature = opts.signature;
  const wallets = await loadHotWallets(opts.wallets);
  if (!wallets) return walletStopCode();
  const urls = resolveRpcsForChain(chain.key, opts.rpc ?? []).urls;
  if (!urls.length) {
    console.error(chalk.red("\n❌ No RPC configured — nothing was sent."));
    return 2;
  }
  const extraSelectors = reports.map((r) => r.mintSelector).filter(Boolean) as MintSelector[];
  let sent = 0;
  let cancelled = 0;
  let failed = 0;

  for (let i = 0; i < ranks.length; i++) {
    const rank = ranks[i];
    const report = reports[rank - 1];
    const amount = opts.amounts?.get(rank) ?? defaultAmount;
    const wallet = wallets[i % wallets.length];
    console.log(
      chalk.bold.white(
        `\n── selector ${i + 1}/${ranks.length}: ${report.selector} ${report.signature} · ${amount} NFT(s) ──`
      )
    );
    if (!report.buildable) {
      failed++;
      console.log(chalk.yellow(`  ⚠ cannot build calldata: ${report.detail} — moving on.`));
      continue;
    }
    {
      // Recompute against THIS selector's quantity (per-rank overrides change it).
      const isAllowlist = report.cls === "needs merkle proof";
      const limit = isAllowlist ? report.allowlistLimit : report.walletLimit;
      const used = isAllowlist ? report.mintedAllowlist : report.mintedTotal;
      if (limit != null && used != null && Number(amount) > limit - used) {
        failed++;
        console.log(
          chalk.yellow(
            `  ⚠ quantity ${amount} exceeds the on-chain limit (${limit} total, ${used} used) for ${report.selector} — moving on.`
          )
        );
        continue;
      }
    }
    // Proof may have been unavailable when the schedule was set (site had not
    // published it, or the wallet was not yet eligible). This is the fire time
    // — ask the site again before building anything.
    const missingProof = proofRequirementError([report], [rank], proof, signature);
    if (missingProof && opts.retryProof) {
      console.log(chalk.gray(`  ${missingProof} — re-probing the site at fire time…`));
      const r = await opts.retryProof();
      console.log(chalk.gray(`  ${r.note}`));
      proof = r.proof;
      signature = r.signature;
    }
    const stillMissing = proofRequirementError([report], [rank], proof, signature);
    if (stillMissing) {
      failed++;
      console.log(chalk.yellow(`  ⚠ ${stillMissing} — moving on.`));
      continue;
    }

    // A gated selector (owner-controlled phase, future timestamp) is NOT a
    // hard cancel when the operator asked to schedule. Build + simulate once
    // per attempt and retry only while the revert is a timing/phase gate.
    // --at uses its bounded grace; interactive runs can schedule inline.
    // A forced selector opts out of buildGenericMintTx's SeaDrop shortcut by
    // design — which is exactly what makes mintSeaDrop revert. Use the public
    // singleton plan for that one selector so it can be scheduled and sent.
    // --when-open: no start timestamp and no phase getter to watch, so the only
    // evidence of "open" is the call starting to succeed (plus, when a site
    // fronts the contract, the site accepting with supply left). Polled here —
    // BEFORE the plan is built — so the transaction that goes out is the one
    // built from state that was actually open.
    if (opts.whenOpen) {
      console.log(chalk.gray(`  --when-open: polling ${report.selector} until it simulates clean…`));
      const gate = await waitForReportOpen({
        report,
        probe: () =>
          selectorIsLive(address, chain, wallet.address, report, {
            rpc: opts.rpc,
            amount,
            proof,
            signature,
          }),
        site: opts.siteUrl
          ? () => fetchSiteLimits(opts.siteUrl!, wallet.address, { timeoutMs: 5000 }).catch(() => null)
          : null,
        timeoutMs: opts.openTimeoutMs,
        pollMs: opts.openPollMs,
        log: (line) => console.log(chalk.gray(line)),
      });
      if (!gate.opened) {
        failed++;
        console.log(
          chalk.yellow(
            `  ⚠ ${report.selector} did not open${gate.terminal ? "" : ` within ${Math.round(gate.waitedMs / 1000)}s`}: ${gate.reason} — moving on.`
          )
        );
        continue;
      }
      console.log(chalk.green(`  ✓ open after ${gate.polls} poll(s): ${gate.reason}`));
    }

    const seaDropEntry = report.selector.toLowerCase() === SEADROP_ENTRY_SELECTOR.toLowerCase();
    if (seaDropEntry) {
      console.log(
        chalk.gray(
          "  ↳ mintSeaDrop is callable only by the SeaDrop singleton — routing to mintPublic on the singleton."
        )
      );
    }
    const graceDeadline = opts.atMs != null ? Date.now() + (opts.atGraceMs ?? 120_000) : 0;
    let plan: Awaited<ReturnType<typeof buildGenericMintTx>> | null = null;
    for (;;) {
      // Same rule as the read paths: a screen that reads through a dead endpoint
    // reports a healthy contract as an EOA.
    const buildProvider = rpcProvider((await firstAnsweringUrl(urls, chain.chainId)) ?? urls[0], chain.chainId, { staticNetwork: true });
      const forced = () => buildGenericMintTx(address, buildProvider, wallet.address, amount, {
        forceSelector: report.selector,
        extraSelectors,
        proof,
        signature,
      });
      // A row that came from the contract's own ABI is built by the same encoder
      // that produced its simulation. Otherwise a signature outside the hardcoded
      // catalog is inspectable and unsendable at the same time.
      const fromAbiRow = report.fromAbi && report.candidate;
      if (seaDropEntry) {
        plan = (await buildSeaDropGenericTx(address, buildProvider, wallet.address, amount)) ?? (await forced());
      } else if (fromAbiRow) {
        const decided = planValueFor({
          payable: !!report.candidate!.payable,
          priceWei: report.priceWei,
          explicitArgs: opts.explicitArgs,
          amount,
        });
        if (!decided.ok) {
          failed++;
          console.log(chalk.yellow(`  ⚠ ${decided.reason} — moving on.`));
          plan = null;
          buildProvider.destroy();
          break;
        }
        plan = await buildAbiPlan({
          contract: address,
          provider: buildProvider,
          from: wallet.address,
          candidate: report.candidate!,
          amount,
          value: decided.value,
          proof,
          signature,
          explicitArgs: opts.explicitArgs,
        });
      } else {
        plan = await forced();
      }
      buildProvider.destroy();
      if (plan && isPlanBroadcastable(plan)) break;
      const why =
        plan?.simulationError ?? plan?.screen.findings.map((f) => f.code).join(", ") ?? "no plan";
      const retryable = !!classifyRevert(why)?.retryable;

      if (!retryable) {
        failed++;
        console.log(chalk.yellow(`  ⚠ pre-mint screen blocked ${report.selector}: ${why} — moving on.`));
        plan = null;
        break;
      }

      if (opts.atMs != null) {
        if (Date.now() >= graceDeadline) {
          failed++;
          console.log(chalk.yellow(`  ⚠ ${report.selector} still not open (${why}) — moving on.`));
          plan = null;
          break;
        }
        console.log(chalk.gray(`  … ${report.selector} not open yet (${why}); retrying…`));
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }

      if (process.stdin.isTTY) {
        console.log(chalk.yellow(`  ⚠ ${report.selector} not open yet (${why}).`));
        const choice = (
          await askText("  Schedule it? [1] watch phase() until N  [2] fire at time  [3] skip: ", "3")
        ).trim();
        if (choice === "1") {
          const raw = (
            await askText("  phase() target (Public = 2 for Phase{Closed,Allowlist,Public,Ended}): ", "2")
          ).trim();
          const target = Number(raw);
          if (!Number.isSafeInteger(target) || target < 0) {
            failed++;
            console.log(chalk.yellow("  ⚠ invalid phase — moving on."));
            plan = null;
            break;
          }
          const ready = await waitForPhase(address, chain, target, {
            rpc: opts.rpc,
            timeoutMs: 3_600_000,
          });
          if (!ready) {
            failed++;
            plan = null;
            break;
          }
          continue;
        }
        if (choice === "2") {
          const when = (await askText("  fire time (ISO, 6:00, 6h, 26:12:18:18:30): ", "")).trim();
          if (!when || !isValidWhen(when)) {
            failed++;
            console.log(chalk.yellow("  ⚠ invalid fire time — moving on."));
            plan = null;
            break;
          }
          await waitForMintTime(new Date(parseWhen(when) * 1000), 0);
          continue;
        }
        failed++;
        console.log(chalk.gray("  – skipped — moving on."));
        plan = null;
        break;
      }

      failed++;
      console.log(
        chalk.yellow(
          `  ⚠ ${report.selector} not open yet (${why}) — re-run with --watch-phase <N> or ` +
            `--at <time> to schedule; moving on.`
        )
      );
      plan = null;
      break;
    }
    if (!plan) continue;
    // The ceiling is checked on the plan's real value, not on the estimate the
    // table showed: the price can move between inspection and fire time, and
    // the only number that spends money is plan.value.
    if (exceedsPriceCap(plan.value, opts.maxPriceWei)) {
      failed++;
      console.log(
        chalk.yellow(
          `  ⚠ plan value ${formatNative(plan.value, chain.chainId)} ${chain.nativeSymbol} exceeds ` +
            `--max-price ${formatNative(opts.maxPriceWei!, chain.chainId)} ${chain.nativeSymbol} — refusing to send.`
        )
      );
      continue;
    }
    console.log(`  recipient : ${plan.to}`);
    console.log(`  from      : ${wallet.address}`);
    console.log(`  value     : ${formatNative(plan.value, chain.chainId)} ${chain.nativeSymbol}`);
    console.log(`  quantity  : ${amount}`);
    console.log(`  selector  : ${plan.selector}`);
    console.log(`  gasLimit  : ${plan.gas.gasLimit.toString()}`);
    // An OP-stack chain charges an L1 data fee on top of execution gas. It used
    // to be missing from the plan entirely, so the printed cost was low and a
    // wallet funded to that number failed at broadcast.
    if (plan.gas.l1Fee !== undefined) {
      console.log(
        `  l1 fee    : ${formatNative(plan.gas.l1Fee, chain.chainId)} ${chain.nativeSymbol} — ${plan.gas.l1FeeNote ?? "OP-stack L1 data fee"}`
      );
    }
    const ok =
      opts.yes || (process.stdin.isTTY && (await askYesNo("Broadcast this transaction?", false)));
    if (!ok) {
      cancelled++;
      console.log(chalk.gray("  – cancelled — moving on."));
      continue;
    }

    // Same rule as the read paths: a screen that reads through a dead endpoint
    // reports a healthy contract as an EOA.
    const sendProvider = rpcProvider((await firstAnsweringUrl(urls, chain.chainId)) ?? urls[0], chain.chainId, { staticNetwork: true });
    try {
      const signer = new Wallet(wallet.key, sendProvider);
      const tx = await signer.sendTransaction({
        to: plan.to,
        data: plan.data,
        value: plan.value,
        gasLimit: plan.gas.gasLimit,
        ...(plan.gas.maxFeePerGas !== undefined ? { maxFeePerGas: plan.gas.maxFeePerGas } : {}),
        ...(plan.gas.maxPriorityFeePerGas !== undefined
          ? { maxPriorityFeePerGas: plan.gas.maxPriorityFeePerGas }
          : {}),
        ...(plan.gas.gasPrice !== undefined ? { gasPrice: plan.gas.gasPrice } : {}),
      });
      console.log(chalk.green(`  ✓ sent ${tx.hash} — ${explorerTx(chain.chainId, tx.hash)}`));
      const monitor =
        opts.rbf?.enabled &&
        plan.gas.maxFeePerGas !== undefined &&
        plan.gas.maxPriorityFeePerGas !== undefined
          ? createRbfMonitor(opts.rbf, {
              walletIndex: wallet.index,
              address: wallet.address,
              wallet: new Wallet(wallet.key),
              txHash: tx.hash,
              nonce: tx.nonce,
              to: plan.to,
              data: plan.data,
              value: plan.value,
              gasLimit: Number(plan.gas.gasLimit),
              maxFeePerGas: plan.gas.maxFeePerGas,
              maxPriorityFeePerGas: plan.gas.maxPriorityFeePerGas,
              chainId: chain.chainId,
              endpoints: parseRpcEndpoints(urls),
              rpcUrls: urls,
            })
          : null;
      const receipt = await waitForReceipt(tx.hash, urls, 60_000, {
        onStalled: monitor ? (elapsed) => monitor.onStalled(elapsed) : undefined,
        stallAfterMs: opts.rbf?.triggerMs ?? 2500,
      });
      const finalHash = monitor?.currentHash() ?? tx.hash;
      if (!receipt || receipt.status === "REVERTED") {
        failed++;
        console.log(chalk.yellow(`  ⚠ no receipt / reverted — ${explorerTx(chain.chainId, finalHash)} — moving on.`));
      } else {
        sent++;
        console.log(chalk.green(`  ✓ confirmed ${receipt.status} — ${finalHash}`));
      }
    } catch (e: any) {
      failed++;
      console.log(chalk.yellow(`  ⚠ send failed: ${e?.shortMessage ?? e?.message ?? e} — moving on.`));
    } finally {
      sendProvider.destroy();
    }
  }
  console.log(chalk.bold.white(`\n${sent} sent, ${cancelled} cancelled, ${failed} failed of ${ranks.length} selectors.`));
  return failed > 0 ? 2 : 0;
}

export { CHAINS, resolveChain };
