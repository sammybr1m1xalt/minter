// ── The GUI's action registry ───────────────────────────────────────────────
//
// The GUI is a DRIVER over this CLI, not a second implementation of it. Every
// action here maps form fields onto argv for an entrypoint that already exists,
// so the browser inherits the same refusals the terminal has: --max-price on the
// send path, the contract screen, "unknown is not zero", and the third-party auth
// gate scan. A GUI that re-implemented any of that would re-open the exact gap
// this repo spent a day closing.
//
// Nothing in this file executes anything. It is data plus one argv builder, which
// is why it can be tested without a server or a browser.

import { CHAINS } from "../chains";

export type FieldType = "text" | "number" | "bool" | "select" | "json" | "secret";

export interface ActionField {
  /** Key in the submitted values object. */
  key: string;
  label: string;
  /** CLI flag, or null for a positional argument. */
  flag: string | null;
  type: FieldType;
  required?: boolean;
  placeholder?: string;
  help?: string;
  options?: { value: string; label: string }[];
  /** Only show this field once another field has a truthy value. */
  showWhen?: { key: string; equals?: string | boolean };
}

export interface GuiAction {
  id: string;
  label: string;
  group: string;
  summary: string;
  /** True when the run can sign or broadcast — the UI marks these. */
  canSend?: boolean;
  /** True when the child needs WALLETS_PASSPHRASE to unlock the wallet file. */
  needsWalletPass?: boolean;
  fields: ActionField[];
}

const CHAIN_OPTIONS = CHAINS.map((c) => ({ value: c.key, label: `${c.name} (${c.chainId})` }));

const chain = (required = true): ActionField => ({
  key: "chain",
  label: "Chain",
  flag: "--chain",
  type: "select",
  required,
  options: [
    // There is no chain default anywhere — not here, not in the CLI. This entry is
    // "not chosen yet", and the form refuses until a chain is picked, because a
    // mint on a chain nobody named is the expensive kind of mistake.
    { value: "", label: "choose a chain…" },
    ...CHAIN_OPTIONS,
  ],
});

const f = {
  chain,
  rpc: (): ActionField => ({
    key: "rpc",
    label: "RPC override",
    flag: "--rpc",
    type: "text",
    placeholder: "https://…",
    help: "One endpoint; the CLI resolves the rest for the chain.",
  }),
  wallets: (): ActionField => ({
    key: "wallets",
    label: "Wallets",
    flag: "--wallets",
    type: "text",
    placeholder: "all | 1 | 1,3",
  }),
  quantity: (): ActionField => ({
    key: "quantity",
    label: "Quantity",
    flag: "--quantity",
    type: "text",
    placeholder: "1 or 1:2,3:4",
  }),
  at: (): ActionField => ({
    key: "at",
    label: "Fire at",
    flag: "--at",
    type: "text",
    placeholder: 'in 30s | 6:00 | 2026-12-24T15:00:00Z',
  }),
  whenOpen: (): ActionField => ({
    key: "whenOpen",
    label: "When open",
    flag: "--when-open",
    type: "bool",
    help: "Poll until the mint is actually live instead of firing on a clock.",
  }),
  maxPrice: (): ActionField => ({
    key: "maxPrice",
    label: "Max price",
    flag: "--max-price",
    type: "text",
    placeholder: "0.01 | free | 0.05/unit | any",
    help: "Hard ceiling on what one transaction may spend.",
  }),
  yes: (): ActionField => ({
    key: "yes",
    label: "Skip the confirmation prompt",
    flag: "--yes",
    type: "bool",
    help: "Headless runs need this; the value caps still apply.",
  }),
  rbf: (): ActionField => ({ key: "rbf", label: "Replace-by-fee", flag: "--rbf", type: "bool" }),
  debug: (): ActionField => ({
    key: "debug",
    label: "--debug (print swallowed errors)",
    flag: "--debug",
    type: "bool",
  }),
  dryRun: (): ActionField => ({ key: "dryRun", label: "Dry run", flag: "--dry-run", type: "bool" }),
  window: (): ActionField => ({
    key: "window",
    label: "Window",
    flag: "--window",
    type: "select",
    options: ["5m", "15m", "1h", "4h", "24h"].map((v) => ({ value: v, label: v })),
  }),
  top: (): ActionField => ({ key: "top", label: "Show top", flag: "--top", type: "number", placeholder: "10" }),
};

