// ── Universal mint adapter ──────────────────────────────────────────────────
//
// The problem this solves: the wizard had exactly two execution paths —
// "public" (SeaDrop mintPublic) and "signed" (OpenSea payload). Anything that
// was neither — a plain ERC721 with its own mint(), a Manifold claim, a Zora
// collect, a contract with a bespoke mint function — fell into "unknown" and
// was reported as not targettable. The user had to know which mode to flag.
//
// This module tries every adapter in order of specificity and returns the first
// plan that SIMULATES successfully. Simulation is the arbiter: a selector that
// exists but reverts (closed sale, missing proof, wrong price) is not a plan.
//
// Adapter order matters:
//   1. SeaDrop public   — the fastest path, and the one with no API dependency
//   2. SeaDrop allowlist — needs a merkle proof from the event logs
//   3. Generic registry — the known-signature table, synthesizable args
//   4. ABI-driven       — any mint function the ABI exposes, args synthesised
//
// A contract that yields no plan from any adapter is genuinely untargettable,
// and the caller gets a reason rather than a silent failure.

import { JsonRpcProvider, Interface, formatEther } from "ethers";
import {
  buildLocalMintPlan,
  fetchPublicDrop,
  SEADROP_ADDRESS,
} from "./seadrop-public";
import { buildGenericMintTx, GenericMintPlan, isPlanBroadcastable } from "./mint-generic";
import type { ContractScreen } from "./mint-generic";
import {
  fetchAbi,
  deriveMintCandidates,
  synthFromAbi,
  probeAbiCandidate,
  readPriceFromAbi,
  AbiMintCandidate,
} from "./abi-mint";
import { simulateTx, classifyRevert } from "./simulate";
import { getAllowlistRoot, checkAllowlist } from "./allowlist-onchain";
import { withRpcTimeout, DEFAULT_READ_TIMEOUT_MS } from "./rpc-timeout";
import type { GateSolution } from "./mint-gate";
import { swallow } from "./swallow";

/**
 * What to print for a price we may not have.
 *
 * `priceInfo?.price ?? 0n` formatted as "0.0 ETH" claims a free mint whenever no
 * price reader answered. The value sent is still 0 — the plan is honest about
 * msg.value — but the label must not be, so an unread price reads as unknown.
 */
function priceLabel(priceInfo: { price: bigint } | null | undefined): string {
  return priceInfo ? `${formatEther(priceInfo.price)} ETH` : "price unknown";
}


export type MintAdapter =
  | "seadrop-public"
  | "seadrop-allowlist"
  | "generic-registry"
  | "abi-driven"
  | "site-plan";

export interface UniversalMintPlan {
  adapter: MintAdapter;
  to: string;
  data: string;
  value: bigint;
  /** Human-readable description of what will be called. */
  description: string;
  /** The function signature, when known. */
  signature?: string;
  /** True when the plan was confirmed by simulation. */
  simulated: boolean;
  simulationReason?: string;
  /**
   * Pre-mint contract safety screen, when the plan came from the generic
   * registry — the only adapter that mints into a contract we did not
   * positively identify. Absent on the platform paths.
   */
  screen?: ContractScreen;
  /**
   * Native value bound independently of any static price field (e.g. a live
   * quote that also serves as the maxTotal calldata argument). When set, this
   * is what the broadcast sends.
   */
  msgValue?: bigint;
  /** Operator ceiling: if the final value exceeds it, refuse before sending. */
  maxPriceWei?: bigint;
  /** Freshness revalidation immediately before broadcast; non-empty ⇒ abort. */
  preSend?: (to: string, value: bigint) => Promise<string[]>;
  /** Invalidate a single-use credential after any send attempt (including RBF). */
  consumeCredential?: () => void;
  /** Release providers/handles held by the plan after execution. */
  cleanup?: () => void;
  /** Credential used by this plan, for provenance and wallet-binding checks. */
  gate?: GateSolution;
  /** When set, this plan's credential is bound to exactly this buyer address. */
  credentialOwner?: string;
}

/**
 * Final pre-broadcast gate: native-value ceiling, wallet-bound credential check,
 * and the plan's preSend revalidation hook. Returns honest refusals, never
 * guesses or falls back to a stale value.
 */
