// Interactive universal mint wizard — handles ALL mint types from one entry:
// allowlisted phases (signed payload), public phases (on-chain), OVR, token-gated.
//
// Flow:
//   1. Load wallet keys
//   2. Resolve NFT target (OpenSea link / slug / contract address)
//   3. Warm SIWE sessions for ALL loaded wallets in parallel
//   4. Discover ALL phases (OpenSea REST/GraphQL + on-chain SeaDrop fallback)
//   5. Probe eligibility for EACH wallet against EACH phase
//   6. Report a per-wallet × per-phase eligibility matrix
//   7. Prompt user: pick which wallet + which phase to use (or auto-select)
//   8. Route to public (on-chain) or signed (OpenSea) mint execution
//
// Nothing is written to disk: pasted keys live in memory for the run only.

import chalk from "chalk";
import dotenv from "dotenv";
import path from "path";

// Load .env so process.env has RPC_URL_*, OPENSEA_API_KEY, etc.
// Must happen before any imported module reads process.env.
// Resolve relative to THIS file's directory (dist/), not CWD — user may run
// `minter` from anywhere and the .env lives next to the project.
dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

import { RunLogger, say } from "./logger";
import { loadKeysFromFile, readWalletFile, readWalletFilePath } from "./wallet-file";
import { rememberChain } from "./env-file";
import { JsonRpcProvider, Wallet, formatEther } from "ethers";
import { CHAINS, ChainProfile, chainKeyFromId, resolveChain, explorerTx } from "./chains";
import { parseNftLink } from "./nft-link";
import { resolveSlug, resolveContractToSlug, isSlug } from "./slug-resolver";
import {
  isBenignProbeError,
  planRpcs,
  promptRpc,
  resolveRpcsForChain,
} from "./rpc-resolver";
import { parseRpcEndpoints } from "./rpc-blast";
import {
  DropPhase,
  CollectionDropsInventory,
  fetchAllActiveDrops,
  assessDropEligibility,
  getPhaseEligibility,
  sortByStartTime,
  formatDropPrice,
} from "./fcfs-drops";
import {
  fetchOnChainDrops,
  fetchSingleOnChainDrop,
} from "./seadrop-onchain";
import { buildLocalMintPlanOnAnyRpc } from "./seadrop-public";
import { localPublicSnipe } from "./local-mint";
import { reconcileQuantity } from "./mint-cap";
import { askChoice, askHidden, askNumber, askText, askYesNo, closePrompts, promptsAvailable } from "./prompt";
import { windowDriven } from "./gui-driven";
import { markWalletLocked } from "./wallet-gate";
import {
  promptGasGwei,
  promptTiming,
  confirmSnipe,
  displayBalances,
  planSellAfterMint,
  createWaveSell,
  runSellAfterMint,
  SellPlan,
  SnipeReadyInput,
  type MintOutcome,
} from "./wizard-helpers";
import { getValidApiKey } from "./opensea-key";
import { getSessionCookies } from "./opensea-session";
import { parseTarget, resolveTarget, chainSlug, ResolvedTarget } from "./target-resolver";
import {
  inspectMintSelectors, printSelectorTable, selectSelectorRanks, runSelectedMints,
  proofRequirementError, waitForPhase,
} from "./mint-inspect";
import { adjustQuantities, parseProof, parseSignature } from "./mints-cli";
import { probeSiteAuth, loginAndDiscover, type SiteAuthProfile } from "./site-auth";
import { probeInjectedSite, findBrowserExecutable, browserInstallHint } from "./site-browser";
import { makeSiteProofRetry, type ProofRetry } from "./site-proof-retry";
import { formatProofFailure, type ProofTraceEntry } from "./proof-diagnostics";
import { waitForMintTime } from "./timer";
import { parseWhen } from "./schedule";
import { parsePriceSpec } from "./price-protection";
import { findUniversalMint, findAllUniversalMints, explainFailure, UniversalMintPlan, precheckUniversalPlan, consumeUniversalCredential } from "./universal-mint";
import { resolveSiteAbi } from "./abi-source";
import {
  planScatterMint,
  reportScatterPhases,
  printScatterPhases,
  chooseScatterPhase,
  planScatterWait,
  executeScatterMint,
  describeScatterPlan,
  runScatterBranchCli,
} from "./scatter-mint";
import { ScatterCollection, getScatterCollection } from "./scatter";
import { getMintMechanisms } from "./seadrop-public";
import { verifyContract } from "./contract-verify";
import { classifyContract, buildClassification, formatClassification } from "./classify";
import { runTokenWizard } from "./token-wizard";
import { simulateTx, classifyRevert, type SimulateResult } from "./simulate";
import { formatRemaining, formatLocalTime } from "./time-format";
import { blastToAll, waitForReceipt, type RpcEndpoint } from "./rpc-blast";
import { createRbfMonitor, type RbfOptions } from "./rbf";
import { parsePriceToWei } from "./opensea-gql";
import { swallow } from "./swallow";
import {
  fetchSignedPayload,
  fetchSignedPayloadWithSession,
  fetchSignedPayloadForWallet,
  buildFcfsMintPlan,
  executeFcfsSnipe,
  classifyMintMode,
  FcfsSignedPayload,
  StoredSession,
  sessionToStoredSessionCookie,
} from "./fcfs-mint";
import { rpcProvider } from "./rpc-provider";

export { runFcfsBranch, runFcfsBranchCli, runEligibilityCheck } from "./wizard-fcfs-new";

// ── Per-wallet eligibility probe result ─────────────────────────────────────

interface WalletEligibility {
  walletIndex: number;
  walletAddress: string;
  phaseReports: PhaseEligibility[];
}

interface PhaseEligibility {
  drop: DropPhase;
  // Per-wallet signed payload (if fetchable)
  signedPayload: FcfsSignedPayload | null;
  signedPayloadError: string | null;
  /** Per-wallet price OpenSea quoted for this stage, in wei. */
  priceWei?: bigint | null;
  // Eligibility verdict
  eligible: boolean;
  /** False when `eligible` is a guess (OpenSea returned null / lookup failed). */
  eligibilityKnown: boolean;
  reason: string;
  // Mode for this wallet+phase combo
  mode: "public" | "signed" | "allowlist" | "token-gated" | "unknown";
  fireableLocally: boolean;
  preFetchNeeded: boolean;
  /** What this wallet can mint in this phase, or null when unknown. */
  walletMintable: number | null;
}

// ── Main wizard entry point ──────────────────────────────────────────────────

export interface WizardOptions {
  /** Schedule the mint for a specific time instead of asking. */
  at?: string | null;
  /** Poll the on-chain open time and mint the instant it opens. */
  whenOpen?: boolean;
  /** true from --rbf; null means ask interactively at the timing step. */
  rbf?: boolean | null;
  /** Max total price in ETH, "free", or "any". */
  maxPrice?: string | null;
  /** Wallet selection: all | N | 1,3,4. */
  wallets?: string | null;
  /** Chain key override. */
  chain?: string | null;
  /** Quantity per wallet. */
  quantity?: number | null;
  /** Fire on this token POSITION rather than the wall clock. See --token-id. */
  tokenId?: number | null;
  /** Pre-filled mint target, skipping the prompt. */
  target?: string | null;
  /** Probe a custom site's login / allowlist proof without asking. */
  siteAuth?: boolean;
  /** Explicit site URL when the mint target is a bare contract. */
  site?: string;
  /** Drive an injected wallet in headless Chrome when site-auth cannot help. */
  siteBrowser?: boolean;
  /** Explicit off-chain mint data for the selector path. */
  proof?: string | null;
  signature?: string | null;
  /** Wait for phase() to reach this value before firing a selector. */
  watchPhase?: number | null;
  /** Grace window for a scheduled selector, in ms. */
  atGraceMs?: number;
  /** Operation domain chosen at step 2b: NFT mint (default) or fungible token. */
  mode?: "nft" | "token";
  /** Optional RPC override forwarded to the token branch. */
  rpc?: string[];
}