/**
 * Every subcommand the CLI exposes, as a form.
 *
 * `needsWalletPass` marks the runs that read the wallet file: the server passes
 * WALLETS_PASSPHRASE in the CHILD's environment (never argv — the CLI refuses a
 * passphrase flag for exactly that reason, because argv is world-readable in
 * `ps`).
 */
export const ACTIONS: GuiAction[] = [
  {
    id: "mints",
    label: "Mints — inspect selectors, then fire",
    group: "Mint",
    summary:
      "Full selector report for a contract or site, then send the selected rows. Honours --max-price, the contract screen and the site auth-gate scan.",
    canSend: true,
    needsWalletPass: true,
    fields: [
      { key: "target", label: "Contract or site", flag: null, type: "text", required: true, placeholder: "0x… or https://…" },
      chain(),
      { key: "site", label: "Site URL", flag: "--site", type: "text", placeholder: "https://…/#/pulls", help: "Attaches the site: limits, ABI discovery and the auth-gate scan." },
      { key: "select", label: "Select rows", flag: "--select", type: "text", placeholder: "1 | 1,3 | all" },
      f.quantity(),
      f.maxPrice(),
      f.at(),
      f.whenOpen(),
      { key: "watchPhase", label: "Watch phase()", flag: "--watch-phase", type: "number", placeholder: "2" },
      { key: "proof", label: "Merkle proof", flag: "--proof", type: "text", placeholder: "0x…,0x…" },
      { key: "signature", label: "Signature", flag: "--signature", type: "text", placeholder: "0x…" },
      {
        key: "argsJson",
        label: "Explicit args (JSON)",
        flag: "--args-json",
        type: "json",
        placeholder: '{"permit":"123","expiry":"…"}',
        help: "Parameters this tool cannot derive. Passing a permit implies you already completed the site's gate.",
      },
      { key: "abiFile", label: "ABI file", flag: "--abi-file", type: "text", placeholder: "./abi.json" },
      { key: "abiUrl", label: "ABI URL", flag: "--abi-url", type: "text", placeholder: "https://…/abi.json" },
      { key: "allowGated", label: "Allow gated site", flag: "--allow-gated", type: "bool", help: "Schedule even when the site shows a third-party sign-in gate." },
      f.wallets(),
      f.rbf(),
      f.yes(),
      f.rpc(),
      f.debug(),
    ],
  },
  {
    id: "hot",
    label: "Hot — rank contracts by recent minters",
    group: "Discover",
    summary: "Scan recent logs for mint activity, then optionally target one of the ranked results.",
    // The ranking is read-only, but --target hands the same run a spending path:
    // it ranks, prints the table, then mints the rows you named. It was registered
    // as read-only, so the window neither held the press nor passed the wallet
    // passphrase to the child — which is how a windowed `hot --target 1` ended up
    // asking a closed stdin for the passphrase and dying there after its table had
    // already been printed.
    canSend: true,
    needsWalletPass: true,
    fields: [
      f.window(),
      chain(),
      { key: "target", label: "Target ranks", flag: "--target", type: "text", placeholder: "1,3 | all" },
      { key: "newOnly", label: "New deployments only", flag: "--new", type: "bool" },
      f.yes(),
      f.debug(),
    ],
  },
  {
    id: "doctor",
    label: "Doctor — keys, wallets, RPC and history health",
    group: "Health",
    summary: "Per-chain RPC probe, wallet-file state, OpenSea key, and the history canary.",
    fields: [f.debug()],
  },
  {
    id: "update",
    label: "Update — pull the newest code and rebuild",
    group: "Health",
    summary:
      "Fast-forwards this checkout, then rebuilds the CLI and the window if the new code needs it. Reopen the window afterwards to run the new build.",
    // Read-only in the sense that matters (nothing is signed and no chain is
    // touched); it does move the code under you, which the summary says.
    fields: [
      {
        key: "check",
        label: "Check only — say whether this copy is behind",
        flag: "--check",
        type: "bool",
        help: "Fetches, reports, and changes nothing.",
      },
      f.debug(),
    ],
  },
  {
    id: "classify",
    label: "Classify — ERC-20 vs NFT, and routing",
    group: "Inspect",
    summary: "Reads the standards a contract declares and says which path the tool would take.",
    fields: [
      { key: "target", label: "Contract", flag: null, type: "text", required: true, placeholder: "0x…" },
      chain(),
      f.debug(),
    ],
  },
  {
    id: "selectors",
    label: "Selectors — full dispatch surface",
    group: "Inspect",
    summary: "Every selector the contract dispatches, with names when an ABI can be found.",
    fields: [
      { key: "target", label: "Contract", flag: null, type: "text", required: true, placeholder: "0x…" },
      chain(),
      { key: "abiFile", label: "ABI file", flag: "--abi-file", type: "text" },
      { key: "abiUrl", label: "ABI URL", flag: "--abi-url", type: "text" },
      { key: "fromSite", label: "Discover ABI from site", flag: "--abi-from-site", type: "text", placeholder: "https://…" },
      f.debug(),
    ],
  },
  {
    id: "auth-scan",
    label: "Auth gate scan — can a headless run even finish?",
    group: "Health",
    summary:
      "Fetches the site's page and bundles and looks for third-party sign-in or human challenges on the mint path.",
    fields: [
      { key: "target", label: "Site URL", flag: null, type: "text", required: true, placeholder: "https://…" },
      { key: "noProbe", label: "Skip route probes (static evidence only)", flag: "--no-probe", type: "bool" },
      f.debug(),
    ],
  },
  {
    id: "site-plan",
    label: "Site plan — what a mint site requires",
    group: "Inspect",
    summary: "Probes a custom mint site for sign-in mechanism, API endpoints and contract addresses.",
    // It loads a wallet to sign a permit-gated probe, so it reads the wallet file
    // even when nothing is sent: the window must be able to hand it the passphrase.
    needsWalletPass: true,
    fields: [
      { key: "target", label: "Site URL", flag: null, type: "text", required: true, placeholder: "https://…" },
      chain(false),
      f.debug(),
    ],
  },
  {
    id: "scan",
    label: "Scan — addresses and API endpoints on a page",
    group: "Inspect",
    summary: "Crawls a page and its bundles for contract addresses and data endpoints.",
    fields: [
      { key: "target", label: "URL", flag: null, type: "text", required: true, placeholder: "https://…" },
      f.debug(),
    ],
  },
  {
    id: "fcfs",
    label: "FCFS / allowlist stage",
    group: "Mint",
    summary: "Signed-payload stages: pre-fetch the OpenSea signature, then fire at the window.",
    canSend: true,
    needsWalletPass: true,
    fields: [
      { key: "target", label: "Target", flag: null, type: "text", required: true, placeholder: "opensea link, slug or 0x…" },
      chain(),
      f.quantity(),
      f.maxPrice(),
      f.at(),
      f.whenOpen(),
      f.wallets(),
      f.yes(),
      f.debug(),
    ],
  },
  {
    id: "scatter",
    label: "Scatter.art collection",
    group: "Mint",
    summary: "Mint a Scatter.art collection directly.",
    canSend: true,
    needsWalletPass: true,
    fields: [
      { key: "target", label: "Target", flag: null, type: "text", required: true },
      chain(),
      f.quantity(),
      f.maxPrice(),
      f.at(),
      f.yes(),
      f.debug(),
    ],
  },
  {
    id: "eligibility",
    label: "Eligibility — poll eligibility and gas",
    group: "Mint",
    summary: "Read-only: is this wallet eligible, what does gas look like. Sends nothing.",
    fields: [
      { key: "target", label: "Contract", flag: null, type: "text", required: true, placeholder: "0x…" },
      chain(),
      f.wallets(),
      f.debug(),
    ],
  },
  {
    id: "snipe",
    label: "Snipe — rarity and listing prices",
    group: "Trade",
    summary: "Rarity plus listing prices for a collection, then pick what to buy.",
    fields: [
      { key: "target", label: "Collection", flag: null, type: "text", placeholder: "slug or 0x…" },
      // Required: the form has no other way to state a chain, and the CLI will
      // not pick one (a listing states its own chain, but only once a chain says
      // where the balance is read).
      chain(),
      f.debug(),
    ],
  },
  {
    id: "tokens-hot",
    label: "Tokens hot — rank ERC-20s",
    group: "Trade",
    summary: "Rank ERC-20s by activity, load a dossier, optionally buy.",
    canSend: true,
    needsWalletPass: true,
    fields: [
      f.window(),
      chain(),
      { key: "noBuy", label: "Read-only (no buy)", flag: "--no-buy", type: "bool" },
      { key: "target", label: "Target", flag: "--target", type: "text" },
      f.wallets(),
      f.yes(),
      f.debug(),
    ],
  },
  {
    id: "token-buy",
    label: "Token buy — simulated swap",
    group: "Trade",
    summary: "Quote and buy an ERC-20 through OpenSea or a verified PancakeSwap V2 pair.",
    canSend: true,
    needsWalletPass: true,
    fields: [
      { key: "target", label: "ERC-20", flag: null, type: "text", required: true, placeholder: "0x…" },
      chain(),
      { key: "amount", label: "Amount (native)", flag: "--amount", type: "text", required: true, placeholder: "0.01" },
      { key: "slippage", label: "Slippage (bps)", flag: "--slippage-bps", type: "number", placeholder: "50" },
      { key: "minOut", label: "Min out (raw)", flag: "--min-out", type: "text" },
      f.dryRun(),
      f.yes(),
      f.debug(),
    ],
  },
  {
    id: "volume-sweep",
    label: "Volume sweep — thin liquidity vs mcap",
    group: "Trade",
    summary: "Rank high-volume ERC-20s whose liquidity is thin against their market cap.",
    // Required: a sweep reads volume on one named chain.
    fields: [chain(), f.top(), f.debug()],
  },
  {
    id: "lp-inspect",
    label: "LP inspect — depth, fees, break-even",
    group: "Liquidity",
    summary: "Pool depth, fee tier, impermanent loss and the turnover needed to break even.",
    fields: [
      { key: "target", label: "Pool or token", flag: null, type: "text", required: true },
      chain(),
      f.window(),
      f.top(),
      f.debug(),
    ],
  },
  {
    id: "lp-create",
    label: "LP create — seed the first pool",
    group: "Liquidity",
    summary: "Create the first v2/v3/v4 pool for an LP-less token.",
    canSend: true,
    needsWalletPass: true,
    fields: [
      { key: "target", label: "ERC-20", flag: null, type: "text", required: true },
      chain(),
      {
        key: "poolType",
        label: "Pool type",
        flag: "--pool-type",
        type: "select",
        options: ["v2", "v3", "v4"].map((v) => ({ value: v, label: v })),
      },
      { key: "amount0", label: "Amount 0", flag: "--amount0", type: "text" },
      { key: "initialPrice", label: "Initial price", flag: "--initial-price", type: "text" },
      f.dryRun(),
      f.yes(),
      f.debug(),
    ],
  },
  {
    id: "lp-supply",
    label: "LP supply — add liquidity",
    group: "Liquidity",
    summary: "Supply liquidity to an existing verified pool.",
    canSend: true,
    needsWalletPass: true,
    fields: [
      { key: "target", label: "ERC-20", flag: null, type: "text", required: true },
      chain(),
      {
        key: "poolType",
        label: "Pool type",
        flag: "--pool-type",
        type: "select",
        options: ["v2", "v3", "v4"].map((v) => ({ value: v, label: v })),
      },
      { key: "amount0", label: "Amount 0", flag: "--amount0", type: "text" },
      f.dryRun(),
      f.yes(),
      f.debug(),
    ],
  },
  {
    id: "reveal-scan",
    label: "Reveal scan — how art maps to token ids",
    group: "Inspect",
    summary: "Resolve the id → artwork mapping (needed by --token-id position targets).",
    fields: [
      { key: "target", label: "Contract", flag: null, type: "text", required: true },
      chain(),
      f.top(),
      f.debug(),
    ],
  },
  {
    id: "drop-uri",
    label: "Drop URI — SeaDrop metadata history",
    group: "Inspect",
    summary: "Read every DropURIUpdated event; the pointer exists only as a log.",
    fields: [
      { key: "fromBlock", label: "From block", flag: "--from-block", type: "number" },
      { key: "toBlock", label: "To block", flag: "--to-block", type: "number" },
      { key: "blocks", label: "Blocks back", flag: "--blocks", type: "number", placeholder: "50000" },
      f.top(),
      f.debug(),
    ],
  },
  {
    id: "confirm",
    label: "Confirm — did a transaction land?",
    group: "Wallet",
    summary: "Ask the chain about transactions that were already sent.",
    fields: [
      { key: "target", label: "Tx hash(es)", flag: null, type: "text", placeholder: "0x…,0x…", showWhen: { key: "last", equals: false } },
      { key: "last", label: "Use the newest run log's transactions", flag: "--last", type: "bool" },
      // Optional, and honestly so: a run log carries the chain its transactions
      // were sent on, so `--last` can read it back. A bare hash cannot.
      { ...chain(false), help: "Needed for a bare hash; --last reads the chain from the log." },
      f.debug(),
    ],
  },
  {
    id: "wallet",
    label: "Wallet file — status, encrypt, decrypt",
    group: "Wallet",
    summary:
      "status is read-only. encrypt/decrypt rewrite or print the wallet file, so they are marked as sensitive.",
    canSend: true,
    needsWalletPass: true,
    fields: [
      {
        key: "sub",
        label: "Subcommand",
        flag: null,
        type: "select",
        required: true,
        options: ["status", "encrypt", "decrypt"].map((v) => ({ value: v, label: v })),
      },
      f.wallets(),
      f.debug(),
    ],
  },
  {
    id: "logger",
    label: "Logger — read a run log as a digest",
    group: "Wallet",
    summary: "Digest of the newest run log, or a given file.",
    fields: [{ key: "target", label: "Log file", flag: null, type: "text", placeholder: "(newest)" }],
  },
  {
    id: "wizard",
    label: "Wizard — the interactive flow",
    group: "Mint",
    summary:
      "The original guided flow. It asks questions on stdin, which a browser cannot answer: use it in a terminal, or drive the subcommands above instead.",
    canSend: true,
    needsWalletPass: true,
    fields: [chain(false), f.whenOpen(), f.maxPrice(), f.at()],
  },
];