export async function precheckUniversalPlan(
  plan: UniversalMintPlan,
  walletAddress: string,
  atMs = Date.now()
): Promise<string[]> {
  const refusals: string[] = [];
  const value = plan.msgValue ?? plan.value;
  if (plan.maxPriceWei != null && value > plan.maxPriceWei) {
    refusals.push(`final value ${value} wei exceeds --max-price ceiling ${plan.maxPriceWei} wei`);
  }
  if (plan.credentialOwner &&
      plan.credentialOwner.toLowerCase() !== walletAddress.toLowerCase()) {
    refusals.push(
      `credential was issued for ${plan.credentialOwner}, not ${walletAddress} — refusing to reuse across wallets`
    );
  }
  if (plan.gate?.kind === "permit" && plan.gate.expiry <= Math.floor(atMs / 1000)) {
    refusals.push(`permit expired at ${plan.gate.expiry} before broadcast`);
  }
  if (plan.preSend) {
    try {
      refusals.push(...await plan.preSend(walletAddress, value));
    } catch (e: any) {
      refusals.push(`preSend revalidation failed: ${e?.message ?? e}`);
    }
  }
  return refusals;
}

/** Invalidate a single-use credential once any send attempt has been made. */
export function consumeUniversalCredential(plan: UniversalMintPlan): void {
  try { plan.consumeCredential?.(); } catch (e) { swallow(e, "universal-mint.ts:consumeUniversalCredential");}
  if (plan.gate?.kind === "permit") {
    // Drop the credential reference so a later RBF bump cannot reuse it.
    plan.gate = { kind: "none" };
    plan.preSend = undefined;
  }
}

export interface UniversalMintResult {
  plan: UniversalMintPlan | null;
  /** Every adapter that was tried and why it did not produce a plan. */
  attempts: { adapter: MintAdapter; ok: boolean; reason: string }[];
}

/**
 * Try every mint adapter against a contract and return the first plan that
 * simulates.
 *
 * `from` is the wallet that would sign — simulation is wallet-specific for
 * allowlist and per-wallet-limit mints, so the caller must pass the real one.
 */