export async function runWizard(log: RunLogger, opts: WizardOptions = {}): Promise<void> {
  log.info("Wizard: started");
  log.field("startup_mode", "interactive");
  log.field("chain_env", process.env.CHAIN || "<unset>");
  log.field("api_key_set", !!(process.env.OPENSEA_API_KEY));
  log.field("rpc_env", process.env[`RPC_URL_${(process.env.CHAIN || "base").toUpperCase()}`] || "<unset>");
  if (opts.at) log.field("scheduled_at", String(parseWhen(opts.at)));
  if (opts.maxPrice) log.field("max_price", opts.maxPrice);

  // Decided once, before either execution path can broadcast. The universal
  // branch fires before the phase timing step, so it must ask here.
  let rbfOpts: RbfOptions = { enabled: false };
  let rbfDecided = false;

  printBanner();

  // ── 1. Private keys ───────────────────────────────────────────────────
  log.info("Wizard: prompting for keys");
  const walletKeys = await promptKeys(log, opts.wallets);
  log.field("wallet_count", walletKeys.length);
  if (walletKeys.length === 0) {
    throw new Error("No wallet keys provided.");
  }
  const wallets = walletKeys.map((k) => new Wallet(k));

  // ── 2. Chain ──────────────────────────────────────────────────────────
  // Precedence: explicit --chain flag > interactive prompt.
  //
  // CHAIN from .env is a DEFAULT for the prompt, never a bypass. Previously a
  // valid CHAIN skipped the prompt entirely, so switching chains meant editing
  // .env by hand — the single most common runtime change and the most awkward
  // one to make. The user is always asked, and their answer always wins.
  const envChain = process.env.CHAIN?.trim().toLowerCase() || undefined;
  let chainKey: string;
  if (opts.chain) {
    chainKey = chainSlug(opts.chain);
    console.log(chalk.gray(`  Chain: ${chainKey} (--chain)`));
  } else {
    // CHAIN in .env is offered as the pre-selected row when it names a chain we
    // serve; otherwise nothing is pre-selected (-1). It used to fall back to
    // index 0, so pressing Enter on the prompt minted on Ethereum — a chain the
    // operator never said.
    const envIndex = envChain
      ? CHAINS.findIndex((c) => c.key === chainSlug(envChain))
      : -1;
    const defaultIndex = envIndex >= 0 ? envIndex : -1;
    chainKey = await askChoice<string>(
      "Which chain?",
      CHAINS.map((c) => ({ label: c.name, value: c.key, hint: `chain id ${c.chainId}` })),
      defaultIndex
    );
    if (envChain && chainSlug(envChain) === chainKey) {
      console.log(chalk.gray(`  (default from CHAIN in .env)`));
    }
  }
  if (!resolveChain(chainKey)) {
    // Derived from CHAINS so this can never list a chain the tool cannot
    // serve — it previously advertised polygon/arbitrum/optimism and omitted
    // arc and soneium.
    throw new Error(
      `Unknown chain "${chainKey}". Supported chains: ${CHAINS.map((c) => c.key).join(", ")}.`
    );
  }
  log.field("chain", chainKey);
  // Remember the choice. CHAIN in .env is a default for the prompt, never a
  // bypass, so the user is always asked — but the answer used to die with the
  // run, and the next run silently used the stale value.
  // CHAIN in .env is written only when a person answered. A piped run — a script, or
  // the window, which pipes — is not a decision to change the operator's config: the
  // TUI study on 2026-12-31 found a probe rewriting CHAIN simply by answering a menu.
  if (promptsAvailable()) {
    rememberChain(chainKey);
    console.log(chalk.gray(`  CHAIN=${chainKey} saved to .env`));
  } else {
    console.log(chalk.gray(`  CHAIN=${chainKey} for this run only — nothing was written to .env (no terminal answered).`));
  }
  let chainProfile = resolveChain(chainKey)!;

  // ── 2b. Operation domain: NFTs vs fungible tokens ──────────────────────
  // Asked right after the chain so the correct handlers are called before
  // anything NFT-specific (quantity, target, phases, mint) is prompted.
  const domain = opts.mode ?? (await askChoice<"nft" | "token">(
    "What are you operating on?",
    [
      { label: "NFT mint", value: "nft", hint: "drops, allowlists, SeaDrop / custom mint sites" },
      { label: "Fungible token (ERC-20 / BEP-20)", value: "token", hint: "swap, LP inspect/create, sweep, classify" },
    ],
    0
  ));
  log.field("operation_domain", domain);
  if (domain === "token") {
    const outcome = await runTokenWizard(log, chainProfile, { rpc: opts.rpc });
    if (outcome === "done") {
      closePrompts();
      return;
    }
    console.log(chalk.gray("  Continuing with NFT minting…"));
  }

  // ── 3. Quantity ───────────────────────────────────────────────────────
  let quantity = opts.quantity ?? (await promptQuantity(walletKeys.length));
  log.field("quantity", quantity);
  if (quantity <= 0) {
    throw new Error("Quantity must be at least 1. Aborting.");
  }

  // ── 3b. OpenSea API key ─────────────────────────────────────────────────
  // Resolved BEFORE the target. promptTarget needs a key to resolve a slug —
  // OpenSea gates collection lookups, so a keyless resolve returns null for any
  // slug that is not scrapeable, and the user sees "could not resolve" with no
  // indication that the fix is a key. Fetching it after the target meant every
  // slug resolution ran keyless.
  console.log(chalk.bold.white("\nOpenSea API key"));
  console.log(chalk.gray("  Checking for a usable key..."));

  const keyResult = await getValidApiKey({ timeoutMs: 8000, wallets: walletKeys.length });
  const apiKey = keyResult?.api_key || undefined;
  // `api_key_set` at startup only names OPENSEA_API_KEY in the environment; a
  // minted/refreshed key can differ, so record what this run actually resolved.
  log.field("api_key_ready", !!apiKey);
  console.log(chalk.gray(`  Key source: ${keyResult?.source || "none"}`));

  if (keyResult) {
    // A key that only timed out is not "ready" — it is unconfirmed. Saying
    // "Key ready: timeout" sends the user into a mint on a key that was never
    // proven to work, and the failure surfaces later as a signed-payload error
    // with no obvious cause.
    const unconfirmed = /timed out|untested/i.test(keyResult.source);
    if (unconfirmed) {
      console.log(chalk.yellow(`  ⚠ Key unconfirmed: ${keyResult.source}`));
      console.log(chalk.gray(`    It will be used, but a mint may fail if the key is actually dead.`));
    } else {
      console.log(chalk.green(`  ✓ Key ready: ${keyResult.source}`));
    }
  } else {
    console.log(chalk.yellow(`  ⚠ No usable OpenSea key available.`));
    console.log(chalk.gray(`    Public mints still work; signed/allowlist phases and`));
    console.log(chalk.gray(`    slug resolution may not.\n`));
  }

  // ── 4. NFT target ──────────────────────────────────────────────────────
  const forceLogin = opts.siteAuth === true || opts.siteBrowser === true;
  const target = opts.target
    ? await promptTarget(log, chainKey, opts.target, apiKey, forceLogin)
    : await promptTarget(log, chainKey, null, apiKey, forceLogin);
  const nftInput = target.contract;
  const siteUrl = target.siteUrl;
  const simulateLogin = target.simulateLogin === true;
  chainKey = target.chainKey;
  // The target can name a different chain than the one prompted for (a
  // chain-bearing link, or a slug that lives on another network). The profile
  // must follow, or promptRpc loads the old chain's endpoints and planRpcs
  // verifies them against the old chain id — a guaranteed wrong-chain mint.
  // The FCFS CLI branch carries the same guard (wizard-fcfs-new.ts).
  const targetProfile = resolveChain(chainKey);
  if (!targetProfile) {
    throw new Error(
      `Target "${target.label}" is on unknown chain "${chainKey}". Supported chains: ${CHAINS.map((c) => c.key).join(", ")}.`
    );
  }
  if (targetProfile.key !== chainProfile.key) {
    console.log(
      chalk.yellow(
        `\n  ⚠ Target resolves to ${targetProfile.name} (chain ${targetProfile.chainId}), not ${chainProfile.name}. ` +
          `Switching chains and re-resolving endpoints.`
      )
    );
    log.field("chain_override", `${chainProfile.key} -> ${targetProfile.key}`);
    // The target moved us to another chain; remember that too, or the next run
    // starts from the chain we just learned is wrong.
    if (promptsAvailable()) rememberChain(targetProfile.key);
  }
  chainProfile = targetProfile;
  // `nftInput` is the RESOLVED contract, not necessarily what was typed: a pasted
  // slug resolves through OpenSea's collection metadata, which can be stale (it
  // named an unrelated proxy for lagrange-bend-by-jiwa). Record the slug too, or
  // the run log cannot show where the address came from.
  log.field("nft_input", nftInput);
  if (target.resolved?.slug) log.field("nft_slug", target.resolved.slug);
  log.field("label", target.label);
  log.field("platform", target.resolved?.platform ?? "unknown");

  // ── 4b. Custom-site wallet login / allowlist proof (opt-in) ────────────
  // A custom site can gate its allowlist behind a logged-in session. When the
  // user consents, probe how it logs in and, for SIWE sites, sign in with the
  // first wallet and ask its own proof endpoints. Nothing is signed unless the
  // user opted in, and anything a browser-only site needs is reported honestly.
  let siteProof: string[] | undefined;
  let siteSignature: string | undefined;
  try {
    siteProof = parseProof(opts.proof ?? null);
    siteSignature = parseSignature(opts.signature ?? null);
  } catch (e: any) {
    throw new Error(e?.message ?? e);
  }
  const proofTrace: ProofTraceEntry[] = [];
  // Site auth belongs to custom-site targets. A bare contract is probed on-chain
  // only; its proof must already be available (from --proof or a previous site
  // resolution) before a gated selector can be scheduled.
  let authUrl = siteUrl ?? opts.site ?? undefined;
  let authProfile: SiteAuthProfile | null = null;
  proofTrace.push({
    label: "Target",
    detail: authUrl ? `custom site ${authUrl} → contract ${nftInput}` : `bare contract ${nftInput} — no site attached`,
  });
  if (authUrl) {
    console.log(chalk.gray(`\n  Custom site: ${authUrl}`));
    authProfile = await probeSiteAuth(authUrl, 12_000);
    if (!authProfile) {
      console.log(chalk.yellow("    ⚠ Could not read the site over HTTP."));
      proofTrace.push({ label: "Site probe", detail: "could not read the page or bundles over HTTP" });
    } else {
      console.log(chalk.gray(`    Auth mechanism: ${authProfile.kind} — ${authProfile.evidence.join(" · ")}`));
      proofTrace.push({
        label: "Site probe",
        detail: `${authProfile.kind} — ${authProfile.evidence.join(" · ")}`,
      });
    }
    if (simulateLogin || opts.siteAuth || opts.siteBrowser) {
      // The operator chose login at target time (or forced it with a flag), so
      // acquire proof now, before any selector probing.
      if (!authProfile) {
        console.log(chalk.yellow("    ⚠ Cannot simulate login — site could not be read."));
        proofTrace.push({ label: "Login attempt", detail: "skipped — site could not be read" });
      } else if (authProfile.kind === "siwe") {
        const consent =
          opts.siteAuth === true ||
          (process.stdin.isTTY &&
            (await askYesNo("Simulate SIWE login with this wallet to fetch proof?", true)));
        if (consent) {
          const r = await loginAndDiscover(authUrl, wallets[0], authProfile, {
            chainId: chainProfile.chainId,
          });
          console.log(chalk.gray(`    ${r.note}`));
          proofTrace.push({
            label: "SIWE login",
            detail: `${r.note}${r.proof?.length ? ` · ${r.proof.length} proof value(s)` : ""}`,
          });
          siteProof = r.proof;
          siteSignature = r.signature;
        } else {
          proofTrace.push({ label: "SIWE login", detail: "not authorised — no signature was made" });
        }
      } else if (!findBrowserExecutable()) {
        console.log(chalk.yellow(`    ⚠ ${browserInstallHint()}`));
        proofTrace.push({ label: "Browser simulation", detail: browserInstallHint() });
      } else {
        const r = await probeInjectedSite(authUrl, wallets[0], {
          chainId: chainProfile.chainId,
        });
        if (r) console.log(chalk.gray(`    ${r.note}`));
        proofTrace.push({
          label: "Browser simulation",
          detail: r
            ? `${r.note}${r.clickAttempted ? " · connect control clicked" : " · no connect control clicked"}` +
              (r.observed.length ? ` · responses: ${r.observed.join(", ")}` : "")
            : "browser probe returned no result",
        });
        siteProof = r?.proof;
        siteSignature = r?.signature;
      }
    } else {
      console.log(
        chalk.gray("    Proof will be fetched automatically if you target a gated selector.")
      );
      proofTrace.push({
        label: "Login attempt",
        detail: "not requested at target time — deferred until a gated selector is picked",
      });
    }
  }

  // ── 5. RPC endpoints ──────────────────────────────────────────────────
  const manualRpcs = await promptRpc(chainProfile);
  if (manualRpcs.length === 0) {
    throw new Error(
      `No RPC endpoints for ${chainProfile.name}. Set RPC_URL_${chainProfile.key.toUpperCase()} in .env, or pass one interactively.`
    );
  }
  const { urls: candidateRpcs, source } = resolveRpcsForChain(chainKey, manualRpcs);
  console.log(chalk.gray(`  Source: ${source}`));
  console.log(chalk.gray(`  Checking ${candidateRpcs.length} endpoint(s)...`));

  const plan = await planRpcs(candidateRpcs, chainProfile.chainId);

  for (const bad of plan.dropped) {
    const wrong = resolveChain(bad.chainId);
    console.log(
      chalk.red(`    ✗ ${labelOf(bad.url)} is chain ${bad.chainId}${wrong ? ` (${wrong.name})` : ""} — dropped`)
    );
  }
  for (const ep of parseRpcEndpoints(plan.urls)) {
    const failure = plan.failures.find((f) => f.url === ep.url);
    if (failure) {
      const benign = isBenignProbeError(failure.message);
      console.log(
        benign
          ? chalk.gray(`    • ${ep.label}  (send-only)`)
          : chalk.yellow(`    ⚠ ${ep.label}  ${failure.message.slice(0, 90)}`)
      );
    } else {
      console.log(chalk.green(`    ✓ ${ep.label}`));
    }
  }

  if (plan.urls.length === 0) {
    throw new Error(`No usable RPC endpoint for ${chainProfile.name}`);
  }
  if (!plan.verified) {
    console.log(chalk.yellow(`  ⚠ No endpoint confirmed chain id ${chainProfile.chainId}.`));
    if (!(await askYesNo("Continue anyway?", false))) {
      throw new Error("Aborted — could not verify the RPC chain");
    }
  } else {
    console.log(chalk.green(`  ✓ Confirmed chain id ${chainProfile.chainId} (${chainProfile.name})`));
  }
  const rpcUrls = plan.urls;
  // The chain id is already known here — pass it so ethers never has to detect
  // the network. Detection costs a round trip and, on a slow endpoint, times out
  // before the first read. staticNetwork also stops ethers from re-detecting if
  // the endpoint ever reports a different chain.
  const provider = rpcProvider(rpcUrls[0], chainProfile.chainId, {
    staticNetwork: true,
  });

  // ── 5b. Scatter collections have their own mint path ─────────────────────
  // Scatter's mint entrypoint is bespoke and not discoverable from the contract,
  // so neither the OpenSea phase discovery nor the universal selector probe
  // below can see it. The Scatter API builds the transaction instead.
  if (target.resolved?.scatter) {
    await runScatterWizardBranch({
      log,
      scatter: target.resolved.scatter,
      wallets,
      quantity,
      rpcUrls,
      provider,
      at: opts.at ?? null,
      whenOpen: opts.whenOpen ?? null,
    });
    closePrompts();
    return;
  }


  try {

    // ── 6. Verify the target is a contract ──────────────────────────────────
    // A scraped or mistyped address is untrusted input, and every later step
    // (OpenSea lookup, drops query, SIWE login) is wasted on an address with no
    // code. One eth_call here turns a confusing multi-step failure into an
    // instant, explanatory one.
    //
    // The selector query stays LAST — it is the expensive probe and should only
    // run when no platform has claimed the contract.
    if (!isSlug(nftInput)) {
      // Classify first so a pasted ERC-20/BEP-20, EOA or callable script is
      // named plainly before any mint flow is attempted.
      const tagsReads = await classifyContract(nftInput, chainProfile, rpcUrls);
      const tagsVerdict = buildClassification(tagsReads);
      for (const line of formatClassification(tagsReads, tagsVerdict)) console.log(line);
      log.field("contract_family", tagsVerdict.family);
      log.field("contract_tags", tagsVerdict.tags.join(","));
      const verification = await verifyContract(nftInput, chainProfile.chainId);
      if (!verification.isContract) {
        console.log(
          chalk.yellow(
            `\n  ⚠ ${nftInput} is not a contract on ${chainProfile.name} (${verification.reason}).`
          )
        );
        console.log(
          chalk.gray(`    Nothing will be minted. Check the address and chain, then re-run.`)
        );
        closePrompts();
        return;
      }
      console.log(
        chalk.green(
          `  ✓ Verified contract on ${chainProfile.name} (` +
            `${verification.reason ?? verification.standard ?? "contract code present"})`
        )
      );
      log.field("contract_verified", "true");
    }

    // ── 6b. Resolve slug ───────────────────────────────────────────────────
    // Need the slug for OpenSea drops endpoint access. If user gave a CA, resolve it.
    // The API key was resolved in step 3b, before the target.

    // Resolve slug — needed for OpenSea drops endpoint
    let slug: string | null = null;
    if (!isSlug(nftInput)) {
      console.log(chalk.gray(`  Resolving contract → slug for OpenSea drops endpoint...`));
      slug = await resolveContractToSlug(nftInput, apiKey || "", 12000);
      if (!slug) {
        console.log(chalk.gray(`  Could not resolve slug for ${nftInput}.`));
        console.log(chalk.gray(`  Will use contract address directly where possible.`));
      } else {
        console.log(chalk.green(`  ✓ Slug: ${slug}`));
      }
    } else {
      // User gave a slug directly — resolve to CA for on-chain reads
      console.log(chalk.gray(`  Resolving slug → contract address...`));
      try {
        const info = await resolveSlug(nftInput, apiKey || "", chainKey);
        log.field("resolved_contract", info.contractAddress);
      } catch (err: any) {
        log.warn(`Slug resolution failed: ${err.message}`);
      }
      slug = nftInput;
    }
    log.field("slug", slug || "unknown");

    // ── 7. Discover ALL phases ─────────────────────────────────────────────
    // Fetch from OpenSea GraphQL first (primary), then REST, then on-chain SeaDrop
    // discovery for collections not registered on OpenSea.
    console.log(chalk.gray(`  Fetching all active phases for ${target.label}...`));

    const inventory = await discoverAllPhases(nftInput, slug, apiKey, chainKey, 12000);
    log.field("phases_found", inventory.drops.length);

    // ── 8a. Gas (needed by both the phase path and the universal fallback) ──
   
    const gas = await promptGasGwei(chainProfile, rpcUrls);

    // ── 8a2. All mint selectors on this contract ────────────────────────────
    // Every mint-looking function is reported with what it needs and whether
    // it is open right now. Only for targets phase discovery could not
    // resolve — a custom site or a bare contract. A recognised OpenSea/SeaDrop
    // target keeps the ORIGINAL flow: eligibility matrix, timing and mint.
    // Skip the whole inspection (ABI fetch + up to 24 eth_calls) in that case;
    // use `--mints` to inspect selectors explicitly on any target.
    if (inventory.drops.length === 0) try {
      // An attached site is also a naming source. Without this the table fell
      // back to the hardcoded catalog: 65 guessed signatures, every one UNKNOWN,
      // price 0.0 — for a contract whose ABI the site itself publishes.
      let siteAbi: Awaited<ReturnType<typeof resolveSiteAbi>> | null = null;
      if (authUrl) {
        try {
          siteAbi = await resolveSiteAbi(authUrl, nftInput);
          console.log(chalk.gray(`  ABI: ${siteAbi.label} (${siteAbi.abi.length} fragments)`));
        } catch (e: any) {
          console.log(chalk.yellow(`  ⚠ Could not read an ABI from ${authUrl}: ${e?.message ?? e}`));
        }
      }
      const selectorReports = await inspectMintSelectors(
        nftInput, chainProfile, wallets[0].address,
        {
          apiKey: apiKey || undefined, rpc: rpcUrls,
          proof: siteProof, signature: siteSignature,
          suppliedAbi: siteAbi?.abi,
        }
      );
      if (selectorReports.length) {
        printSelectorTable(selectorReports, chainProfile);
        const ranks = await selectSelectorRanks(
          selectorReports,
          null,
          "blank continues to the universal mint probe."
        );
        if (ranks.length) {
          // Proof/signature-gated selectors are only sendable with data we
          // actually have. If a site is attached, acquire it NOW — this is the
          // point where we know a gated selector was chosen, so the browser
          // fallback is automatic rather than dependent on an earlier answer.
          let proofErr = proofRequirementError(selectorReports, ranks, siteProof, siteSignature);
          // A raw contract target has no site attached. Ask for it right here —
          // only when a gated selector was actually chosen — then probe it for
          // proof just like a site entered at the top of the wizard.
          if (proofErr && !authUrl && process.stdin.isTTY) {
            console.log(chalk.gray(`\n  ${proofErr}`));
            const typed = (
              await askText("Mint site URL for proof? (blank = cancel): ", "")
            ).trim();
            if (typed) {
              authUrl = typed;
              proofTrace.push({ label: "Site URL", detail: `entered at selector time: ${authUrl}` });
              console.log(chalk.gray(`  Probing ${authUrl}…`));
              authProfile = await probeSiteAuth(authUrl, 12_000);
              if (authProfile) {
                console.log(
                  chalk.gray(
                    `  Auth mechanism: ${authProfile.kind} — ${authProfile.evidence.join(" · ")}`
                  )
                );
                proofTrace.push({
                  label: "Site probe",
                  detail: `${authProfile.kind} — ${authProfile.evidence.join(" · ")}`,
                });
              } else {
                console.log(chalk.yellow("  ⚠ Could not read the site over HTTP."));
                proofTrace.push({ label: "Site probe", detail: "could not read page or bundles" });
              }
            } else {
              proofTrace.push({
                label: "Site URL",
                detail: "prompt declined — no site attached to this bare contract",
              });
            }
          }
          if (proofErr && authUrl) {
            console.log(chalk.gray(`\n  ${proofErr}`));
            console.log(chalk.gray(`  Fetching proof from the attached site (${authUrl})…`));
            const profile = authProfile ?? await probeSiteAuth(authUrl, 12_000);
            authProfile = profile;
            if (profile?.kind === "siwe") {
              const consent =
                opts.siteAuth === true ||
                (process.stdin.isTTY &&
                  (await askYesNo("Sign in to this site now to fetch proof?", true)));
              if (consent) {
                const r = await loginAndDiscover(authUrl, wallets[0], profile, {
                  chainId: chainProfile.chainId,
                });
                console.log(chalk.gray(`  ${r.note}`));
                proofTrace.push({
                  label: "SIWE login (at selection)",
                  detail: `${r.note}${r.proof?.length ? ` · ${r.proof.length} proof value(s)` : ""}`,
                });
                siteProof = r.proof;
                siteSignature = r.signature;
              } else {
                proofTrace.push({
                  label: "SIWE login (at selection)",
                  detail: "not authorised — no signature was made",
                });
              }
            } else if (!findBrowserExecutable()) {
              console.log(chalk.yellow(`  ⚠ ${browserInstallHint()}`));
              proofTrace.push({ label: "Browser simulation (at selection)", detail: browserInstallHint() });
            } else {
              // Injected-provider sites: drive the wallet shim automatically.
              const r = await probeInjectedSite(authUrl, wallets[0], {
                chainId: chainProfile.chainId,
              });
              if (r) console.log(chalk.gray(`  ${r.note}`));
              proofTrace.push({
                label: "Browser simulation (at selection)",
                detail: r
                  ? `${r.note}${r.clickAttempted ? " · connect control clicked" : " · no connect control clicked"}` +
                    (r.observed.length ? ` · responses: ${r.observed.join(", ")}` : "")
                  : "browser probe returned no result",
              });
              siteProof = r?.proof;
              siteSignature = r?.signature;
            }
            proofErr = proofRequirementError(selectorReports, ranks, siteProof, siteSignature);
          }
          let retryProof: ProofRetry | undefined;
          if (proofErr) {
            const scheduled = !!opts.at || opts.watchPhase != null;
            if (scheduled && authUrl) {
              console.log(
                chalk.yellow(
                  `\n    ⚠ ${proofErr}\n` +
                    "      Proof may not be published until the phase is live — or this wallet may not be allowlisted.\n" +
                    "      You can still schedule and re-probe the site when the mint fires."
                )
              );
              const accept =
                opts.siteAuth || opts.siteBrowser ||
                (process.stdin.isTTY &&
                  (await askYesNo("Re-probe this site for proof at fire time?", true)));
              if (accept) {
                retryProof = makeSiteProofRetry(
                  authUrl, wallets[0], chainProfile.chainId, authProfile
                );
                console.log(chalk.green("      ✓ Will re-probe for proof at fire time."));
                proofErr = null;
              }
            }
          }
          if (proofErr) {
            proofTrace.push({
              label: "--proof / --signature",
              detail: "not supplied — the wizard cannot fabricate off-chain mint data",
            });
            console.error(
              chalk.red(
                `\n  ❌ ${formatProofFailure(proofErr, proofTrace, {
                  siteUrl: authUrl,
                  wallet: wallets[0].address,
                  limits: selectorReports[ranks[0] - 1]?.limits,
                  scheduled: !!opts.at || opts.watchPhase != null,
                })}\n\n  Nothing was scheduled or sent.\n`
              )
            );
            closePrompts();
            return;
          }
          // Settle quantity against on-chain limits here too — the wizard asks
          // for a number once up front, but that is not reconciled with the
          // contract's walletLimit/allowlistLimit/mintedBy until now.
          let quantities: { defaultAmount: bigint; perRank: Map<number, bigint> };
          try {
            quantities = await adjustQuantities(selectorReports, ranks, {
              defaultAmount: BigInt(quantity), perRank: new Map(),
            });
          } catch (e: any) {
            console.log(chalk.red(`\n❌ ${e?.message ?? e}\n`));
            closePrompts();
            return;
          }
          if (quantities.perRank.size) {
            console.log(
              chalk.gray(
                `  quantities: ${ranks.map((r) => `#${r}=${quantities.perRank.get(r) ?? quantities.defaultAmount}`).join(", ")}`
              )
            );
          }
          if (!rbfDecided) {
            const enabled = opts.rbf ?? (process.stdin.isTTY
              ? await askRbf()
              : false);
            rbfOpts = { enabled };
            rbfDecided = true;
            log.field("rbf", String(enabled));
          }
          // The selector path used to skip the wizard's timing step entirely.
          // Apply --at / --watch-phase here so gated selectors can be scheduled.
          if (opts.at) {
            await waitForMintTime(new Date(parseWhen(opts.at) * 1000), 0);
          }
          if (opts.watchPhase != null) {
            const ready = await waitForPhase(nftInput, chainProfile, opts.watchPhase, {
              rpc: rpcUrls,
              timeoutMs: 3_600_000,
            });
            if (!ready) {
              closePrompts();
              return;
            }
          }
          const code = await runSelectedMints(selectorReports, ranks, nftInput, chainProfile, {
            amount: quantities.defaultAmount,
            amounts: quantities.perRank,
            proof: siteProof,
            signature: siteSignature,
            retryProof,
            wallets: opts.wallets,
            atGraceMs: opts.atGraceMs,
            yes: false,
            rbf: rbfOpts.enabled ? rbfOpts : undefined,
            rpc: rpcUrls,
          });
          closePrompts();
          if (code !== 0) process.exitCode = code;
          return;
        }
      }
    } catch (e: any) {
      console.log(chalk.yellow(`  ⚠ Selector inspection failed: ${e?.message ?? e}`));
    }

    // ── 8b. Universal probe ─────────────────────────────────────────────────
    // OpenSea only knows about drops it hosts. A plain ERC721 with its own
    // mint(), a Manifold claim, a Zora collect, or any contract using a bespoke
    // mint function is invisible to the drops endpoint.
    //
    // This runs even when OpenSea DID find phases. A contract can have a SeaDrop
    // stage AND its own mint(), and the native one is frequently cheaper because
    // it bypasses OpenSea's fee recipient. Probing only as a fallback hid that.
    // Every candidate is simulation-gated, so a closed sale or a missing proof
    // is reported as a reason rather than silently minted.
    // A transient RPC failure here must not be mistaken for "no mint" — the
    // throw is caught and reported, and the OpenSea phases still proceed.
    let universalPlans: UniversalMintPlan[] = [];
    try {
      universalPlans = await findAllUniversalMints(
        nftInput, provider, wallets[0].address, BigInt(quantity), { rpcUrl: rpcUrls[0] }
      );
    } catch (e: any) {
      console.log(chalk.yellow(`  ⚠ On-chain probe failed: ${e?.message ?? e}`));
    }
    log.field("universal_candidates", universalPlans.length);

    if (inventory.drops.length === 0) {
      console.log(chalk.bold.white("\nUniversal mint probe"));
      console.log(
        chalk.gray("  OpenSea reports no phases — probing the contract directly...")
      );

      // A Scatter collection has no OpenSea phases, and its bespoke mint
      // entrypoint is invisible to the generic selector probe. Check Scatter
      // BEFORE that probe so a Scatter target is not reported as "no mintable
      // mechanism". The address comparison is the guard: a slug can exist on
      // both platforms for different collections.
      const scatterSlug =
        target.resolved?.scatter?.slug ??
        (target.resolved?.slug && !isSlug(nftInput) ? target.resolved.slug : null) ??
        (isSlug(nftInput) ? nftInput : null);
      if (scatterSlug) {
        const scatter = await getScatterCollection(scatterSlug);
        if (scatter && scatter.address.toLowerCase() === nftInput.toLowerCase()) {
          await runScatterWizardBranch({ log, scatter, wallets, quantity, rpcUrls, provider });
          closePrompts();
          return;
        }
        if (scatter) {
          console.log(
            chalk.yellow(
              `  ⚠ ${scatterSlug} is a Scatter collection at ${scatter.address}, not ${nftInput}.`
            )
          );
        }
      }

      if (universalPlans.length > 0) {
        const plan = universalPlans[0];
        console.log(chalk.green(`  ✓ ${plan.description}`));
        console.log(chalk.gray(`    via ${plan.adapter}`));

        // The generic adapter mints into a contract we did not positively
        // identify, so its screen is the only safety information available.
        // Warnings print BEFORE the confirmation prompt — a user who has not
        // been told the owner can still pause the sale has not consented to it.
        if (plan.screen) {
          for (const f of plan.screen.findings) {
            if (f.level === "refuse") {
              console.log(chalk.red(`    ✗ ${f.detail}`));
            } else if (f.level === "warn") {
              console.log(chalk.yellow(`    ⚠ ${f.detail}`));
            } else {
              console.log(chalk.gray(`    · ${f.detail}`));
            }
          }
        }

        // A universal plan is a single-wallet, single-contract mint. Confirm and
        // execute it directly — there is no phase matrix to pick from.
        if (!rbfDecided) {
          const enabled = opts.rbf ?? (process.stdin.isTTY
            ? await askRbf()
            : false);
          rbfOpts = { enabled };
          rbfDecided = true;
          log.field("rbf", String(enabled));
          if (enabled) {
            console.log(chalk.gray("  RBF on: a pending mint will be re-signed at a higher tip after 2.5s."));
          }
        }
        const didConfirm = await askYesNo(
          `Mint ${quantity} × ${plan.description}?`,
          true
        );
        if (!didConfirm) {
          console.log(chalk.yellow("\n  Aborted — nothing was sent.\n"));
          closePrompts();
          return;
        }

        // ── 15b-equivalent. Schedule the sell plan BEFORE broadcast, exactly
        // like the phase path: an offer book read now is stale by T-0, so only
        // the gas cost is quoted here and the offers are read after the mint,
        // per wallet, by runSellAfterMint.
        let sellPlan: SellPlan | null = null;
        if (slug && apiKey) {
          sellPlan = await planSellAfterMint({
            chainKey,
            apiKey,
            symbol: chainProfile.nativeSymbol,
            mintQuantity: quantity,
            valuePerWallet: plan.value,
            rpcUrl: rpcUrls[0],
          });
        } else {
          console.log(
            chalk.gray(
              slug
                ? "\n  (no OpenSea API key — sell-after-mint is unavailable)"
                : "\n  (no collection slug — sell-after-mint is unavailable)"
            )
          );
        }
        log.field("sell_after_mint", sellPlan?.enabled ? "enabled" : "off");

        // Release stdin before the blast, then mint. When a sell was opted in,
        // also wait for receipts: selling must be driven by confirmed SUCCESS
        // outcomes, never by a broadcast that might have reverted.
        closePrompts();
        const outcomes = await executeUniversalMint(
          plan, walletKeys, rpcUrls, chainProfile, gas, quantity, rbfOpts,
          { waitForReceipts: sellPlan?.enabled ?? false }
        );

        // ── 17-equivalent. Only confirmed successes are sold; failed, reverted
        // and UNKNOWN wallets are skipped by runSellAfterMint itself.
        if (sellPlan?.enabled) {
          await runSellAfterMint({
            sellPlan,
            walletKeys,
            contract: nftInput,
            slug: slug!,
            chainKey,
            apiKey: apiKey!,
            rpcUrl: rpcUrls[0],
            chainId: chainProfile.chainId,
            symbol: chainProfile.nativeSymbol,
            mintOutcomes: outcomes,
          });
        }
        return;
      }

      console.log(chalk.yellow("  ✗ No mintable mechanism found on this contract."));
      // explainFailure wants the attempts array, which findAllUniversalMints
      // does not return — run the single-plan variant purely for its diagnostics.
      const diagnostic = await findUniversalMint(
        nftInput, provider, wallets[0].address, BigInt(quantity), { rpcUrl: rpcUrls[0] }
      );
      console.log(chalk.gray(explainFailure(diagnostic)));

      // Explain WHY, when the contract is a SeaDrop drop with non-public
      // mechanisms. Reads getMintMechanisms() to warn
      // that a public fallback does not cover the wallet's spot. Without this the
      // user is left guessing whether the failure is a closed sale, a missing
      // allowlist spot, or a token gate.
      try {
        const mech = await getMintMechanisms(rpcUrls[0], nftInput);
        if (mech.signers.length > 0 || mech.tokenGated.length > 0) {
          const kinds: string[] = [];
          if (mech.signers.length > 0) kinds.push("signed (needs an OpenSea signature)");
          if (mech.tokenGated.length > 0) kinds.push("token-gated (needs a held NFT)");
          console.log(
            chalk.yellow(
              `\n  This drop uses ${kinds.join(" and ")} — a public mint will not cover your wallet.`
            )
          );
          console.log(
            chalk.gray(
              `  You need to be on its allowlist, or hold its token, before it opens.`
            )
          );
        }
      } catch (e) {
        swallow(e, "wizard.ts:is");
        // Best-effort diagnostic — never block the refusal on it.
      }

      console.log(
        chalk.gray(
          "\n  This may not be a mintable contract, the sale may be closed, or it may\n" +
            "  need an allowlist proof / signature this tool cannot obtain."
        )
      );
      closePrompts();
      return;
    }

    // ── 8c. Report any on-chain candidate OpenSea did not surface ──────────
    // When OpenSea found phases AND the on-chain probe found a different,
    // cheaper route, say so. Silently preferring OpenSea would mint at the
    // higher price with no explanation.
    if (inventory.drops.length > 0 && universalPlans.length > 0) {
      const best = universalPlans[0];
      console.log(
        chalk.gray(
          `\n  On-chain probe also found: ${best.description} via ${best.adapter}` +
            ` — compare against the OpenSea phase price before choosing.`
        )
      );
    }

    // ── 8d. Warm SIWE sessions ──────────────────────────────────────────────
    // Only now, after a platform has actually claimed the contract and phases
    // exist. Warming earlier meant paying a login round trip per wallet for
    // targets that need no session at all (a plain ERC721 with its own mint()),
    // and a SIWE failure was reported as a warning on runs where it made no
    // difference. A session is only required for the signed/allowlist path.
    //
    // A failure here is non-fatal: public phases mint on-chain and never touch
    // OpenSea. The eligibility probe reports per-wallet session state.
    console.log(chalk.bold.white("\nOpenSea sessions"));
    console.log(chalk.gray(`  Warming SIWE sessions for ${wallets.length} wallet(s)...`));

    const sessionResults = await warmAllSessions(wallets, apiKey);
    log.field("sessions_ready", sessionResults.filter((s) => s.session).length);
    log.field("sessions_failed", sessionResults.filter((s) => !s.session).length);

    for (const result of sessionResults) {
      const label = `${result.wallet.address.slice(0, 6)}…${result.wallet.address.slice(-4)}`;
      if (result.session) {
        console.log(chalk.green(`  ✓ [W${result.walletIndex}] ${label} session ready`));
      } else {
        console.log(chalk.yellow(`  ⚠ [W${result.walletIndex}] ${label} session failed: ${result.error}`));
      }
    }

    // ── 9. Probe eligibility for EACH wallet against EACH phase ──────────────
    console.log(chalk.bold.white("\nEligibility probe"));
    console.log(chalk.gray(`  Probing ${wallets.length} wallet(s) × ${inventory.drops.length} phase(s)...`));

    const walletEligibilities = await probeAllWallets(
      wallets, walletKeys, inventory, sessionResults, apiKey, quantity, slug, chainKey
    );

    // ── 10. Report eligibility matrix ────────────────────────────────────────
    printEligibilityReport(walletEligibilities, inventory);

    // ── 11. Let user pick wallet + phase ────────────────────────────────────
    const selection = await promptWalletAndPhase(walletEligibilities, walletKeys, quantity);
    if (selection === null) {
      console.log(chalk.yellow("\n  Aborted — nothing was sent.\n"));
      closePrompts();
      return;
    }

    const { walletIndex, wallet, phaseIndex } = selection;
    const selectedDrop = inventory.drops[phaseIndex];
    const walletEligibility = walletEligibilities[walletIndex];
    const phaseEligibility = walletEligibility.phaseReports[phaseIndex];

    // ── 11a. The drop's own contract outranks the collection's metadata ──────
    // OpenSea can name two different contracts for one drop: the collection
    // record and the drop record. The collection pointer goes stale — verified
    // on lagrange-bend-by-jiwa, where /collections/… named a 90-byte proxy with
    // no drop while /drops/… named the contract that actually holds it. The
    // drop's contract_address is the one its mint is configured on, so it wins;
    // the mismatch is reported rather than applied silently.
    let mintContract = nftInput;
    const dropContract = selectedDrop.nftContract;
    if (dropContract && dropContract.toLowerCase() !== nftInput.toLowerCase()) {
      console.log(
        chalk.yellow(
          `\n  ⚠ Collection metadata says ${nftInput}, but this drop's contract is ${dropContract}.`
        )
      );
      console.log(
        chalk.gray(`    Minting ${dropContract} — the contract the drop is configured on.`)
      );
      log.field("contract_reconciled", `${nftInput} -> ${dropContract}`);
      mintContract = dropContract;
    }

    // ── 11b. Reconcile the quantity with what this phase allows ────────────
    // The eligibility probe ran before this point, so the cap is already known.
    // Asking here (rather than at the quantity prompt) is what makes the answer
    // meaningful — the cap is per phase, and the phase is chosen here.
    const reconciled = await reconcileQuantityWithCap(quantity, phaseEligibility.walletMintable);
    if (reconciled.aborted) {
      console.log(chalk.yellow("\n  Aborted — nothing was sent.\n"));
      closePrompts();
      return;
    }
    if (reconciled.quantity !== quantity) {
      console.log(chalk.gray(`  Quantity: ${quantity} → ${reconciled.quantity}`));
      quantity = reconciled.quantity;
    }

    log.field("selected_wallet", wallet.address);
    log.field("selected_phase", selectedDrop.name || selectedDrop.dropId);
    log.field("mint_mode", phaseEligibility.mode);

    // ── 12. Timing ──────────────────────────────────────────────────────────
    // --at / --when-open skip the prompt; otherwise ask.
    //
    // A zero startTime means "unknown", not 1970. Defaulting to `new Date(0)`
    // made the snipe compute a negative delay and fire immediately — outside the
    // stage window, so the signed tx reverts and costs gas.
    const knownStart = selectedDrop.startTime > 0 ? new Date(selectedDrop.startTime * 1000) : null;
    let targetStart: Date;
    let timingLabel: string;
    if (opts.at) {
      const unix = parseWhen(opts.at);
      targetStart = new Date(unix * 1000);
      timingLabel = `--at ${opts.at}`;
      console.log(chalk.gray(`  Scheduled for ${formatLocalTime(targetStart)} (${timingLabel})`));
    } else if (opts.whenOpen) {
      if (!knownStart) {
        throw new Error("Cannot use --when-open: the opening time is unknown for this phase.");
      }
      targetStart = knownStart;
      timingLabel = "when-open (poll on-chain)";
      console.log(chalk.gray("  Will poll the on-chain open time."));
    } else if (knownStart) {
      const prompted = await promptTiming(knownStart);
      if (!prompted.targetStart) {
        // The user declined to wait for the stage. Abort rather than silently
        // falling back to the stage's start time — that would schedule a mint
        // they just said they did not want.
        console.log(chalk.yellow("\n  Not scheduled — nothing was sent.\n"));
        closePrompts();
        return;
      }
      targetStart = prompted.targetStart;
      timingLabel = prompted.timingLabel;
    } else {
      // Unknown opening time. Never silently default to "now".
      console.log(chalk.yellow(`\n  ⚠ The opening time for this phase is unknown.`));
      const answer = (await askText(
        chalk.gray(`  Fire when? (ISO, "in 5m", "30s", "HH:MM", or "now"): `)
      )).trim();
      if (!answer || answer.toLowerCase() === "now") {
        targetStart = new Date();
        timingLabel = "immediately (opening time unknown)";
      } else {
        targetStart = new Date(parseWhen(answer) * 1000);
        timingLabel = `at ${formatLocalTime(targetStart)}`;
      }
    }
    // ── 12a. Replace-by-fee ─────────────────────────────────────────────────
    // Opt-in: a stuck tx gets re-signed at the same nonce with a higher tip.
    // --rbf sets it headlessly; without it, ask only on a TTY.
    if (!rbfDecided) {
      const enabled = opts.rbf ?? (process.stdin.isTTY
        ? await askRbf()
        : false);
      rbfOpts = { enabled };
      rbfDecided = true;
      log.field("rbf", String(enabled));
      if (enabled) {
        console.log(chalk.gray("  RBF on: a pending mint will be re-signed at a higher tip after 2.5s."));
      }
    }

    // ── 12b. Price protection ───────────────────────────────────────────────
    // --max-price sets the cap; otherwise the user is
    // asked. Without it a drop that raised its price between planning and firing
    // would be minted at the new price with no warning.
    let maxPriceWei: bigint | null = null;
    if (opts.maxPrice) {
      const priceSpec = parsePriceSpec(opts.maxPrice, quantity);
      if (priceSpec) {
        maxPriceWei = priceSpec.isUnlimited ? null : priceSpec.maxPriceWei;
        console.log(chalk.gray(`  Price protection: ${priceSpec.display}`));
      }
    }

    // ── 14. Balances + affordability ─────────────────────────────────────────
    console.log(chalk.bold.white("\nWallets"));
    const balances = await Promise.all(
      wallets.map((w) => provider.getBalance(w.address).catch(() => null))
    );
    const symbol = chainProfile.nativeSymbol;
    console.log(chalk.gray(`  Native token: ${symbol}`));

    // Determine required funds based on mint mode
    let valuePerWallet: bigint;
    if (phaseEligibility.mode === "public") {
      // Public mint — price from on-chain. The plan is tried across every RPC in
      // order and names which read failed; a bare null here is what produced a
      // cause-free refusal.
      const attempt = await buildLocalMintPlanOnAnyRpc(rpcUrls, mintContract, quantity);
      if (!attempt.plan) {
        // The affordability verdict below can never run once the plan is gone,
        // so surface the balances now — an underfunded wallet is the most likely
        // reason the user reached this screen at all.
        const held = balances
          .map((b, i) =>
            b == null
              ? `${wallets[i].address.slice(0, 10)}… balance unreadable`
              : `${wallets[i].address.slice(0, 10)}… ${formatEther(b)} ${symbol}`,
          )
          .join("; ");
        throw new Error(
          `Could not build a local mint plan for ${mintContract}: ${attempt.reason}. Balances — ${held}.`,
        );
      }
      valuePerWallet = attempt.plan.value;
    } else {
      // Signed/allowlist mint — price from payload
      valuePerWallet = phaseEligibility.signedPayload?.value || selectedDrop.mintPrice * BigInt(quantity);
    }

    const required = BigInt(gas.defaultGasLimit) * gas.maxFeePerGasWei + valuePerWallet;

    const input: SnipeReadyInput = {
      chainProfile,
      rpcUrls,
      wallets,
      balances,
      nftContract: mintContract,
      quantity,
      valuePerWallet,
      required,
      gasLimit: gas.defaultGasLimit,
      maxFeePerGas: gas.maxFeePerGasWei,
      maxPriorityFeePerGas: gas.maxPriorityFeePerGasWei,
      targetStart: targetStart,
      timingLabel,
      // Only suppress the final "Fire?" when a FUTURE fire time was actually
      // chosen. An already-open stage never reached promptTiming's question, so
      // it must still get the last-second confirmation before the blast.
      timingDecided: targetStart > new Date(),
      modeLabel: `${phaseEligibility.mode === "public" ? "PUBLIC (on-chain)" : "SIGNED (OpenSea)"} — ${selectedDrop.name || "selected phase"}`,
      targetLabel: target.label,
      promptForGas: false,
    };

    const { shortCount } = displayBalances(input);
    if (shortCount === wallets.length) {
      throw new Error("Every wallet is underfunded — nothing could be broadcast.");
    }

    // ── 15. Confirm ────────────────────────────────────────────────────────
    const didConfirm = await confirmSnipe(input);
    if (!didConfirm) {
      closePrompts();
      return;
    }

    closePrompts();

    // ── 15b. Sell-after-mint scheduling ────────────────────────────────────
    // Scheduled BEFORE the mint, on purpose. An offer book read now is stale by
    // T-0, so nothing is quoted from it here: only the gas cost is estimated.
    // The offers themselves are read after the mint, per wallet, one at a time.
    let sellPlan: SellPlan | null = null;
    if (slug && apiKey) {
      sellPlan = await planSellAfterMint({
        chainKey,
        apiKey,
        symbol,
        mintQuantity: quantity,
        valuePerWallet,
        rpcUrl: rpcUrls[0],
      });
    } else {
      console.log(
        chalk.gray(
          slug
            ? "\n  (no OpenSea API key — sell-after-mint is unavailable)"
            : "\n  (no collection slug — sell-after-mint is unavailable)"
        )
      );
    }

    // ── 16. Execute ──────────────────────────────────────────────────────────
    // Per-wallet mint outcome, kept so the sell step can act on exactly the
    // wallets whose mint succeeded — a failed mint must not sell anything.
    let mintOutcomes: {
      walletIndex: number;
      address: string;
      txHash: string | null;
      status: string;
    }[] = [];

    // Wallets already offered by the wave-1 sale, and that sale's tail. Both are
    // held by the shared helper because the onWave callback (inside the snipe
    // call below) and the post-run sell step both close over them.
    const waveSell = createWaveSell({
      sellPlan,
      walletKeys,
      contract: mintContract,
      slug: slug ?? "",
      chainKey,
      apiKey: apiKey ?? "",
      rpcUrl: rpcUrls[0],
      chainId: chainProfile.chainId,
      symbol: chainProfile.nativeSymbol,
    });

    if (phaseEligibility.mode === "public") {
      // Public phase — on-chain calldata, no OpenSea needed
      const attempt = await buildLocalMintPlanOnAnyRpc(rpcUrls, mintContract, quantity);
      if (!attempt.plan) {
        throw new Error(`Could not build a local mint plan for ${mintContract}: ${attempt.reason}`);
      }
      const localPlan = attempt.plan;

      mintOutcomes = (await localPublicSnipe({
        nftContract: mintContract,
        quantity,
        // A positional target: hold for the supply that lands the mint on this id.
        fireOnSupplyReached: opts.tokenId ? { tokenId: opts.tokenId, quantity } : undefined,
        walletKeys,
        rpcUrls,
        maxFeePerGas: gas.maxFeePerGasWei,
        maxPriorityFee: gas.maxPriorityFeePerGasWei,
        gasLimit: gas.defaultGasLimit,
        targetStart: targetStart || new Date(selectedDrop.startTime * 1000),
        plan: localPlan,
        maxPriceWei,
        rbf: rbfOpts,
      }));
    } else {
      // Signed/allowlist phase — needs OpenSea signed payload.
      //
      // A future phase has no payload yet: OpenSea only signs for a live stage.
      // Throwing here made every future signed phase un-mintable — the run
      // aborted before the timing prompt and before the T-0 fetch that would
      // have produced the payload. The payload is only required when the phase
      // is actually open (or already passed).
      const phaseOpensInFuture =
        selectedDrop.startTime > 0 && selectedDrop.startTime * 1000 > Date.now();

      if (!phaseEligibility.signedPayload && !phaseOpensInFuture) {
        throw new Error(
          `Signed payload unavailable for phase "${selectedDrop.name || "selected"}".\n` +
            `  OpenSea did not return wallet-specific signed data.\n` +
            `  Get an OpenSea API key and ensure your wallet is allowlisted.\n` +
            `  Or switch to a public phase if one is available.`
        );
      }

      const payload = phaseEligibility.signedPayload;
      const mintPlan = payload
        ? buildFcfsMintPlan(
            payload, gas.defaultGasLimit, gas.maxFeePerGasWei, gas.maxPriorityFeePerGasWei, quantity
          )
        : null;

      // Pre-fetch a signed payload for EVERY wallet now, while the drop is still
      // future. mintSignature is wallet-specific, so each wallet needs its own.
      // Passing these in keeps the T-0 path free of API calls.
      //
      // For a future phase the payload does not exist yet, so there is nothing to
      // pre-fetch — every wallet is pushed as null and phase 2 fetches at T-0.
      if (phaseOpensInFuture) {
        console.log(
          chalk.gray(
            `\n  Phase opens ${formatRemaining(selectedDrop.startTime * 1000 - Date.now())} — ` +
              `payloads will be fetched at T-0.`
          )
        );
      } else {
        console.log(chalk.gray(`\n  Pre-fetching signed payloads for ${walletKeys.length} wallet(s)...`));
      }
      // Fetch all payloads CONCURRENTLY. A sequential loop here adds one
      // round-trip per wallet before the timer even starts — 8 wallets at ~1s
      // each is 8 seconds of avoidable delay, and the whole point of the
      // pre-fetch is to have the payload in hand well before T-0.
      //
      // Each fetch is independently guarded so one failure cannot reject the
      // batch (Promise.all would reject on the first throw).
      const preFetched: (FcfsSignedPayload | null)[] = await Promise.all(
        walletKeys.map(async (_, i) => {
          if (phaseOpensInFuture) return null;
          const w = new Wallet(walletKeys[i]);
          try {
            const p = await fetchSignedPayloadForWallet(
              mintContract,
              quantity,
              w.address,
              apiKey,
              { timeoutMs: 15000, session: sessionResults[i]?.session ?? null, slug: slug || undefined, chainKey },
            );
            if (!p) console.log(chalk.yellow(`    ${w.address} — no payload (will retry at T-0)`));
            return p;
          } catch (err: any) {
            console.log(chalk.yellow(`    ${w.address} — pre-fetch failed: ${err.message}`));
            return null;
          }
        })
      );

      const snipeResults = await executeFcfsSnipe({
        nftContract: mintContract,
        quantity,
        walletKeys,
        rpcUrls,
        maxFeePerGas: gas.maxFeePerGasWei,
        maxPriorityFeePerGas: gas.maxPriorityFeePerGasWei,
        // Signed/allowlist stages need the higher floor. A GAS_LIMIT set in .env
        // (250000 here) is a public-mint ceiling; passing it verbatim to a
        // merkle-proof mint reverts on out-of-gas at T-0, unrecoverably.
        gasLimit: gas.maxGasLimit,
        targetStart: targetStart || new Date(selectedDrop.startTime * 1000),
        plan: mintPlan,
        payloads: preFetched,
        sessions: sessionResults.map((sr) => sr.session),
        // T-0 payload fetches (pre-poll, fallback, straggler retries) use this
        // key; omitting it left the live phase running session-only and hitting
        // 401 "Missing an API Key".
        openSeaApiKey: apiKey || undefined,
        slug: slug || undefined,
        chainKey,
        maxPriceWei,
        // OpenSea's per-wallet quote for the selected stage, so a price that
        // rose after the eligibility check is refused before fetching a payload.
        quotedPriceWei: phaseEligibility.priceWei ?? null,
        // A future phase has no payload yet. Phase 1 must not fetch one (it
        // would always come back null and drop the wallet); phase 2 fetches at
        // T-0 instead.
        phaseOpensInFuture,
        // The stage the user picked. A payload whose own stage is known and
        // differs is refused instead of firing a calldata for another window.
        expectedStage: {
          uuid: selectedDrop.dropId || null,
          type: selectedDrop.type ?? null,
          startTime: selectedDrop.startTime > 0 ? selectedDrop.startTime : null,
          endTime: selectedDrop.endTime > 0 ? selectedDrop.endTime : null,
          index: selectedDrop.stageIndex ?? null,
        },
        // Re-read the per-wallet cap at T-0. A drop's limit can be edited in the
        // last minutes before its stage opens, and the signed calldata binds the
        // quantity — when this comes back lower, the fire path re-fetches every
        // payload at the reduced quantity instead of broadcasting one that
        // would revert.
        recheckMintable: async (walletAddress: string) => {
          const session = sessionResults[walletIndex]?.session ?? null;
          const report = await getPhaseEligibility({
            drop: selectedDrop,
            wallet: walletAddress.toLowerCase(),
            slug: slug || undefined,
            cookie: session ? sessionToStoredSessionCookie(session) : null,
            apiKey,
            timeoutMs: 8000,
          });
          return report?.walletMintable ?? null;
        },
        // Sell the wallets that were ready at T-0 as soon as they are minted.
        // A wallet whose payload never arrives holds the run open for its full
        // retry window, and the sell step runs after the snipe returns — so one
        // dead wallet delayed the sale of every wallet that did mint. Only
        // confirmed SUCCESS wallets are sold here; UNKNOWN ones wait for the
        // receipt re-check.
        onWave: waveSell.onWave,
        rbf: rbfOpts,
      });
      // The wave-1 sale runs concurrently with the straggler tail; make sure it
      // has finished before the post-run sale so the two never overlap.
      await waveSell.finish();
      mintOutcomes = snipeResults.map((r) => ({
        walletIndex: r.walletIndex,
        address: r.walletAddress,
        txHash: r.txHash ?? null,
        status:
          // Prefer the confirmed tri-state from the snipe; fall back to the
          // old derivation for results built before the receipt stage.
          r.status ??
          (r.receipt?.status === "REVERTED"
            ? "REVERTED"
            : r.success
              ? "SUCCESS"
              : "FAILED"),
      }));
    }

    // ── 16b. Report the outcome ──────────────────────────────────────────────
    //
    // mintOutcomes was previously assigned and then only handed to the sell step,
    // which ignores it. A mint that failed silently therefore produced NO output
    // at all: the run printed the last progress line ("Phase is live — fetching
    // signed payloads…") and then ended, looking like an abort with no cause.
    //
    // Every wallet must be accounted for, including the ones that never got a
    // result object (those are reported as NOT SENT below).
    {
      const reported = new Map(mintOutcomes.map((o) => [o.walletIndex, o]));
      console.log(chalk.bold.white("\n──────── MINT OUTCOME ────────"));
      let anySent = false;
      let anySuccess = false;
      for (let i = 0; i < walletKeys.length; i++) {
        const w = new Wallet(walletKeys[i]);
        const o = reported.get(i);
        if (!o) {
          console.log(chalk.gray(`  [W${i}] ${w.address} — NOT SENT (no result)`));
          continue;
        }
        if (o.txHash) {
          anySent = true;
          const ok = o.status === "SUCCESS";
          if (ok) anySuccess = true;
          console.log(
            ok
              ? chalk.green(`  [W${i}] ${w.address} — ${o.status} — ${o.txHash}`)
              : chalk.yellow(`  [W${i}] ${w.address} — ${o.status} — ${o.txHash}`)
          );
        } else {
          console.log(chalk.red(`  [W${i}] ${w.address} — ${o.status} (no tx hash)`));
        }
      }
      if (!anySent) {
        console.log(chalk.red("\n  No transaction was broadcast for any wallet."));
      } else if (!anySuccess) {
        console.log(chalk.yellow("\n  Transactions were broadcast but none confirmed successful."));
      }
    }

    // ── 17. Sell after mint ──────────────────────────────────────────────────
    if (sellPlan?.enabled) {
      await runSellAfterMint({
        sellPlan,
        walletKeys,
        contract: mintContract,
        slug: slug!,
        chainKey,
        apiKey: apiKey!,
        rpcUrl: rpcUrls[0],
        chainId: chainProfile.chainId,
        symbol: chainProfile.nativeSymbol,
        mintOutcomes: waveSell.pending(mintOutcomes),
      });
    }
  } finally {
    // ethers keeps a polling timer alive on every provider; without an explicit
    // destroy the wizard finishes its work but the process never exits.
    try {
      provider.destroy();
    } catch (e) {
      swallow(e, "wizard.ts:answer");
      // Already destroyed.
    }
  }
}