export function actionById(id: string): GuiAction | undefined {
  return ACTIONS.find((a) => a.id === id);
}

export interface BuiltArgv {
  argv: string[];
  /** Non-fatal things the operator should know about this invocation. */
  warnings: string[];
}

/**
 * Build the argv for an action.
 *
 * Rules kept deliberately boring: a required field that is empty throws (the UI
 * shows it before anything runs), a boolean adds its flag only when true, an
 * empty optional field is omitted entirely rather than passed as "", so the CLI
 * sees exactly the invocation a human would have typed.
 */
export function buildArgv(action: GuiAction, values: Record<string, unknown>): BuiltArgv {
  const argv: string[] = [];
  const warnings: string[] = [];

  for (const field of action.fields) {
    const raw = values[field.key];
    const present = raw !== undefined && raw !== null && String(raw).trim() !== "" && raw !== false;

    if (!present) {
      if (field.required) {
        throw new Error(`${field.label} is required.`);
      }
      continue;
    }

    if (field.type === "bool") {
      if (raw === true || raw === "true") {
        if (field.flag) argv.push(field.flag);
      }
      continue;
    }

    const text = String(raw).trim();

    if (field.type === "json") {
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("expected a JSON object");
        }
      } catch (e: any) {
        throw new Error(`${field.label}: ${e?.message ?? "not valid JSON"}`);
      }
      argv.push(field.flag!, text);
      continue;
    }

    if (field.type === "secret") {
      // A secret is never argv: the CLI refuses a passphrase flag for that
      // reason. Callers pass it in the child's environment instead.
      warnings.push(`${field.label} is passed to the child process environment, never in argv.`);
      continue;
    }

    if (field.flag) argv.push(field.flag, text);
    else argv.push(text);
  }

  // `--mints` needs its own flag; the registry encodes the command as a field on
  // the action's argv prefix below rather than as a form field.
  const prefix = COMMAND_FLAG[action.id];
  if (prefix) argv.unshift(prefix);

  if (action.canSend && values.yes !== true) {
    warnings.push("This run can send transactions, and a confirmation is asked on a terminal. With “skip the confirmation prompt” unticked the CLI stops before sending rather than guess — tick it to let the run send unattended (the value caps still apply).");
  }

  return { argv, warnings };
}

/** The flag that selects each subcommand (absent from the form on purpose). */
export const COMMAND_FLAG: Record<string, string> = {
  mints: "--mints",
  hot: "--hot",
  doctor: "--doctor",
  update: "--update",
  classify: "--classify",
  "auth-scan": "--auth-scan",
  selectors: "--selectors",
  "site-plan": "--site-plan",
  scan: "--scan",
  fcfs: "--fcfs",
  scatter: "--scatter",
  eligibility: "--eligibility",
  snipe: "--snipe",
  "tokens-hot": "--tokens-hot",
  "token-buy": "--token-buy",
  "volume-sweep": "--volume-sweep",
  "lp-inspect": "--lp-inspect",
  "lp-create": "--lp-create",
  "lp-supply": "--lp-supply",
  "reveal-scan": "--reveal-scan",
  "drop-uri": "--drop-uri",
  confirm: "--confirm",
  logger: "--logger",
  // `wallet` and `wizard` take no leading dash; the first positional is the
  // value of the field named `sub` (or nothing for the wizard).
};