export async function findUniversalMint(
  contract: string,
  provider: JsonRpcProvider,
  from: string,
  amount: bigint,
  opts: { proof?: string[]; rpcUrl?: string } = {}
): Promise<UniversalMintResult> {
  const attempts: UniversalMintResult["attempts"] = [];

  // ── 0. Is this even a contract? ────────────────────────────────────────
  // MANDATORY. An eth_call to an EOA with arbitrary calldata SUCCEEDS — there
  // is no code to revert, so the call is treated as a plain value transfer.
  // Without this check every EOA in existence "has a mint function" and
  // simulation reports success. That is the worst possible failure mode: a
  // signed transaction to an address that cannot mint.
  try {
    // Bounded: an unbounded eth_getCode holds this whole call open until the OS
    // gives up on the socket — minutes on a blackholed route. A timeout is not
    // evidence of "no contract", so it stops the search with a reason rather
    // than falling through to the adapters, which cannot read the contract either.
    const code = await withRpcTimeout(
      provider.getCode(contract),
      DEFAULT_READ_TIMEOUT_MS,
      "eth_getCode"
    );
    if (!code || code === "0x") {
      return {
        plan: null,
        attempts: [
          {
            adapter: "generic-registry",
            ok: false,
            reason: `${contract} has no bytecode — it is an EOA or an undeployed contract, not a mintable contract`,
          },
        ],
      };
    }
  } catch (e: any) {
    return {
      plan: null,
      attempts: [
        {
          adapter: "generic-registry",
          ok: false,
          reason: `${contract} could not be read (${e?.message ?? e}) — the RPC did not answer, so no adapter can be tried`,
        },
      ],
    };
  }

  // ── 1. SeaDrop public ──────────────────────────────────────────────────
  // Fastest and needs no API key. Only valid when the contract has a public
  // drop configured on the SeaDrop singleton.
  //
  // buildLocalMintPlan takes an RPC URL rather than a provider, so the caller
  // must supply one. Reading it off the provider does not work: ethers v6
  // JsonRpcProvider has no `.connection.url` (that was v5), so the value comes
  // back undefined and the whole SeaDrop path silently no-ops.
  try {
    const rpcUrl = opts.rpcUrl ?? "";
    if (!rpcUrl) {
      attempts.push({
        adapter: "seadrop-public",
        ok: false,
        reason: "no RPC URL supplied (ethers v6 providers do not expose one)",
      });
    } else {
      const local = await buildLocalMintPlan(rpcUrl, contract, Number(amount));
      if (!local) {
        attempts.push({ adapter: "seadrop-public", ok: false, reason: "no public drop configured" });
      } else {
        const sim = await simulateTx(provider, {
          to: local.to,
          from,
          data: local.data,
          value: local.value,
        });
        if (sim.ok) {
          return {
            plan: {
              adapter: "seadrop-public",
              to: local.to,
              data: local.data,
              value: local.value,
              description: `SeaDrop mintPublic × ${amount} (${formatEther(local.value)} ETH)`,
              signature: "mintPublic(address,address,address,uint256)",
              simulated: true,
            },
            attempts,
          };
        }
        attempts.push({
          adapter: "seadrop-public",
          ok: false,
          reason: sim.reverted ? sim.reason ?? "reverted" : "simulation inconclusive",
        });
      }
    }
  } catch (e: any) {
    attempts.push({ adapter: "seadrop-public", ok: false, reason: e?.message ?? String(e) });
  }

  // ── 2. SeaDrop allowlist ───────────────────────────────────────────────
  // Requires a merkle proof, which we fetch from the SeaDrop event logs. Without
  // a proof this adapter cannot produce a plan — we report that distinctly
  // rather than silently skipping.
  try {
    const root = await getAllowlistRoot(SEADROP_ADDRESS, contract, provider);
    if (root) {
      const check = await checkAllowlist(SEADROP_ADDRESS, contract, from, provider, root);
      if (check.eligible && check.mintParams && check.proof) {
        attempts.push({
          adapter: "seadrop-allowlist",
          ok: false,
          reason: "allowlist eligible but SeaDrop mintSigned needs an OpenSea signature — use the signed path",
        });
      } else {
        attempts.push({
          adapter: "seadrop-allowlist",
          ok: false,
          reason: check.reason ?? "wallet not on the allowlist",
        });
      }
    }
  } catch (e: any) {
    // Not a SeaDrop contract, or the allowlist could not be read. Those are
    // different answers: swallowing both made an RPC outage look like "no
    // allowlist" and an entitled wallet was told the drop was not mintable.
    attempts.push({
      adapter: "seadrop-allowlist",
      ok: false,
      reason: `allowlist could not be read: ${e?.shortMessage ?? e?.message ?? String(e)}`,
    });
  }

  // ── 3. Generic registry ────────────────────────────────────────────────
  // The known-signature table. Cheap: no ABI fetch, just selector probes.
  try {
    const generic = await buildGenericMintTx(contract, provider, from, amount, opts);
    if (generic && isPlanBroadcastable(generic)) {
      return {
        plan: {
          adapter: "generic-registry",
          to: generic.to,
          data: generic.data,
          value: generic.value,
          description: `${generic.selector} (${formatEther(generic.value)} ETH)`,
          signature: generic.selector,
          simulated: true,
          screen: generic.screen,
        },
        attempts,
      };
    }
    if (generic?.screenRefused) {
      const why = generic.screen.findings.map((f) => f.detail).join("; ");
      attempts.push({
        adapter: "generic-registry",
        ok: false,
        reason: `contract ${generic.screen.verdict}: ${why}`,
      });
    } else if (generic?.simulationReverted) {
      attempts.push({
        adapter: "generic-registry",
        ok: false,
        reason: `best candidate reverts: ${generic.simulationError ?? "unknown"}`,
      });
    } else {
      attempts.push({ adapter: "generic-registry", ok: false, reason: "no known mint signature matched" });
    }
  } catch (e: any) {
    attempts.push({ adapter: "generic-registry", ok: false, reason: e?.message ?? String(e) });
  }

  // ── 4. ABI-driven ─────────────────────────────────────────────────────
  // The catch-all: fetch the verified ABI and synthesise args for every mint-like
  // function. This is what makes an arbitrary ERC targettable.
  try {
    const network = await provider.getNetwork();
    const abiResult = await fetchAbi(Number(network.chainId), contract, {
      etherscanKey: process.env.ETHERSCAN_API_KEY || undefined,
    });
    if (abiResult?.abi) {
      const candidates = deriveMintCandidates(abiResult.abi);
      const priceInfo = await readPriceFromAbi(contract, provider, abiResult.abi, amount);

      // Try the most promising candidates first — cheapest to most expensive,
      // and free mints before paid ones.
      const ordered = orderCandidates(candidates);

      for (const candidate of ordered) {
        const synth = synthFromAbi(candidate, { to: from, amount });
        if (!synth.ok || !synth.args) continue;

        const probe = await probeAbiCandidate(
          contract,
          provider,
          candidate,
          synth.args,
          from,
          priceInfo?.price ?? 0n
        );
        if (probe.wouldSucceed) {
          const iface = new Interface([
            `function ${candidate.signature}${candidate.payable ? " payable" : ""}`,
          ]);
          const data = iface.encodeFunctionData(candidate.name, synth.args);
          return {
            plan: {
              adapter: "abi-driven",
              to: contract,
              data,
              value: priceInfo?.price ?? 0n,
              description: `${candidate.signature} (${priceLabel(priceInfo)})`,
              signature: candidate.signature,
              simulated: true,
            },
            attempts,
          };
        }
        attempts.push({
          adapter: "abi-driven",
          ok: false,
          reason: `${candidate.signature}: ${probe.error ?? "reverts"}`,
        });
      }
      if (candidates.length === 0) {
        attempts.push({ adapter: "abi-driven", ok: false, reason: "ABI exposes no mint-like function" });
      }
    } else {
      attempts.push({
        adapter: "abi-driven",
        ok: false,
        reason: "no verified ABI available (Sourcify/Etherscan)",
      });
    }
  } catch (e: any) {
    attempts.push({ adapter: "abi-driven", ok: false, reason: e?.message ?? String(e) });
  }

  return { plan: null, attempts };
}