// ── Universal mint execution ────────────────────────────────────────────────
//
// Broadcasts a plan produced by findUniversalMint. Unlike the phase paths this
// has no signed payload and no per-wallet variation — the calldata is identical
// for every wallet, so it is encoded once and blasted to every endpoint.

interface UniversalTxRequest {
  to: string;
  data: string;
  value: bigint;
  gasLimit: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export async function executeUniversalMint(
  plan: UniversalMintPlan,
  walletKeys: string[],
  rpcUrls: string[],
  chainProfile: ChainProfile,
  gas: { defaultGasLimit: number; maxFeePerGasWei: bigint; maxPriorityFeePerGasWei: bigint },
  quantity: number,
  rbf?: RbfOptions,
  opts?: { waitForReceipts?: boolean }
): Promise<MintOutcome[]> {
  console.log(chalk.bold.white("\nBroadcasting"));
  console.log(chalk.gray(`  ${walletKeys.length} wallet(s) × ${rpcUrls.length} endpoint(s)`));
  if (plan.credentialOwner && walletKeys.length > 1) {
    throw new Error(
      `credential is bound to ${plan.credentialOwner} — refusing to blast one calldata across ${walletKeys.length} wallets`
    );
  }
  const sendValue = plan.msgValue ?? plan.value;

  const results: { wallet: string; ok: boolean; hash?: string; error?: string }[] = [];
  const broadcasts: {
    walletIndex: number;
    wallet: Wallet;
    txRequest: UniversalTxRequest;
    nonce: number;
    hash: string;
    endpoints: RpcEndpoint[];
  }[] = [];

  // A provider-less Wallet signs exactly what it is given (ethers v6
  // BaseWallet.signTransaction does not populate), so a missing nonce or chain id
  // defaults to 0 — and every node rejects a chainId-0 transaction with
  // "transaction type not supported". One shared provider supplies both.
  const nonceProvider = rpcProvider(rpcUrls[0], undefined, { staticNetwork: true });

  try {
  for (let wi = 0; wi < walletKeys.length; wi++) {
    const key = walletKeys[wi];
    const wallet = new Wallet(key);
    const txRequest: UniversalTxRequest = {
      to: plan.to,
      data: plan.data,
      value: sendValue,
      gasLimit: gas.defaultGasLimit,
      maxFeePerGas: gas.maxFeePerGasWei,
      maxPriorityFeePerGas: gas.maxPriorityFeePerGasWei,
    };

    // Re-simulate immediately before signing. The plan was simulated during
    // discovery, but a live sale can close between then and now — and a revert
    // costs gas to discover on-chain.
    const simProvider = rpcProvider(rpcUrls[0], undefined, { staticNetwork: true });
    let sim: SimulateResult;
    try {
      sim = await simulateTx(simProvider, {
        to: plan.to,
        from: wallet.address,
        data: plan.data,
        value: sendValue,
      });
    } finally {
      // ethers keeps a polling timer alive on every provider. Without an
      // explicit destroy the process never exits — the work is done but the
      // event loop stays busy forever.
      try {
        simProvider.destroy();
      } catch (e) {
        swallow(e, "wizard.ts:executeUniversalMint");
        // Already destroyed.
      }
    }
    if (!sim.ok && sim.reverted) {
      const classified = classifyRevert(sim.reason);
      results.push({
        wallet: wallet.address,
        ok: false,
        error: `${classified ? `[${classified.label}] ` : ""}${sim.reason ?? "reverted"}`,
      });
      continue;
    }

    // Freshness revalidation immediately before signing (quote, terms, permit,
    // --max-price ceiling, wallet binding). Any refusal stops this wallet.
    const refusals = await precheckUniversalPlan(plan, wallet.address);
    if (refusals.length) {
      results.push({ wallet: wallet.address, ok: false, error: refusals.join("; ") });
      console.log(chalk.yellow(`  ⚠ ${short(wallet.address)} — ${refusals.join("; ")}`));
      continue;
    }

    try {
      // Read the nonce here, immediately before signing: any intervening wallet
      // activity advances it and every endpoint then rejects the tx as
      // "nonce too low".
      const nonce = await nonceProvider.getTransactionCount(wallet.address, "pending");
      const signed = await wallet.signTransaction({
        ...txRequest,
        nonce,
        chainId: chainProfile.chainId,
      });
      const endpoints = parseRpcEndpoints(rpcUrls);
      const { txHash } = blastToAll(signed, endpoints);
      consumeUniversalCredential(plan); // single-use permits never survive into RBF
      broadcasts.push({ walletIndex: wi, wallet, txRequest, nonce, hash: txHash, endpoints });
      results.push({ wallet: wallet.address, ok: true, hash: txHash });
      console.log(chalk.green(`  ✓ ${short(wallet.address)} — ${short(txHash)}`));
    } catch (err: any) {
      results.push({ wallet: wallet.address, ok: false, error: err.message });
      console.log(chalk.red(`  ✗ ${short(wallet.address)} — ${err.message}`));
    }
  }
  } finally {
    // ethers keeps a polling timer alive on every provider; without an explicit
    // destroy the process never exits.
    try {
      nonceProvider.destroy();
    } catch (e) {
      swallow(e, "wizard.ts:executeUniversalMint");
      // Already destroyed.
    }
  }

  const okCount = results.filter((r) => r.ok).length;
  console.log(chalk.bold(`\n  ${okCount}/${results.length} wallet(s) broadcast`));
  if (okCount === 0) {
    throw new Error("Every wallet failed to broadcast — nothing was sent.");
  }

  // Receipts are only awaited when RBF is on (it needs them anyway) or when a
  // sell was opted in. Otherwise keep the original fire-and-forget behaviour.
  // A sell must never be driven by a broadcast alone: the receipt is the only
  // proof the tokens actually landed.
  const statusByIndex = new Map<number, string>();
  const hashByIndex = new Map<number, string>();
  if (rbf?.enabled) {
    console.log(chalk.gray("\n  RBF watch: waiting for receipts..."));
    await Promise.all(
      broadcasts.map(async (b) => {
        const monitor = createRbfMonitor(rbf, {
          walletIndex: b.walletIndex,
          address: b.wallet.address,
          wallet: b.wallet,
          txHash: b.hash,
          nonce: b.nonce,
          to: String(b.txRequest.to ?? ""),
          data: String(b.txRequest.data ?? "0x"),
          value: BigInt(b.txRequest.value ?? 0),
          gasLimit: Number(b.txRequest.gasLimit),
          maxFeePerGas: BigInt(b.txRequest.maxFeePerGas ?? 0),
          maxPriorityFeePerGas: BigInt(b.txRequest.maxPriorityFeePerGas ?? 0),
          chainId: chainProfile.chainId,
          endpoints: b.endpoints,
          rpcUrls,
        });
        const receipt = await waitForReceipt(b.hash, rpcUrls, 60_000, {
          onStalled: (elapsed) => monitor.onStalled(elapsed),
          stallAfterMs: rbf.triggerMs ?? 2500,
        });
        const finalHash = monitor.currentHash();
        hashByIndex.set(b.walletIndex, finalHash);
        statusByIndex.set(
          b.walletIndex,
          receipt ? (receipt.status === "SUCCESS" ? "SUCCESS" : "FAILED") : "UNKNOWN"
        );
        console.log(
          receipt
            ? chalk.green(`  ✓ ${short(b.wallet.address)} ${receipt.status} — ${short(finalHash)}`)
            : chalk.yellow(`  ⚠ ${short(b.wallet.address)} no receipt — ${explorerTx(chainProfile.chainId, finalHash)}`)
        );
      })
    );
  } else if (opts?.waitForReceipts) {
    console.log(chalk.gray("\n  Receipt watch: confirming mints before selling..."));
    await Promise.all(
      broadcasts.map(async (b) => {
        const receipt = await waitForReceipt(b.hash, rpcUrls, 60_000);
        hashByIndex.set(b.walletIndex, b.hash);
        statusByIndex.set(
          b.walletIndex,
          receipt ? (receipt.status === "SUCCESS" ? "SUCCESS" : "FAILED") : "UNKNOWN"
        );
        console.log(
          receipt
            ? chalk.green(`  ✓ ${short(b.wallet.address)} ${receipt.status} — ${short(b.hash)}`)
            : chalk.yellow(`  ⚠ ${short(b.wallet.address)} no receipt — ${explorerTx(chainProfile.chainId, b.hash)}`)
        );
      })
    );
  }

  // results[] is appended once per wallet in loop order, so its index is the
  // wallet index. Broadcast failures have no hash and are FAILED; broadcasts
  // with no awaited receipt stay UNKNOWN and are skipped by the sell step.
  const outcomes: MintOutcome[] = results.map((r, wi) => ({
    walletIndex: wi,
    address: r.wallet,
    txHash: hashByIndex.get(wi) ?? r.hash ?? null,
    status: r.ok ? (statusByIndex.get(wi) ?? "UNKNOWN") : "FAILED",
  }));
  if (statusByIndex.size) {
    const tally = (s: string) => outcomes.filter((o) => o.status === s).length;
    console.log(
      chalk.gray(
        `\n  Confirmed: ${tally("SUCCESS")} SUCCESS / ${tally("FAILED")} FAILED / ${tally("UNKNOWN")} UNKNOWN`
      )
    );
  }
  return outcomes;
}

// ── Phase discovery: OpenSea REST + on-chain fallback ─────────────────────────

async function discoverAllPhases(
  nftContract: string,
  slug: string | null,
  apiKey: string | null | undefined,
  chainKey: string,
  timeoutMs: number,
): Promise<CollectionDropsInventory> {
  // Try OpenSea first — works with CAs or slugs
  let inventory = await fetchAllActiveDrops(nftContract, apiKey || undefined, timeoutMs, slug || undefined, chainKey);

  // If OpenSea didn't find anything, try on-chain SeaDrop discovery
  if (inventory.drops.length === 0) {
    console.log(chalk.gray(`  OpenSea: no active phases — trying on-chain SeaDrop probe...`));
    const onChainDrops = await fetchOnChainDrops(nftContract, timeoutMs, chainKey);
    if (onChainDrops.length > 0) {
      console.log(chalk.green(`  ✓ Found ${onChainDrops.length} on-chain phase(s).`));
      inventory.drops = onChainDrops;
      inventory.fetchedAt = Date.now();
      inventory.apiKeyUsed = !!apiKey;
    } else {
      // Try single-contract on-chain drop as last resort.
      //
      // This must run regardless of whether an API key is present. Gating it on
      // `!apiKey` meant that with a key configured, a contract that OpenSea
      // simply does not index (or indexes under a slug we failed to resolve) was
      // never probed on-chain at all — the run fell straight through to the
      // universal probe with no SeaDrop phase data. A key is irrelevant to an
      // eth_call against the SeaDrop singleton.
      console.log(chalk.gray(`    OpenSea REST 404'd — checking single-contract on-chain drop...`));
      const singleDrop = await fetchSingleOnChainDrop(nftContract, 8000, chainKey);
      if (singleDrop) {
        console.log(chalk.green(`  ✓ Found on-chain drop for this contract.`));
        inventory.drops = [singleDrop];
        inventory.fetchedAt = Date.now();
        inventory.apiKeyUsed = false;
      }
    }
  }

  return inventory;
}

// ── SIWE session warming for ALL wallets ─────────────────────────────────────

interface SessionResult {
  walletIndex: number;
  wallet: Wallet;
  session: StoredSession | null;
  error: string | null;
}

// Parse a per-wallet cookie string (from getSessionCookies) into a StoredSession.
// Extracts access_token + refresh_token from the cookie jar and decodes JWT exp.
function cookiesToStoredSession(cookies: string): StoredSession | null {
  const accessMatch = cookies.match(/(?:^|;\s*)access_token=([^;]+)/);
  const refreshMatch = cookies.match(/(?:^|;\s*)refresh_token=([^;]+)/);
  const token = accessMatch?.[1]?.trim();
  const refreshToken = refreshMatch?.[1]?.trim();
  if (!token) return null;

  // Decode JWT exp claim (no verification needed — just reading expiry)
  let exp = 0;
  try {
    const parts = token.split(".");
    if (parts.length >= 2) {
      const payload = JSON.parse(Buffer.from(parts[1], "base64").toString());
      exp = (payload.exp || 0) * 1000; // JWT exp is in seconds → ms
    }
  } catch (e) { swallow(e, "wizard.ts:cookiesToStoredSession");}

  return {
    accessToken: token,
    refreshToken,
    expiresAt: exp,
  };
}

async function warmAllSessions(
  wallets: Wallet[],
  _apiKey: string | null | undefined,
): Promise<SessionResult[]> {
  const results = await Promise.all(
    wallets.map(async (w, i): Promise<SessionResult> => {
      try {
        // Each wallet gets its own SIWE session via getSessionCookies,
        // which caches per-address internally in opensea-session.ts.
        const cookies = await getSessionCookies(w);
        if (cookies) {
          // Build a per-wallet StoredSession from that wallet's cookies.
          const session = cookiesToStoredSession(cookies);
          return { walletIndex: i, wallet: w, session, error: null };
        }
        return { walletIndex: i, wallet: w, session: null, error: "SIWE login failed (no cookies returned)" };
      } catch (err: any) {
        // Non-fatal — some collections don't need sessions.
        //
        // Report the REAL cause. The previous generic "SIWE login failed" hid
        // transport faults (UND_ERR_CONNECT_TIMEOUT) behind what looked like a
        // credential problem, sending the user to check their wallet/allowlist
        // when nothing was wrong with either.
        return { walletIndex: i, wallet: w, session: null, error: err.message };
      }
    })
  );

  return results;
}

// ── Eligibility probing for ALL wallets × ALL phases ────────────────────────

async function probeAllWallets(
  wallets: Wallet[],
  walletKeys: string[],
  inventory: CollectionDropsInventory,
  sessionResults: SessionResult[],
  apiKey: string | null | undefined,
  quantity: number,
  collectionSlug: string | null,
  chainKey: string,
): Promise<WalletEligibility[]> {
  const results: WalletEligibility[] = [];
  // Soonest-starting phase first. The wizard's phase picker returns a
  // phaseIndex that the CALLER uses to index inventory.drops, so this MUST sort
  // the inventory in place — sorting a copy made the picker select the wrong
  // phase whenever the inventory was not already in start-time order.
  sortByStartTime(inventory.drops);
  const orderedDrops = inventory.drops;

  for (let wIdx = 0; wIdx < wallets.length; wIdx++) {
    const wallet = wallets[wIdx];
    const walletAddr = wallet.address.toLowerCase();
    const phaseReports: PhaseEligibility[] = [];
    const session = sessionResults[wIdx]?.session ?? null;

    for (const drop of orderedDrops) {
      const report = await probePhaseForWallet(
        wallet, walletAddr, drop, apiKey, quantity, session, collectionSlug, chainKey
      );
      phaseReports.push(report);
    }

    results.push({
      walletIndex: wIdx,
      walletAddress: wallet.address,
      phaseReports,
    });
  }

  return results;
}

async function probePhaseForWallet(
  wallet: Wallet,
  walletAddr: string,
  drop: DropPhase,
  apiKey: string | null | undefined,
  quantity: number,
  session: StoredSession | null,
  collectionSlug: string | null,
  chainKey: string,
): Promise<PhaseEligibility> {
  // 1. Run local classification
  const { mode, fireableLocally, preFetchNeeded } = classifyMintMode(drop);

  // 2. Determine eligibility.
  //
  // One provider answers the verdict. Public stages resolve locally — OpenSea
  // leaves their per-wallet fields null and no session is needed. Every other
  // stage is asked directly, and the whole-collection response is scoped to this
  // phase's stage uuid, so an open public stage elsewhere in the collection
  // cannot make a presale phase look eligible.
  //
  // It returns null when there is no session/slug to ask with, or when OpenSea's
  // answer cannot be attributed to this phase. The inventory heuristic is then
  // the fallback, and for signed stages the signed-payload fetch below is the
  // remaining evidence.
  let eligible = false;
  let reason = "";
  // Whether `eligible` is a real verdict or a guess. OpenSea returns null for
  // "could not tell"; that must never be printed as a confident "NOT ELIGIBLE".
  let eligibilityKnown = false;
  let signedPayload: FcfsSignedPayload | null = null;
  let signedPayloadError: string | null = null;

  const cookie = session ? sessionToStoredSessionCookie(session) : null;
  const baseReport = await getPhaseEligibility({
    drop,
    wallet: walletAddr,
    slug: collectionSlug,
    cookie,
    apiKey,
    timeoutMs: 12000,
  });

  if (baseReport) {
    eligible = baseReport.ourWalletEligible ?? false;
    reason = baseReport.reason;
    // "null" from OpenSea means "could not tell", not "no". Collapsing it to
    // false made an unverifiable phase print as a confident ✗ NOT ELIGIBLE,
    // which reads as a verdict the data does not support.
    eligibilityKnown = baseReport.ourWalletEligible !== null && baseReport.ourWalletEligible !== undefined;
  } else {
    const fallback = assessDropEligibility(drop, walletAddr);
    eligible = fallback.ourWalletEligible ?? false;
    reason = fallback.reason;
    eligibilityKnown = fallback.ourWalletEligible !== null && fallback.ourWalletEligible !== undefined;
  }

  // 3. Signed stages that are not a confirmed NO are still worth attempting:
  //    OpenSea only issues a per-wallet payload to allowlisted wallets, so a
  //    payload is itself evidence of eligibility. A confirmed NO skips the call.
  //
  //    "Confirmed" must mean OpenSea actually answered NO — not merely that we
  //    failed to ask. Previously this required baseReport != null, so a GraphQL
  //    error or timeout (baseReport null) left a genuinely ineligible phase
  //    looking unconfirmed, and the code went on to fetch a payload that could
  //    never exist.
  const confirmedIneligible = eligibilityKnown && eligible === false;
  if (!eligible && !confirmedIneligible && (mode === "signed" || mode === "allowlist")) {
    try {
      // Try with API key first (path A)
      signedPayload = await fetchSignedPayload(
        drop.nftContract,
        quantity,
        apiKey,
        { timeoutMs: 12000, walletAddress: wallet.address, slug: collectionSlug || undefined, chainKey },
      );

      if (signedPayload) {
        // OpenSea quoted a per-wallet price for this stage. A mismatch is worth
        // surfacing, but the units of GQL `eligiblePrice.token.unit` are not
        // documented, so we WARN rather than reject — a false rejection here
        // would silently skip a mint we were eligible for.
        if (baseReport?.priceWei != null) {
          const expectedWei = baseReport.priceWei * BigInt(quantity);
          if (signedPayload.value !== expectedWei) {
            console.warn(
              `    ⚠ Price mismatch for ${wallet.address}: payload value ${signedPayload.value} wei ` +
              `vs OpenSea quoted ${formatEther(baseReport.priceWei)} × ${quantity} = ${expectedWei} wei. Proceeding.`
            );
          }
        }
        eligible = true;
        reason = "Signed payload fetched successfully — wallet is allowlisted.";
      } else if (session) {
        // Use the per-wallet SIWE session from warmAllSessions
        signedPayload = await fetchSignedPayloadWithSession(
          drop.nftContract,
          quantity,
          session,
          apiKey,
          { timeoutMs: 12000, walletAddress: wallet.address, slug: collectionSlug || undefined, chainKey },
        );
        if (signedPayload) {
          eligible = true;
          reason = "Signed payload fetched with SIWE session — wallet is allowlisted.";
        } else {
          eligible = false;
          reason = "No signed payload available. Wallet may not be allowlisted, or needs a live session.";
        }
      } else {
        eligible = false;
        signedPayloadError = "No SIWE session available for wallet.";
        reason = "Signed payload requires OpenSea session (SIWE) — no session available.";
      }
    } catch (err: any) {
      if (err.message?.includes("rate-limited")) {
        signedPayloadError = err.message;
        eligible = false;
        reason = `OpenSea rate-limited the signed payload lookup. Retry in a few seconds.`;
      } else {
        signedPayloadError = err.message;
        eligible = false;
        reason = `Error fetching signed payload: ${err.message}`;
      }
    }
  }

  return {
    drop,
    signedPayload,
    signedPayloadError,
    priceWei: baseReport?.priceWei ?? null,
    eligible,
    eligibilityKnown,
    reason,
    mode,
    fireableLocally,
    preFetchNeeded,
    walletMintable: baseReport?.walletMintable ?? null,
  };
}

// ── Eligibility report display ────────────────────────────────────────────────

function printEligibilityReport(
  walletEligibilities: WalletEligibility[],
  inventory: CollectionDropsInventory,
): void {
  console.log(chalk.bold.white("\n═══════════════════════════════════════════════════════════════"));
  console.log(chalk.bold.white("  ELIGIBILITY REPORT"));
  console.log(chalk.bold.white("═══════════════════════════════════════════════════════════════"));

  for (let wIdx = 0; wIdx < walletEligibilities.length; wIdx++) {
    const we = walletEligibilities[wIdx];
    const shortAddr = `${we.walletAddress.slice(0, 6)}…${we.walletAddress.slice(-4)}`;

    const eligibleCount = we.phaseReports.filter((r) => r.eligible).length;
    const totalCount = we.phaseReports.length;

    console.log(chalk.bold(`\n  Wallet ${wIdx} — ${shortAddr} (${eligibleCount}/${totalCount} eligible)`));

    for (let pIdx = 0; pIdx < we.phaseReports.length; pIdx++) {
      const report = we.phaseReports[pIdx];
      const drop = report.drop;
      // 0 means "unknown", never 1970-01-01.
      const startMs = drop.startTime > 0 ? drop.startTime * 1000 : null;
      const endMs = drop.endTime > 0 ? drop.endTime * 1000 : null;
      const now = Date.now();
      const isLive = startMs != null && endMs != null && now >= startMs && now < endMs;
      const notStarted = startMs != null && now < startMs;

      const liveBadge = isLive
        ? chalk.green("(LIVE)")
        : notStarted
          ? chalk.yellow("(future)")
          : endMs == null
            ? chalk.gray("(unknown window)")
            : chalk.gray("(ended)");

      const modeBadge =
        report.mode === "public"
          ? chalk.green("[PUBLIC]")
          : report.mode === "signed"
            ? chalk.blue("[SIGNED]")
            : report.mode === "allowlist"
              ? chalk.magenta("[ALLOWLIST]")
              : chalk.gray(`[${report.mode?.toUpperCase() || "UNKNOWN"}]`);

      // Distinguish "no" from "could not tell". A missing session or an
      // unresolved lookup is UNKNOWN — printing "NOT ELIGIBLE" for it is a
      // false verdict, and it is the difference between "wait" and "give up".
      //
      // eligibilityKnown is the deciding flag: an explicit NO from OpenSea (or
      // from the on-chain allowlist) is a verdict; anything derived from a
      // failed lookup is not.
      const eligBadge = report.eligible
        ? chalk.green("✓ ELIGIBLE")
        : report.signedPayload
          ? chalk.green("✓ ELIGIBLE (signed)")
          : report.signedPayloadError?.includes("rate-limit")
            ? chalk.yellow("⚠ RATE-LIMITED")
            : report.signedPayloadError
              ? chalk.yellow("⚠ UNKNOWN — could not verify")
              : report.eligibilityKnown
                ? chalk.red("✗ NOT ELIGIBLE")
              : chalk.yellow("⚠ UNKNOWN — could not verify");

      console.log(chalk.gray(`    └─ Phase ${pIdx}: ${drop.name || "unnamed"} ${modeBadge} ${liveBadge} ${eligBadge}`));
      console.log(chalk.gray(`       type: ${drop.type || "unknown"} | price: ${formatDropPrice(drop)} ETH`));
      console.log(
        report.walletMintable == null
          ? chalk.gray(`       you can mint: unknown`)
          : report.walletMintable <= 0
            ? chalk.red(`       you can mint: 0 — allocation used up`)
            : chalk.gray(`       you can mint: ${report.walletMintable}`)
      );
      console.log(chalk.gray(`       reason: ${report.reason}`));
      if (report.signedPayload && report.mode !== "public") {
        console.log(chalk.gray(`       signed: ✓ ${report.signedPayload.mintData.slice(0, 20)}…`));
      }
    }
  }

  // Summary: which wallet × phase combos are eligible
  console.log(chalk.bold.white("\n───────────────────────────────────────────────────────────────"));
  console.log(chalk.bold.white("  SUMMARY — Eligible targets"));
  console.log(chalk.bold.white("───────────────────────────────────────────────────────────────"));

  let hasEligible = false;
  for (let wIdx = 0; wIdx < walletEligibilities.length; wIdx++) {
    const we = walletEligibilities[wIdx];
    const shortAddr = `${we.walletAddress.slice(0, 6)}…${we.walletAddress.slice(-4)}`;

    for (let pIdx = 0; pIdx < we.phaseReports.length; pIdx++) {
      const report = we.phaseReports[pIdx];
      // A signed payload is as good as an eligibility verdict — it IS the
      // per-wallet authorisation. The old filter counted only `eligible`, so a
      // phase the badge called "✓ ELIGIBLE (signed)" was absent from the summary.
      if (report.eligible || report.signedPayload) {
        hasEligible = true;
        const drop = report.drop;
        const isLive = Date.now() >= drop.startTime * 1000 && Date.now() < drop.endTime * 1000;
        const liveStr = isLive ? chalk.green("LIVE") : chalk.yellow("waiting");
        console.log(
          chalk.gray(`    W${wIdx} ${shortAddr} → Phase ${pIdx}: ${drop.name || "unnamed"} [${report.mode}] ${liveStr}`)
        );
      }
    }
  }

  if (!hasEligible) {
    console.log(chalk.yellow("  No wallet×phase combinations are eligible right now."));
    console.log(chalk.gray("  Check allowlist status, or wait for a public phase to open."));
  }

  console.log(chalk.bold.white("───────────────────────────────────────────────────────────────\n"));
}

// ── Wallet + phase selection prompt ──────────────────────────────────────────

/**
 * Fit the requested quantity to what the selected phase actually allows.
 *
 * Above the cap the quantity is clamped — broadcasting it would revert on-chain
 * and cost gas for nothing. Below the cap, raising is the user's decision, not a
 * correction: minting fewer than allowed is a valid choice.
 *
 * A headless run cannot ask, so it clamps an over-cap quantity silently and
 * leaves an under-cap one alone.
 */
async function reconcileQuantityWithCap(
  quantity: number,
  mintable: number | null,
): Promise<{ quantity: number; aborted: boolean }> {
  if (mintable == null) return { quantity, aborted: false };

  const r = reconcileQuantity(quantity, mintable);

  if (r.exhausted) {
    console.log(chalk.red("  ✗ This wallet has already minted its whole allocation for this phase."));
    console.log(chalk.gray("    Aborting rather than broadcasting a transaction that cannot succeed."));
    return { quantity, aborted: true };
  }

  if (r.clamped) {
    console.log(
      chalk.yellow(`  ⚠ You asked for ${quantity}, but this wallet can only mint ${mintable} in this phase.`)
    );
    if (!process.stdin.isTTY) {
      console.log(chalk.gray(`  → Headless run — minting ${r.quantity} instead.`));
      return { quantity: r.quantity, aborted: false };
    }
    const answer = await askText(chalk.gray(`  Mint ${r.quantity} instead? (Y/n): `));
    if (answer && answer.trim() && !/^[yz]/i.test(answer.trim())) {
      console.log(chalk.yellow("  Kept the original quantity — it will revert on-chain if the cap holds."));
      return { quantity, aborted: false };
    }
    return { quantity: r.quantity, aborted: false };
  }

  if (quantity < mintable) {
    console.log(
      chalk.gray(`  ℹ This wallet can mint up to ${mintable} in this phase (you asked for ${quantity}).`)
    );
    if (process.stdin.isTTY) {
      const answer = await askText(chalk.gray(`  Mint ${mintable} instead? (y/N): `));
      if (answer && /^[yz]/i.test(answer.trim())) return { quantity: mintable, aborted: false };
    }
  }

  return { quantity, aborted: false };
}

interface Selection {
  walletIndex: number;
  wallet: Wallet;
  phaseIndex: number;
}

async function promptWalletAndPhase(
  walletEligibilities: WalletEligibility[],
  walletKeys: string[],
  quantity: number,
): Promise<Selection | null> {
  // Build a flat list of all eligible wallet×phase combos
  const eligible: { wIdx: number; pIdx: number; price: bigint; mode: string; live: boolean }[] = [];

  for (let wIdx = 0; wIdx < walletEligibilities.length; wIdx++) {
    const we = walletEligibilities[wIdx];
    for (let pIdx = 0; pIdx < we.phaseReports.length; pIdx++) {
      const report = we.phaseReports[pIdx];
      if (report.eligible) {
        const price = report.mode === "public"
          ? report.drop.mintPrice * BigInt(quantity)
          : report.signedPayload?.value || report.drop.mintPrice * BigInt(quantity);
        const isLive = Date.now() >= report.drop.startTime * 1000 && Date.now() < report.drop.endTime * 1000;
        eligible.push({
          wIdx, pIdx,
          price,
          mode: report.mode,
          live: isLive,
        });
      }
    }
  }

  if (eligible.length === 0) {
    console.log(chalk.yellow("  No eligible wallet×phase combinations found."));
    console.log(chalk.gray("  Options:"));
    console.log(chalk.gray("    • Run the eligibility check with different wallets"));
    console.log(chalk.gray("    • Wait for a public phase to open (no allowlist needed)"));
    console.log(chalk.gray("    • Get an OpenSea API key + ensure wallet is on the allowlist"));
    return null;
  }

  console.log(chalk.bold.white("\nEligible targets:"));
  eligible.forEach((e, i) => {
    const we = walletEligibilities[e.wIdx];
    const shortAddr = `${we.walletAddress.slice(0, 6)}…${we.walletAddress.slice(-4)}`;
    const drop = we.phaseReports[e.pIdx].drop;
    const liveStr = e.live ? chalk.green("LIVE") : chalk.gray("waiting");
    const mintable = we.phaseReports[e.pIdx].walletMintable;
    const mintableStr = mintable == null ? "" : chalk.gray(` · mint up to ${mintable}`);
    console.log(
      chalk.gray(`  [${i + 1}] Wallet ${e.wIdx} ${shortAddr} → ${drop.name || "unnamed"} ` +
        `[${e.mode}] ${liveStr} — ${formatEther(e.price)} ETH${mintableStr}`)
    );
  });

  // Auto-select if there's only one eligible option
  if (eligible.length === 1) {
    const e = eligible[0];
    const we = walletEligibilities[e.wIdx];
    const shortAddr = `${we.walletAddress.slice(0, 6)}…${we.walletAddress.slice(-4)}`;
    console.log(chalk.green(`\n  ✓ Auto-selected: Wallet ${e.wIdx} ${shortAddr} → Phase ${e.pIdx}`));
    return {
      walletIndex: e.wIdx,
      wallet: new Wallet(walletKeys[e.wIdx]),
      phaseIndex: e.pIdx,
    };
  }

  // Prompt for selection
  const choice = await askText(
    chalk.gray(`  Select target (1-${eligible.length}, default 1): `)
  );
  let selectedIndex = 0;
  if (choice && choice.trim().length > 0) {
    const parsed = parseInt(choice.trim(), 10);
    if (!isNaN(parsed) && parsed >= 1 && parsed <= eligible.length) {
      selectedIndex = parsed - 1;
    } else {
      console.log(chalk.yellow(`  Invalid number — using first eligible target.`));
    }
  }

  const e = eligible[selectedIndex];
  return {
    walletIndex: e.wIdx,
    wallet: new Wallet(walletKeys[e.wIdx]),
    phaseIndex: e.pIdx,
  };
}

// ── Steps ───────────────────────────────────────────────────────────────────

export async function promptKeys(log: RunLogger, spec?: string | null): Promise<string[]> {
  console.log(chalk.bold.white("Private keys"));

  // Before the loader runs: an encrypted wallet file needs its passphrase, and
  // this is the interactive path — a headless run uses WALLETS_PASSPHRASE.
  await promptWalletPassphrase();

  // A --wallets spec with a PRIVATE_KEY in the environment means the user has
  // already supplied keys non-interactively. Load them rather than prompting,
  // which is what makes a headless run possible.
  const envKeys = loadEnvKeys();
  if (envKeys.length > 0 && spec) {
    const selected = selectFromLoaded(envKeys, spec);
    console.log(chalk.gray(`  ${selected.length} wallet(s) from environment (${spec}).`));
    for (const w of selected) {
      console.log(chalk.green(`  ✓ ${w.address}`));
    }
    return selected.map((w) => w.privateKey);
  }
  // Keys from the environment or the wallet file are used as they are; only a
  // run with none of those is asked to paste some.
  //
  // This used to require `process.env.PRIVATE_KEY` by name, so a wallet file —
  // encrypted or not — was never read by the wizard at all unless --wallets was
  // also passed. That contradicted the README and the --fcfs branch, which has
  // always loaded the file headless.
  if (envKeys.length > 0) {
    const sources = [
      process.env.PRIVATE_KEY?.trim() ? "PRIVATE_KEY" : null,
      process.env.PRIVATE_KEYS?.trim() ? "PRIVATE_KEYS" : null,
    ].filter(Boolean);
    if (!sources.length) sources.push("wallets file");
    console.log(chalk.gray(`  ${envKeys.length} wallet(s) from ${sources.join(", ")}.`));
    for (const w of envKeys) {
      console.log(chalk.green(`  ✓ ${w.address}`));
    }
    return envKeys.map((w) => w.privateKey);
  }

  console.log(chalk.gray("  Paste one key per line — typing is hidden. Blank line when done."));
  console.log(chalk.gray("  Each key is confirmed by its wallet address. Nothing is saved to disk."));

  const keys: string[] = [];
  const seen = new Set<string>();

  // A non-TTY stdin with no key in the environment can never be answered.
  // Without this check the loop below asks forever: askHidden returns "" on EOF,
  // keys.length stays 0, and `continue` re-asks — a silent hang that looks like
  // the tool is thinking. Fail with the fix instead.
  if (!promptsAvailable() && envKeys.length === 0) {
    throw noKeysError();
  }

  for (;;) {
    const raw = await askHidden(chalk.gray(`  › key ${keys.length + 1}: `));
    if (!raw) {
      if (keys.length === 0) {
        console.log(chalk.red("  ✗ Need at least one key."));
        // A blank line on a non-TTY means EOF, not a user choosing to stop.
        // Re-asking here is the hang described above.
        if (!promptsAvailable()) throw noKeysError();
        continue;
      }
      break;
    }

    const normalized = raw.startsWith("0x") ? raw : `0x${raw}`;
    let wallet: Wallet;
    try {
      wallet = new Wallet(normalized);
    } catch (e) {
      swallow(e, "wizard.ts:promptKeys");
      console.log(chalk.red("  ✗ Not a valid private key — try again."));
      continue;
    }

    if (seen.has(wallet.address.toLowerCase())) {
      console.log(chalk.yellow(`  ⚠ Duplicate of ${wallet.address.slice(0, 6)}…${wallet.address.slice(-4)} — skipped.`));
      continue;
    }
    seen.add(wallet.address.toLowerCase());
    keys.push(normalized);
    console.log(chalk.green(`  ✓ [W${keys.length - 1}] ${wallet.address}`));
  }

  // Keep pasted keys for the rest of this session. Later stages reload wallets
  // through loadEnvKeys() (selector sends, RBF, sell-after-mint); without this
  // they would see only an encrypted, still-locked wallet file and lose these.
  sessionPastedKeys = keys.slice();
  console.log(chalk.gray(`  ${keys.length} wallet(s) loaded.`));
  return keys;
}

// ── Environment wallet loading ──────────────────────────────────────────────
// Keys can be supplied non-interactively so a headless run is possible.
// Priority order: PRIVATE_KEY, then PRIVATE_KEYS, then WALLETS_FILE.

export interface LoadedWallet {
  address: string;
  privateKey: string;
}

// ── Wallet-file passphrase ───────────────────────────────────────────────────
// An encrypted wallet file is asked for ONCE per interactive session, here,
// rather than inside the synchronous loader: `--doctor` calls that loader and
// must never prompt, and a headless run reads WALLETS_PASSPHRASE instead.
let sessionWalletPassphrase: string | null = process.env.WALLETS_PASSPHRASE ?? null;
// Declining the passphrase is a decision, not a temporary absence. Remember
// that we asked so later key loads (notably the selector send path) do not
// re-prompt mid-run. The old `if (sessionWalletPassphrase) return` guard could
// not do this: an empty answer is stored as "", which is falsy.
let walletPassphrasePrompted = false;
// A locked/malformed wallet file is explained on first discovery. Repeating the
// same warning at every later load (selector send, RBF) is noise once the user
// has already chosen to paste keys or set WALLETS_PASSPHRASE.
let walletFileWarningShown = false;
// Keys pasted interactively exist only in promptKeys' local array. Every send
// path re-loads wallets through loadEnvKeys() — the selector path does so at
// fire time — so without this session cache the pasted keys were lost and the
// run fell back to the encrypted wallet file (and asked for its passphrase).
let sessionPastedKeys: string[] = [];

export function walletFilePath(): string {
  return process.env.WALLETS_FILE || "wallets.json";
}

/**
 * Ask for the wallet file's passphrase if — and only if — the file is encrypted
 * and no passphrase is already available. Safe to call repeatedly: at most one
 * prompt per interactive session, even when the answer was a refusal.
 */
export async function promptWalletPassphrase(): Promise<void> {
  const file = walletFilePath();
  const text = readWalletFilePath(file);
  if (text == null) return;
  try {
    if (readWalletFile(text).kind !== "encrypted") return;
  } catch (e) {
    swallow(e, "wizard.ts:promptWalletPassphrase");
    return; // A malformed file is reported by the loader, not here.
  }
  if (sessionWalletPassphrase) return;
  // An env-provided passphrase IS an available passphrase — this function's own
  // contract. Prompting anyway meant every headless child (the GUI, docker, CI,
  // any `stdio: ignore` spawn) printed "Passphrase for …:" and then read an empty
  // answer off a closed stdin: noise at best, and a false "locked" impression at
  // worst, since the loader uses the env value a moment later regardless.
  if ((process.env.WALLETS_PASSPHRASE ?? "").trim()) return;
  if (walletPassphrasePrompted) return;
  // No terminal means nobody can answer. Asking anyway is what made a window run
  // of `hot` print "Passphrase for wallets.json:" and then die on a closed stdin
  // with exit 130, after its ranking table had already been earned. The run keeps
  // that output, stops at the gate with WALLET_LOCKED_EXIT, and the window asks for
  // the key afterwards — which is where a passphrase belongs.
  if (!promptsAvailable()) return;
  walletPassphrasePrompted = true;
  const typed = await askHidden(`Passphrase for ${file}: `);
  if (typed.trim()) sessionWalletPassphrase = typed;
}

/**
 * True when the wallet file is there, is encrypted, and this process holds no
 * passphrase for it. The distinction matters: "locked" has one fix (unlock),
 * an empty load has several (keys, a different file, a different directory).
 */
export function walletFileLocked(): boolean {
  const file = walletFilePath();
  const text = readWalletFilePath(file);
  if (text == null) return false;
  if ((process.env.WALLETS_PASSPHRASE ?? "").trim()) return false;
  if (sessionWalletPassphrase) return false;
  try {
    return readWalletFile(text).kind === "encrypted";
  } catch (e) {
    swallow(e, "wizard.ts:walletFileLocked");
    return false; // A malformed file is a different problem, reported elsewhere.
  }
}

/**
 * The one line that names the fix, plus the latch the command returns as a code.
 * Loaders end with `return refuseLockedWallet()` so every entry point — CLI, TUI,
 * or a child of the window — says the same thing and stops the same way.
 */
export function refuseLockedWallet(): null {
  const file = walletFilePath();
  markWalletLocked();
  // The diagnosis (encrypted, no passphrase) was already printed by the loader;
  // this is the fix, said once, by name.
  console.error(chalk.red(`\n❌ No wallet could be loaded from ${file} — nothing was sent.`));
  // stderr as well, so the two lines never interleave through the window's pipes.
  console.error(
    chalk.gray(
      `  Unlock it and run again: set WALLETS_PASSPHRASE, pass --wallets to pick a wallet, ` +
        `or type the passphrase in the window's wallet readout when the run asks for it.`
    )
  );
  return null;
}

/**
 * The replace-by-fee question, asked in three branches.
 *
 * It used to be three copies, and two of them had already drifted — "a mint has no
 * receipt after 2.5s" and "the mint has no receipt after 2.5s" were the same question
 * asked in different words, in the same run. One function, so the next edit lands in
 * three places at once.
 */
async function askRbf(): Promise<boolean> {
  return askYesNo("Enable replace-by-fee if a mint has no receipt after 2.5s?", false);
}

/**
 * The error for "there are no keys and no terminal to paste them on".
 *
 * Thrown by the wizard, `--scatter` and the FCFS branch, and it carries the gate
 * latch: the window decides whether to offer the passphrase from the child's exit
 * code, so a locked wallet that only threw looked like an ordinary failure — the
 * run stopped, and the window said "refused" instead of asking for the key. Same
 * mistake as asking a closed stdin, in a different place.
 */
export function noKeysError(context?: string): Error {
  if (walletFileLocked()) {
    markWalletLocked();
    return new Error(
      `No wallet keys available: ${walletFilePath()} is encrypted and no passphrase is available. ` +
        `Set WALLETS_PASSPHRASE (or unlock the wallet in the window) and run again.${context ? ` ${context}` : ""}`
    );
  }
  // The same ending in three drivers, each naming the thing that is actually in front
  // of the operator. A window has no terminal to paste into and no shell to export a
  // variable in, so telling it to "run interactively" is advice it cannot take — the
  // affordance there is the wallet screen.
  const line = windowDriven()
    ? "No wallet keys available. Add one in the window's Wallet screen (Import or Create), " +
      "or point WALLETS_FILE at a key file and run again."
    : "No wallet keys available. Set PRIVATE_KEY (or PRIVATE_KEYS) or WALLETS_FILE, " +
      "or run interactively so keys can be pasted.";
  return new Error(`${line}${context ? ` ${context}` : ""}`);
}

export function loadEnvKeys(): LoadedWallet[] {
  const list: LoadedWallet[] = [];
  const seen = new Set<string>();
  const add = (pk: string | undefined) => {
    if (!pk || typeof pk !== "string") return;
    let w: Wallet;
    try {
      w = new Wallet(pk.trim());
    } catch (e) {
      swallow(e, "wizard.ts:add");
      return;
    }
    if (seen.has(w.address.toLowerCase())) return;
    seen.add(w.address.toLowerCase());
    list.push({ address: w.address, privateKey: pk.trim() });
  };

  add(process.env.PRIVATE_KEY);
  (process.env.PRIVATE_KEYS || "").split(",").forEach(add);
  // Keys pasted earlier this session are as usable as environment keys. They
  // are added before the wallet file so a --wallets index keeps meaning the
  // same wallet at the start of the run and at send time.
  sessionPastedKeys.forEach(add);

  const file = walletFilePath();
  const text = readWalletFilePath(file);
  if (text != null) {
    const loaded = loadKeysFromFile(file, text, process.env.WALLETS_PASSPHRASE ?? sessionWalletPassphrase);
    for (const k of loaded.keys) add(k);
    // Never silently load nothing: an encrypted file with no passphrase is a
    // state the user must be told about, not a quiet zero wallets.
    if (loaded.status === "encrypted-locked" || loaded.status === "malformed") {
      if (!walletFileWarningShown) {
        walletFileWarningShown = true;
        say(
          loaded.status === "encrypted-locked"
            ? (list.length
              ? `${file} is encrypted and no passphrase is available — set WALLETS_PASSPHRASE, or unlock it in the window. The ${list.length} key(s) from the environment or pasted earlier are still loaded.`
              : `${file} is encrypted and no passphrase is available — set WALLETS_PASSPHRASE, or unlock it in the window. Nothing from it could be loaded.`)
            : `${file} could not be read: ${loaded.detail}. Keys from the environment or pasted earlier are still loaded.`,
          "warn"
        );
      }
    }
  }

  return list;
}

/**
 * Select a subset by spec: all | * | N | 1,3,4 (1-based).
 *
 * Strict on purpose. A silent fallback here is how a typo (`--wallets al`)
 * quietly mints from one wallet instead of all, and how `--wallets 1,1` mints
 * the same wallet twice with the same nonce. Anything that does not name real,
 * distinct wallets throws and names the problem — a refused spec costs a
 * re-run, a wrong one costs a mint.
 */
export function selectFromLoaded(all: LoadedWallet[], spec: string): LoadedWallet[] {
  if (!all.length) return [];
  const count = all.length;
  const raw = String(spec ?? "").trim().toLowerCase();
  const bad = (msg: string): never => {
    throw new Error(`invalid --wallets "${spec}": ${msg}`);
  };

  if (raw === "all" || raw === "*") return all;
  if (!raw) bad(`expected all | N | 1,3,4 (${count} wallet(s) loaded)`);

  // A lone number is a count: the first N wallets.
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (n < 1) bad("a count must be at least 1");
    if (n > count) bad(`${n} requested but only ${count} wallet(s) loaded`);
    return all.slice(0, n);
  }