/**
 * Collect EVERY mint plan that simulates, not just the first.
 *
 * A contract can have a SeaDrop stage AND its own mint(). They are often
 * different prices — the native one frequently bypasses OpenSea's fee recipient
 * and is cheaper. Returning only the first match hides that, so the caller can
 * never choose. This runs the same adapters but keeps going after a success.
 *
 * Ordered cheapest-first by value, so the caller can offer a ranked list.
 */
export async function findAllUniversalMints(
  contract: string,
  provider: JsonRpcProvider,
  from: string,
  amount: bigint,
  opts: { proof?: string[]; rpcUrl?: string } = {}
): Promise<UniversalMintPlan[]> {
  const plans: UniversalMintPlan[] = [];

  // ── 0. Contract check (same as findUniversalMint) ──────────────────────
  // A FAILED read is not evidence of "no contract" — a dropped RPC call would
  // otherwise silently return an empty list, indistinguishable from a contract
  // with no mint. Retry once before concluding.
  let code = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      code = await withRpcTimeout(
        provider.getCode(contract),
        DEFAULT_READ_TIMEOUT_MS,
        "eth_getCode"
      );
      break;
    } catch (e: any) {
      if (attempt === 1) {
        throw new Error(
          `eth_getCode failed after retry: ${e?.message ?? e} — the RPC did not answer`
        );
      }
    }
  }
  if (!code || code === "0x") return [];

  // ── 1. SeaDrop public ──────────────────────────────────────────────────
  try {
    const rpcUrl = opts.rpcUrl ?? "";
    if (rpcUrl) {
      const localPlan = await buildLocalMintPlan(rpcUrl, contract, Number(amount));
      if (localPlan) {
        const sim = await simulateTx(
          provider,
          { to: localPlan.to, from, data: localPlan.data, value: localPlan.value },
          3_000
        );
        // sim.ok, not !sim.reverted: an indeterminate simulation (timeout,
        // transport failure) is not a pass. findUniversalMint already gates on
        // sim.ok, so the two entry points agree.
        if (sim.ok) {
          plans.push({
            adapter: "seadrop-public",
            to: localPlan.to,
            data: localPlan.data,
            value: localPlan.value,
            description: `SeaDrop mintPublic × ${amount} (${formatEther(localPlan.value)} ETH)`,
            signature: "mintPublic(address,address,address,uint256)",
            simulated: true,
          });
        }
      }
    }
  } catch (e) {
    swallow(e, "universal-mint.ts:findAllUniversalMints");
    // Not a SeaDrop contract — not an error.
  }

  // ── 2. Generic registry ────────────────────────────────────────────────
  try {
    const generic = await buildGenericMintTx(contract, provider, from, amount, opts);
    if (generic && isPlanBroadcastable(generic)) {
      plans.push({
        adapter: "generic-registry",
        to: generic.to,
        data: generic.data,
        value: generic.value,
        description: `${generic.selector} (${formatEther(generic.value)} ETH)`,
        signature: generic.selector,
        simulated: true,
        screen: generic.screen,
      });
    }
  } catch (e) {
    swallow(e, "universal-mint.ts:findAllUniversalMints");
    // Registry probe failed — the ABI path may still work.
  }

  // ── 3. ABI-driven ─────────────────────────────────────────────────────
  try {
    const network = await provider.getNetwork();
    const abiResult = await fetchAbi(Number(network.chainId), contract, {
      etherscanKey: process.env.ETHERSCAN_API_KEY || undefined,
    });
    if (abiResult?.abi) {
      const candidates = deriveMintCandidates(abiResult.abi);
      const priceInfo = await readPriceFromAbi(contract, provider, abiResult.abi, amount);
      const ordered = orderCandidates(candidates);

      for (const candidate of ordered) {
        const synth = synthFromAbi(candidate, { to: from, amount });
        if (!synth.ok || !synth.args) continue;

        const probe = await probeAbiCandidate(
          contract,
          provider,
          candidate,
          synth.args,
          from,
          priceInfo?.price ?? 0n
        );
        if (!probe.wouldSucceed) continue;

        const iface = new Interface([
          `function ${candidate.signature}${candidate.payable ? " payable" : ""}`,
        ]);
        plans.push({
          adapter: "abi-driven",
          to: contract,
          data: iface.encodeFunctionData(candidate.name, synth.args),
          value: priceInfo?.price ?? 0n,
          description: `${candidate.signature} (${priceLabel(priceInfo)})`,
          signature: candidate.signature,
          simulated: true,
        });
      }
    }
  } catch (e) {
    swallow(e, "universal-mint.ts:findAllUniversalMints");
    // ABI fetch failed — return whatever the earlier adapters found.
  }

  // Cheapest first, then free (zero value) before paid, then by description.
  return plans.sort((a, b) => {
    if (a.value !== b.value) return a.value < b.value ? -1 : 1;
    return a.description.localeCompare(b.description);
  });
}

/**
 * Order ABI candidates: free (non-payable) first, then fewest inputs, then by
 * signature for determinism.
 *
 * Price is NOT a sort key here — it is not known per-candidate until probed.
 * A free mint is the most likely to succeed and costs nothing to try.
 */
function orderCandidates(candidates: AbiMintCandidate[]): AbiMintCandidate[] {
  // Prefer non-payable (free) mints, then the fewest parameters (simplest arg
  // synthesis), then by name for determinism. Price is not known per-candidate
  // until probed, so it cannot be a sort key here.
  return [...candidates].sort((a, b) => {
    if (a.payable !== b.payable) return a.payable ? 1 : -1;
    if (a.inputs.length !== b.inputs.length) return a.inputs.length - b.inputs.length;
    return a.signature.localeCompare(b.signature);
  });
}

/**
 * Human-readable summary of why a contract could not be minted. Used by the
 * wizard to explain a refusal rather than just saying "no".
 */
export function explainFailure(result: UniversalMintResult): string {
  if (result.plan) return "";
  const lines = result.attempts.map((a) => `  • ${a.adapter}: ${a.reason}`);
  if (lines.length === 0) return "  • no mint mechanism detected";
  return lines.join("\n");
}

/** Re-export for callers that need the drop shape. */
export { fetchPublicDrop };