  // Otherwise a comma-separated list of 1-based indices.
  if (!/^[0-9,\s]+$/.test(raw)) bad(`expected all | N | 1,3,4 (${count} wallet(s) loaded)`);
  const parts = raw.split(",").map((x) => x.trim());
  if (parts.some((p) => p === "")) bad("empty entry in the list");
  const idx = parts.map((p) => Number(p));
  if (idx.some((n) => !Number.isInteger(n) || n < 1)) bad("indices are 1-based positive integers");
  for (const n of idx) {
    if (n > count) bad(`index ${n} is out of range (only ${count} wallet(s) loaded)`);
  }
  const seen = new Set<number>();
  for (const n of idx) {
    if (seen.has(n)) bad(`duplicate index ${n} — each wallet can appear only once`);
    seen.add(n);
  }
  // Wallet order is preserved however the indices were typed.
  return [...seen].sort((a, b) => a - b).map((n) => all[n - 1]);
}

/**
 * Mint a Scatter collection for every wallet, one wallet at a time.
 *
 * The Scatter API builds the mint transaction (proof and signature included), so
 * this is the whole flow: pick a list the wallet is eligible for, convert the
 * requested NFT count into the list's quantity units, respect the caps, approve
 * the ERC20 if the list is priced in one, then send through the shared blast path.
 */
async function runScatterWizardBranch(args: {
  log: RunLogger;
  scatter: ScatterCollection;
  wallets: Wallet[];
  quantity: number;
  rpcUrls: string[];
  provider: JsonRpcProvider;
  /** --at / --when-open, so a phase that has not opened can be scheduled. */
  at?: string | null;
  whenOpen?: boolean | null;
}): Promise<void> {
  const { log, scatter, wallets, quantity, rpcUrls, provider } = args;
  const chainName =
    resolveChain(chainKeyFromId(scatter.chainId) ?? "ethereum")?.name ?? "unknown";
  console.log(chalk.bold.white("\nScatter mint"));
  console.log(
    chalk.gray(
      `  ${scatter.name} · ${scatter.numItems ?? "?"}/${scatter.maxItems ?? "?"} minted`
    )
  );

  // ── Scheduling ────────────────────────────────────────────────────────────
  // A phase that has not opened yet is a wait, not a dead end. --at and
  // --when-open schedule it directly; otherwise the phase report is shown and
  // the operator is asked whether to wait for the next opening — the same
  // question the OpenSea flow asks about a stage that has not started.
  let printedAtFireTime = false;
  {
    const probe = wallets[0];
    const reports0 = await reportScatterPhases({
      slug: scatter.slug,
      collection: scatter,
      wallet: probe,
      quantity,
      provider,
    });

    const soonest = reports0
      .filter((r) => r.status === "not-yet-live")
      .sort((a, b) => (a.list.start_time ?? "").localeCompare(b.list.start_time ?? ""))[0];
    const anyUsable = reports0.some((r) => r.usable);

    let fireAt: Date | null = null;
    if (args.at) {
      fireAt = new Date(parseWhen(args.at) * 1000);
    } else if (args.whenOpen) {
      if (!soonest && !anyUsable) throw new Error("--when-open: no phase is going to open.");
      if (soonest) fireAt = new Date(Date.parse(soonest.list.start_time!));
    } else if (!anyUsable && soonest) {
      // Nothing is mintable now and a phase is coming: ask, exactly as the
      // OpenSea flow asks about a stage that has not started.
      printScatterPhases(reports0, { collection: scatter, wallet: probe.address, chainName });
      const prompted = await promptTiming(new Date(Date.parse(soonest.list.start_time!)));
      if (!prompted.targetStart) {
        // Declining a wait must not silently mint something else.
        console.log(chalk.yellow("\n  Not scheduled — nothing was sent.\n"));
        closePrompts();
        return;
      }
      fireAt = prompted.targetStart;
    }

    if (fireAt && fireAt.getTime() > Date.now()) {
      printScatterPhases(reports0, { collection: scatter, wallet: probe.address, chainName });
      console.log(chalk.bold.white(`\n⏰ Scheduled — firing ${formatLocalTime(fireAt)}`));
      console.log(chalk.gray(`  Nothing is sent before then. Ctrl-C ends the wait.`));
      log.field("scheduled_at", String(Math.floor(fireAt.getTime() / 1000)));
      await waitForMintTime(fireAt, 0);
      const after = await reportScatterPhases({
        slug: scatter.slug,
        collection: scatter,
        wallet: probe,
        quantity,
        provider,
      });
      console.log(chalk.gray("\n  Re-read at fire time:"));
      printScatterPhases(after, { collection: scatter, wallet: probe.address, chainName });
      printedAtFireTime = true;
    }
  }

    let succeeded = 0;
    for (let i = 0; i < wallets.length; i++) {
      const wallet = wallets[i];
      console.log(chalk.bold.white(`\n[W${i}] ${wallet.address}`));

      let planned: Awaited<ReturnType<typeof planScatterMint>>;
      try {
        // Report every phase first — status, price, phase cap, wallet cap,
        // eligibility — then let the operator pick. Picking the "best" phase
        // silently is how a maxed-out free phase hid a live public one.
        const reports = await reportScatterPhases({
          slug: scatter.slug,
          collection: scatter,
          wallet,
          quantity,
          provider,
        });
        if (!(printedAtFireTime && i === 0)) printScatterPhases(reports, {
          collection: scatter,
          wallet: wallet.address,
          chainName: (() => {
            const key = chainKeyFromId(scatter.chainId) ?? String(scatter.chainId);
            return resolveChain(key)?.name ?? key;
          })(),
        });
        const choice = await chooseScatterPhase({
          reports,
          interactive: Boolean(process.stdin.isTTY),
          ask: (q) => askText(q),
        });
        if ("error" in choice) {
          console.log(chalk.yellow(`  ✗ ${choice.error}`));
          log.warn(`W${i} refused: ${choice.error}`);
          continue;
        }
        console.log(chalk.green(`  Using phase ${choice.report.index} "${choice.report.list.name}".`));
        planned = await planScatterMint({
          slug: scatter.slug,
          collection: scatter,
          wallet,
          quantity,
          provider,
          onlyListId: choice.report.list.id,
        });
      } catch (e: any) {
        console.log(chalk.yellow(`  ✗ planning failed: ${e?.message ?? e}`));
        log.warn(`W${i} planning failed: ${e?.message ?? e}`);
        continue;
      }
      if (!planned.plan) {
        console.log(chalk.yellow(`  ✗ ${planned.reason}`));
        log.warn(`W${i} refused: ${planned.reason}`);
        continue;
      }
      const p = planned.plan;
      console.log(chalk.green(`  ✓ ${describeScatterPlan(p)}`));
      if (p.quoteMismatch) {
        console.log(chalk.yellow(`  ⚠ quote mismatch: ${p.quoteMismatch}`));
      }

      const didConfirm = await askYesNo(`Mint ${p.nfts} NFT(s) from "${p.list.name}"?`, true);
      if (!didConfirm) {
        console.log(chalk.yellow("  Skipped."));
        continue;
      }

      const result = await executeScatterMint({
        plan: p,
        walletIndex: i,
        rpcUrls,
        chainId: scatter.chainId,
        onMessage: (m) => console.log(chalk.gray(`  ${m}`)),
      });
      if (result.status === "SUCCESS") {
        succeeded++;
        console.log(chalk.green(`  ✓ minted — ${result.txHash}`));
        console.log(chalk.gray(`    block ${result.receipt?.block} · gas ${result.receipt?.gasUsed}`));
      } else {
        console.log(chalk.red(`  ✗ ${result.status}: ${result.error ?? "no detail"}`));
        log.warn(`W${i} ${result.status}: ${result.error ?? "no detail"}`);
      }
    }

    console.log(
      chalk.bold.white(`\n===== SCATTER MINT COMPLETE — ${succeeded}/${wallets.length} succeeded =====`)
    );
    log.field("scatter_succeeded", succeeded);
    closePrompts();
    return;}

async function promptQuantity(walletCount: number): Promise<number> {
  console.log(chalk.bold.white("\nQuantity"));
  const qty = await askNumber("NFTs per wallet", 1, { min: 1, max: 100 });
  if (walletCount > 1) {
    console.log(chalk.gray(`  → ${qty} × ${walletCount} wallets = ${qty * walletCount} total`));
  }
  return Math.floor(qty);
}

async function promptTarget(
  log: RunLogger,
  chainKey: string,
  prefill?: string | null,
  apiKey?: string,
  forceLogin?: boolean,
): Promise<{
  contract: string; label: string; chainKey: string;
  siteUrl?: string; simulateLogin?: boolean;
  resolved: ResolvedTarget | null;
}> {
  console.log(chalk.bold.white("\nNFT target"));
  console.log(
    chalk.gray(
      "  Paste an OpenSea, Scatter, Zora or Manifold link, a custom mint site URL, a slug, or a contract address."
    )
  );
  console.log(chalk.gray("  Chain aliases work too: \"0xabc… on base\", \"slug matic\", \"--chain arb\"."));

  let activeChain = chainKey;

  for (;;) {
    const raw = prefill ?? (await askText("NFT link"));
    // A pre-filled target is tried once; if it fails, fall through to the
    // prompt so the user can correct it rather than the run just dying.
    prefill = null;
    if (!raw) {
      console.log(chalk.red("  ✗ Paste a link, slug, or address."));
      continue;
    }

    let parsed;
    try {
      parsed = parseTarget(raw);
    } catch (err: any) {
      console.log(chalk.red(`  ✗ ${err.message}`));
      continue;
    }

    // A chain named in the input overrides the one chosen at the top — the user
    // typed it, so it is the more specific instruction.
    const namedChain = parsed.chain ? chainSlug(parsed.chain) : undefined;
    if (namedChain && resolveChain(namedChain)) {
      if (namedChain !== activeChain) {
        console.log(chalk.gray(`  ↳ Chain set to ${resolveChain(namedChain)!.name} (from input)`));
        activeChain = namedChain;
      }
    } else if (parsed.chain) {
      console.log(chalk.yellow(`  ⚠ Unknown chain "${parsed.chain}" — using ${resolveChain(activeChain)!.name}.`));
    }

    // Manifold cannot be resolved to a contract from a claim slug. Say so
    // immediately rather than letting the user wait through a failed lookup.
    if (parsed.platform === "manifold") {
      console.log(
        chalk.red(
          `  ✗ Manifold claim "${parsed.claimId}" cannot be resolved automatically — Manifold claims need the claim contract address.`
        )
      );
      console.log(chalk.gray("    Paste the 0x… contract address instead."));
      continue;
    }

    // Resolve to a concrete contract. This is where a bare slug gets disambiguated
    // between OpenSea and Scatter.
    let resolved: ResolvedTarget | null = null;
    try {
      resolved = await resolveTarget(parsed, apiKey || "", activeChain);
    } catch (err: any) {
      console.log(chalk.yellow(`  ⚠ Resolution issue: ${err.message}`));
    }

    // A site whose top-ranked contract has no code on the chain the user picked
    // resolves to the chain that contract actually lives on. That is a fact about
    // the contract, not a preference, so say it and let the user confirm before a
    // whole run is aimed at a network nobody chose.
    if (resolved?.chainFromContract) {
      const landed = resolveChain(resolved.chainKey);
      const asked = resolveChain(activeChain);
      console.log(
        chalk.yellow(
          `  ⚠ ${resolved.contract} is not a contract on ${asked?.name ?? activeChain} — it is on ${landed?.name ?? resolved.chainKey}.`
        )
      );
      if (process.stdin.isTTY) {
        const ok = await askChoice<string>(
          `Use ${landed?.name ?? resolved.chainKey} for this run?`,
          [
            { label: `Yes — switch this run to ${landed?.name ?? resolved.chainKey}`, value: "yes" },
            { label: "No — I will pick a different target or chain", value: "no" },
          ],
          0
        );
        if (ok === "no") continue;
      } else {
        console.log(chalk.gray(`    (no terminal to ask — using ${landed?.name ?? resolved.chainKey})`));
      }
      activeChain = resolved.chainKey;
    }

    // A bare address resolves trivially — resolveTarget returns it unchanged
    // without any lookup. Confirm it is a contract on the selected chain before
    // accepting it, so a wallet address or a dead link is caught here rather
    // than after a full discovery pass.
    if (resolved && (parsed.platform === "direct" || parsed.platform === "site")) {
      const v = await verifyContract(resolved.contract, resolveChain(resolved.chainKey)!.chainId);
      if (!v.isContract) {
        console.log(chalk.red(`  ✗ ${resolved.contract} is not a contract on ${resolveChain(resolved.chainKey)?.name} (${v.reason}).`));
        continue;
      }
      console.log(
        chalk.green(
          `  ✓ Verified contract on ${resolveChain(resolved.chainKey)?.name} ` +
            `(${v.reason ?? v.standard ?? "contract code present"})`
        )
      );
    }

    if (!resolved) {
      console.log(
        chalk.red(
          `  ✗ Could not resolve "${raw}" — the collection may not exist, or it needs an OpenSea API key.`
        )
      );
      continue;
    }

    const label =
      resolved.platform === "scatter"
        ? `${resolved.scatter?.name ?? resolved.slug} (Scatter)`
        : resolved.platform === "opensea" && resolved.slug
          ? `${resolved.slug} (OpenSea)`
          : resolved.contract;

    console.log(
      chalk.green(
        `  ✓ ${resolved.platform.toUpperCase()} — ${label} on ${resolveChain(resolved.chainKey)?.name ?? resolved.chainKey}`
      )
    );
    if (resolved.resolvedViaFallback) {
      console.log(chalk.gray("    (resolved via fallback — verify the contract before minting)"));
    }

    // A custom site resolves to a contract, but the contract alone may not
    // carry the allowlist proof. Ask what to do BEFORE selector probing starts.
    let simulateLogin = false;
    if (parsed.platform === "site" && resolved) {
      if (forceLogin) {
        simulateLogin = true;
      } else if (process.stdin.isTTY) {
        const choice = await askChoice<string>(
          "This site resolved to a contract — how should the wizard proceed?",
          [
            { label: "Probe the contract directly", value: "direct", hint: "report selectors, no login" },
            { label: "Simulate web login for allowlist proof", value: "login", hint: "SIWE or injected wallet in Chrome" },
          ],
          0
        );
        simulateLogin = choice === "login";
      }
    }

    return {
      contract: resolved.contract, label, chainKey: resolved.chainKey, resolved,
      siteUrl: parsed.platform === "site" ? parsed.url : undefined,
      simulateLogin,
    };
  }
}

function printBanner(): void {
  console.log(
    chalk.bold.white(`\n╔${"═".repeat(58)}╗\n║  NFT MINT SNIPER — Universal (public + signed + allowlist)  ║\n╚${"═".repeat(58)}╝`),
  );
  console.log(chalk.gray("  Probes wallet eligibility across all phases before minting.\n"));
}

function labelOf(url: string): string {
  try { return new URL(url).hostname; } catch (e) { swallow(e, "wizard.ts:labelOf"); return url; }
}

function short(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}
