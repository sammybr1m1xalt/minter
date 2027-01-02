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
import { WINDOW_SECONDS } from "../windows";

export type FieldType = "text" | "number" | "bool" | "select" | "json" | "secret" | "choice";

/**
 * One position of a choice control — the switch that decides WHICH FLAG a run gets.
 *
 * `--wait` and `--mcap` are not values an operator types, they are two answers to
 * "when should this buy". A checkbox beside a number asks the operator to know which
 * flag wins; a choice asks the question the CLI asks. `argv` is the literal answer:
 * the tokens this position puts on the command line, so the preview and the run agree
 * without either of them re-deriving anything.
 */
export interface FieldChoice {
  value: string;
  label: string;
  /** One line under the label: what choosing this does to the run. */
  note?: string;
  /** Tokens this position contributes to argv, in order. Empty means "none". */
  argv?: string[];
  /** What the press says while this is chosen ("hold to snipe"). */
  runLabel?: string;
}

export interface ActionField {
  /** Where the field is shown. Omitted means "decided by key", see view-model. */
  section?: "Trigger" | "Details" | "Limits" | "Timing" | "Advanced";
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
  /** For `type: "choice"`: the positions, in order. The first is the default. */
  choices?: FieldChoice[];
  /** Only show this field once another field has a truthy value. */
  showWhen?: { key: string; equals?: string | boolean };
  /**
   * Only applies while `--target` has this shape.
   *
   * `ranks` means "while this run is going to scan": a rank (`1,3`, `1-3`, `all`) or
   * no target at all. A named contract (`0x…`) skips the scan — so a window and a
   * row count do nothing, and sending them anyway is the "bunch of tags" a terminal
   * never sends, because the menu only asks the fields that apply.
   */
  whenTarget?: "ranks" | "address";
}

/** What `--target` is, or null when it is empty. */
export function targetShape(target: unknown): "ranks" | "address" | null {
  const raw = String(target ?? "").trim();
  if (!raw) return null;
  const parts = raw.split(/[\s,]+/).filter(Boolean);
  if (!parts.length) return null;
  return parts.every((p) => /^0x[0-9a-fA-F]{40}$/.test(p)) ? "address" : "ranks";
}

/**
 * Whether a field contributes to this run at all. One predicate, both drivers: the
 * menu asks only what applies (`collectValues` → `shouldAsk` in gui/tui.ts) and the
 * argv builder emits only what applies. It used to be that only the menu honoured
 * this, so anything else constructing values could send a flag that does nothing.
 */
export function fieldApplies(field: ActionField, values: Record<string, unknown>): boolean {
  if (field.showWhen) {
    const other = values[field.showWhen.key];
    const ok = field.showWhen.equals !== undefined ? other === field.showWhen.equals : Boolean(other);
    if (!ok) return false;
  }
  if (field.whenTarget) {
    const shape = targetShape(values.target);
    // No target at all still scans, so `ranks` fields apply; a named one never does.
    if (shape !== null && shape !== field.whenTarget) return false;
  }
  return true;
}

/**
 * What a feature's report rows ARE, and what a tick can do with one.
 *
 * Declared here rather than sniffed in the window: the registry is where the flags
 * live, and a pick is only honest if the field it writes is one the CLI reads. A
 * report of contract addresses can be targeted (`hot`, `tokens-hot` write
 * `--target`); a report of mint selectors can be selected (`mints` writes
 * `--select`); a report of token ids can name one (`snipe` writes `--token-id`).
 * A feature that reports contracts but has no target of its own — a screener, a
 * site scanner, an event reader — carries the pick to a feature that does, which
 * is the only way a tick there can become a command instead of a copied string.
 */
export interface PickPlan {
  /** What the rows are. Decides the parser the window uses. */
  kind: "contract" | "selector" | "tokenId" | "phase";
  /** Field the ticks fill, when this action can act on its own report. */
  writes?: "target" | "select" | "tokenId" | "phase";
  /** True when the field takes several values (`1,3`, `0x…,0x…`). */
  many?: boolean;
  /** Action ids this report can be handed to, in the order the window offers them. */
  then?: string[];
  /**
   * Which press the bar puts first when the action both acts in place and can hand off.
   *
   * `carry` (the default) sends the pick to `then[0]`, for a scanner whose own field
   * would re-derive its rows. `fill` acts on the rows in the action's own field, for a
   * scanner whose field now points at the contract itself — `--hot --target 0x…` probes
   * that contract and does not scan, so continuing in `hot` is what a terminal does by
   * simply continuing. See docs/tui-flow.md §15.
   */
  primary?: "fill" | "carry";
}

export interface PickTarget {
  /** Field key the value lands in. */
  field: string;
  /** True when that field takes a list (`0x…,0x…`, `1,3`). */
  many?: boolean;
  /** What value it takes. A token id is not a contract. */
  kind: "contract" | "tokenId";
}

export interface GuiAction {
  /**
   * The flag that selects this subcommand, attached on the way to the window.
   *
   * It is here because the renderer used to keep its own copy of `COMMAND_FLAG` to
   * draw the argv preview, and a second table beside the first is a table that
   * drifts: adding `tokens-ape` produced a rail entry whose preview read
   * `minter --chain ink` while the run would have been correct. One table, sent
   * with the action.
   */
  commandFlag?: string;
  id: string;
  label: string;
  group: string;
  summary: string;
  /** True when the run can sign or broadcast — the UI marks these. */
  canSend?: boolean;
  /** True when the child needs WALLETS_PASSPHRASE to unlock the wallet file. */
  needsWalletPass?: boolean;
  /**
   * True when this action can describe itself as JSON events.
   *
   * The window appends `--events json` for such actions and draws the live table
   * from the stream; the human lines arrive on stderr and still fill the console.
   * It is not a form field because there is nothing to choose: a window that
   * wants a fleet table always wants events.
   */
  events?: boolean;
  fields: ActionField[];
  /** What this action reports, and what a tick on a reported row means. */
  pick?: PickPlan;
  /**
   * The field this action can RECEIVE from another feature's menu.
   *
   * Separate from `pick`, because the two are different questions: `mints` reports
   * mint selectors (so its menu writes `--select`) but receives a contract (its
   * positional target). Keeping them apart is what stops the window from writing a
   * log path, a site URL or a slug into "target" just because the field exists.
   */
  accepts?: PickTarget;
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
    // From src/windows.ts, so the dropdown cannot offer a window the CLI refuses
    // (it offered 5m/15m/1h/4h/24h while `hot` accepted 30m/6h/12h and neither had 45m).
    options: Object.keys(WINDOW_SECONDS).map((v) => ({ value: v, label: v })),
  }),
  top: (): ActionField => ({ key: "top", label: "Show top", flag: "--top", type: "number", placeholder: "10" }),
  // ── reading a collection: reveal scan, rarity scoring, listing checks ──────
  // `--reveal-scan` and `--snipe` take the same scan flags (a snipe is literally
  // `--reveal-scan <contract> --rarity --snipe`), so the fields are declared once
  // and handed to both. Two copies would drift the first time one gained a knob.
  scanTarget: (): ActionField => ({ key: "target", label: "Contract", flag: null, type: "text", required: true, placeholder: "0x…" }),
  rarity: (): ActionField => ({
    key: "rarity",
    label: "Score rarity",
    flag: "--rarity",
    type: "bool",
    help: "Crawl the metadata, score trait rarities, and list the rarest token ids.",
  }),
  ids: (): ActionField => ({
    key: "ids",
    label: "Token ids",
    flag: "--ids",
    type: "text",
    placeholder: "1,2,3",
    help: "Ids to sample. Default: 1..5.",
  }),
  limit: (): ActionField => ({
    key: "limit",
    label: "Rarity sample size",
    flag: "--limit",
    type: "number",
    placeholder: "100",
    showWhen: { key: "rarity" },
    help: "Stop after this many tokens; 0 scores the whole collection.",
  }),
  concurrency: (): ActionField => ({
    key: "concurrency",
    label: "Parallel metadata fetches",
    flag: "--concurrency",
    type: "number",
    placeholder: "8",
    showWhen: { key: "rarity" },
  }),
  pick: (): ActionField => ({
    key: "pick",
    label: "Pick the nth rarest",
    flag: "--pick",
    type: "number",
    placeholder: "1",
    showWhen: { key: "rarity" },
    help: "Prints a ready --token-id command for that token: scan → rarity → position → fire.",
  }),
  listings: (): ActionField => ({
    key: "listings",
    label: "Check listings for the rarest",
    flag: "--listings",
    type: "bool",
    showWhen: { key: "rarity" },
    help: "Where the rarest ids are listed, and for how much.",
  }),
  verifyIpfs: (): ActionField => ({
    key: "verifyIpfs",
    label: "Hash metadata against its CID",
    flag: "--verify-ipfs",
    type: "bool",
    showWhen: { key: "rarity" },
    help: "Mismatched direct-CID bytes are dropped; path-based documents report UNKNOWN.",
  }),
  opensea: (): ActionField => ({
    key: "opensea",
    label: "Compare with OpenSea",
    flag: "--opensea",
    type: "bool",
    help: "With rarity: list prices for the rarest ids from one collection page. Without it: compare OpenSea metadata with the chain.",
  }),
  noDeep: (): ActionField => ({
    key: "noDeep",
    label: "Skip deep discovery",
    flag: "--no-deep",
    type: "bool",
    help: "No ABI getters, address hops or event decoding.",
  }),
  blocks: (): ActionField => ({
    key: "blocks",
    label: "Sweep blocks",
    flag: "--blocks",
    type: "number",
    placeholder: "2000",
    help: "How far back to look for metadata-like logs.",
  }),
  slug: (opts: { always?: boolean } = {}): ActionField => ({
    key: "slug",
    label: "Collection slug",
    flag: "--slug",
    type: "text",
    // On a read-only scan the slug is a refinement, so it rides with --opensea.
    // On a targeted buy it is the answer to "several collections share this
    // address, pass the slug" — hiding it behind an unrelated tick meant the
    // window could refuse a run whose fix it never displayed.
    ...(opts.always ? {} : { showWhen: { key: "opensea" } }),
    help: "Needed when a contract address resolves to several OpenSea collections; the resolver refuses to guess between them.",
  }),
  gateway: (): ActionField => ({
    key: "gateway",
    label: "Pin an IPFS gateway",
    flag: "--gateway",
    type: "text",
    placeholder: "https://…",
  }),
  ipfs: (): ActionField => ({
    key: "ipfs",
    label: "View an IPFS link instead",
    flag: "--ipfs",
    type: "text",
    placeholder: "ipfs://… | CID | gateway URL",
    help: "Reads a link or CID on its own — no contract needed.",
  }),
  // ── ABI discovery, shared by --mints and --selectors ──────────────────────
  abiContract: (): ActionField => ({
    key: "abiContract",
    label: "ABI from a contract",
    flag: "--abi-contract",
    type: "text",
    placeholder: "0x…",
    help: "Read the ABI of the contract that implements the mint, when the one you named is a proxy or a wrapper.",
  }),
  abiFromSite: (): ActionField => ({
    key: "abiFromSite",
    label: "ABI from a site",
    flag: "--abi-from-site",
    type: "text",
    placeholder: "https://…",
    help: "Discover the ABI in a mint site's own bundles.",
  }),
};

/**
 * The scan/rarity fields, in display order, for the actions that read a
 * collection without sending anything.
 */
const scanFields = (promote: string[] = []): ActionField[] => [
  f.rarity(),
  f.ids(),
  f.limit(),
  f.concurrency(),
  f.pick(),
  f.listings(),
  f.verifyIpfs(),
  f.opensea(),
  f.noDeep(),
  f.blocks(),
  promote.includes("slug") ? f.slug({ always: true }) : f.slug(),
  f.gateway(),
  f.ipfs(),
].map((field) => (promote.includes(field.key) ? { ...field, section: "Details" as const } : field));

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
    pick: { kind: "selector", writes: "select", many: true },
    accepts: { field: "target", many: false, kind: "contract" },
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
      { key: "atGrace", label: "Schedule grace (ms)", flag: "--at-grace", type: "number", placeholder: "120000", help: "How long a scheduled fire may retry past its time." },
      { key: "openTimeout", label: "When-open wait (ms)", flag: "--open-timeout", type: "number", placeholder: "1800000", showWhen: { key: "whenOpen" }, help: "Give up waiting for the stage to open after this long." },
      { key: "watchTimeout", label: "Phase wait (ms)", flag: "--watch-timeout", type: "number", placeholder: "3600000", showWhen: { key: "watchPhase" } },
      { key: "proof", label: "Merkle proof", flag: "--proof", type: "text", placeholder: "0x…,0x…" },
      { key: "signature", label: "Signature", flag: "--signature", type: "text", placeholder: "0x…" },
      {
        key: "mintFn",
        label: "Mint function (signature)",
        flag: "--mint-fn",
        type: "text",
        placeholder: "mint(string)",
        help:
          "How to mint on a contract with no published ABI: name the function the site's own code calls. " +
          "The selector is derived and checked against the dispatch table, then the row is reported (and schedulable) like any other.",
      },
      {
        key: "argsJson",
        label: "Explicit args (JSON)",
        flag: "--args-json",
        type: "json",
        placeholder: '{"args":["x*7"],"maxTotal":"0"}',
        help:
          "Parameters this tool cannot derive — object keyed by parameter name, or {\"args\":[…] , maxTotal} for --mint-fn, " +
          "whose arguments are positional. Passing a permit implies you already completed the site's gate.",
      },
      { key: "abiFile", label: "ABI file", flag: "--abi-file", type: "text", placeholder: "./abi.json" },
      { key: "abiUrl", label: "ABI URL", flag: "--abi-url", type: "text", placeholder: "https://…/abi.json" },
      f.abiContract(),
      f.abiFromSite(),
      { key: "allowGated", label: "Allow gated site", flag: "--allow-gated", type: "bool", help: "Schedule even when the site shows a third-party sign-in gate." },
      { key: "siteAuth", label: "Probe the site for a sign-in gate", flag: "--site-auth", type: "bool", help: "Look for a SIWE login or allowlist proof on the attached site." },
      { key: "siteBrowser", label: "Drive an injected wallet in Chrome", flag: "--site-browser", type: "bool", help: "Fallback for sites that need a browser wallet. Needs Chrome already installed; nothing is downloaded." },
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
    // `then` is what the pick bar acts with. `--hot --target 1,3` is a valid argv,
    // but it RE-RANKS the market and then takes 1 and 3 of the new ranking — which is
    // not necessarily the contract the operator ticked, and costs a whole scan to say
    // so. A terminal continues with the rows it already probed; a window has to start
    // a fresh process, so it starts it on the address: `--mints 0x…` probes that one
    // contract and nothing else. The rank field stays for anyone who wants the flag.
    // `primary: "fill"` because `--hot --target 0x…` no longer scans (§15): the pick
    // goes into Targets and the press probes THAT contract, which is what a terminal
    // does by continuing. It used to send the pick to Mints instead, precisely because
    // filling `--hot --target` re-ranked the market — a reason this code no longer has.
    pick: { kind: "contract", writes: "target", many: true, then: ["mints"], primary: "fill" },
    accepts: { field: "target", many: true, kind: "contract" },
    fields: [
      // hot: the window and the row count shape the scan. A named contract skips it,
      // so they are ranks-only here — unlike the token rails, where `--window` still
      // sets the swap window the dossier reads.
      { ...f.window(), whenTarget: "ranks" as const },
      chain(),
      {
        key: "target",
        label: "Targets",
        flag: "--target",
        type: "text",
        placeholder: "tick below, or 1,3 | all",
        help: "Ranks or contract addresses; a window sends addresses, because a rank means a different contract in the next scan.",
      },
      { key: "chains", label: "Also scan (chains)", flag: "--chains", type: "text", placeholder: "base,ink", help: "Rank several chains in one run. Repeatable on the CLI; comma-separated here." },
      // `--new` is not a switch: hot-cli.ts reads `--new <hours>` and refuses a bare
      // flag with "--new requires a value", which was the whole of this field's
      // failure. It is honoured on every chain: the chain's own history answers it,
      // and needs a key, so the help says both before the run says them for you.
      {
        key: "newHours",
        label: "Deployments newer than (hours)",
        flag: "--new",
        type: "number",
        section: "Timing",
        placeholder: "1",
        help: "Any chain, no key: age from the chain's own history, then Sourcify, then Etherscan. An unknown age is excluded, not guessed.",
      },
      // A row count limits a scan's table; a named pick has no table.
      { ...f.top(), whenTarget: "ranks" as const },
      f.wallets(),
      f.rbf(),
      f.rpc(),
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
    accepts: { field: "target", many: false, kind: "contract" },
    fields: [
      { key: "target", label: "Contract", flag: null, type: "text", required: true, placeholder: "0x…" },
      chain(),
      f.rpc(),
      f.debug(),
    ],
  },
  {
    id: "selectors",
    label: "Selectors — full dispatch surface",
    group: "Inspect",
    summary: "Every selector the contract dispatches, with names when an ABI can be found.",
    pick: { kind: "selector", then: ["mints"] },
    accepts: { field: "target", many: false, kind: "contract" },
    fields: [
      { key: "target", label: "Contract", flag: null, type: "text", required: true, placeholder: "0x…" },
      chain(),
      { key: "abiFile", label: "ABI file", flag: "--abi-file", type: "text" },
      { key: "abiUrl", label: "ABI URL", flag: "--abi-url", type: "text" },
      { key: "fromSite", label: "Discover ABI from site", flag: "--abi-from-site", type: "text", placeholder: "https://…" },
      { key: "probe", label: "Probe (call) these rows", flag: "--probe", type: "text", placeholder: "all | run | 2,5,9 | 0x…", help: "Discovery calls nothing. Naming rows here is the only thing that makes the run call the contract, and only those rows — one zero-argument eth_call each, nothing signed." },
      { key: "probeVia", label: "Send the probes to", flag: "--probe-via", type: "select", options: [
        // Empty first so an untouched form emits nothing: the CLI's default is
        // already "the address you named", and a form should not spell it out.
        { value: "", label: "The contract (default — what a mint actually calls)" },
        { value: "implementation", label: "Its implementation (behind a clone or proxy)" },
      ], help: "Discovery reads both blobs either way; this decides which address the calls are sent to." },
      { key: "activity", label: "Call activity window (blocks)", flag: "--activity", type: "text", placeholder: "auto | 150 | 300 | off", help: "Reads the last N blocks and lists what the chain actually called on this contract — top-level txs only, with revert counts — under the selector table. It runs while the probes run. auto = on (150 blocks) when probing, off on a discovery pass." },
      { key: "activityFrom", label: "Activity window ends at block", flag: "--activity-from", type: "text", placeholder: "65400524", help: "Anchor the activity window on a past block instead of the chain head. Use it for a mint that has already closed: the last N blocks of a sold-out drop are silent, and the blocks it ran in are the ones that answer what people call." },
      f.abiContract(),
      f.rpc(),
      f.debug(),
    ],
  },
  {
    id: "challenge",
    label: "Challenge mint — solve the puzzle, mint with the voucher",
    events: true,
    group: "Mint",
    summary:
      "For drops that gate minting behind a puzzle instead of a public mint(): asks the site for a grid, decodes it, answers it, and submits the signed voucher with mint(price, expiry, signature).",
    canSend: true,
    needsWalletPass: true,
    fields: [
      { key: "url", label: "Site or API URL", flag: null, type: "text", required: true, placeholder: "https://…" },
      { key: "count", label: "Mints per wallet", flag: "--count", type: "number", placeholder: "1" },
      { key: "parallel", label: "Wallets at once", flag: "--parallel", type: "number", placeholder: "3", help: "How many wallets solve and fire concurrently. Solving is an off-chain round trip, so serialising it makes the fleet as slow as its slowest wallet." },
      { key: "for", label: "Keep firing for", flag: "--for", type: "text", placeholder: "5m | 30s | 900", help: "Time budget. Default: keep going until every selected wallet has minted or the contract reports no supply left." },
      chain(false),
      { key: "mints", label: "Contract (if the site does not name one)", flag: "--mints", type: "text", placeholder: "0x…" },
      f.wallets(),
      { key: "timeout", label: "Request timeout (ms)", flag: "--timeout", type: "number", placeholder: "15000" },
      f.dryRun(),
      { key: "force", label: "Mint even when the supply counters say closed", flag: "--force", type: "bool", help: "The site's open flag has been stale; this asks anyway instead of stopping." },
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
      { key: "json", label: "JSON output", flag: "--json", type: "bool", help: "Machine-readable result, for a script rather than a reader." },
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
      f.maxPrice(),
      f.dryRun(),
      f.wallets(),
      f.yes(),
      f.rpc(),
      f.debug(),
    ],
  },
  {
    id: "scan",
    label: "Scan — addresses and API endpoints on a page",
    group: "Inspect",
    summary: "Crawls a page and its bundles for contract addresses and data endpoints.",
    pick: { kind: "contract", then: ["classify", "selectors", "mints", "hot"] },
    fields: [
      { key: "target", label: "URL", flag: null, type: "text", required: true, placeholder: "https://…" },
      { key: "timeout", label: "Fetch timeout (ms)", flag: "--timeout", type: "number", placeholder: "15000" },
      { key: "noBundles", label: "Skip the bundle crawl", flag: "--no-bundles", type: "bool", help: "Look at the page only, not the scripts it loads." },
      { key: "noChains", label: "Skip the on-chain chain check", flag: "--no-chains", type: "bool", help: "Do not probe the top three addresses for code on each chain. Faster, but the list no longer says where each one lives." },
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
    summary: "Report every phase of a Scatter.art collection — live, ended, not yet open, with its caps and your eligibility — then mint from the phase you pick.",
    canSend: true,
    needsWalletPass: true,
    fields: [
      { key: "target", label: "Target", flag: null, type: "text", required: true },
      chain(),
      f.quantity(),
      {
        key: "phase",
        label: "Phase",
        flag: "--phase",
        type: "text",
        placeholder: "2 or public",
        help: "Which phase to mint from: the number from the phase report, or its name. The tool never picks one for you — a window run cannot ask, so leave this blank and it will report the phases and stop.",
      },
      f.maxPrice(),
      f.whenOpen(),
      f.at(),
      f.yes(),
      f.debug(),
    ],
    // After the report, the phases ARE the menu: tick one and the window writes its
    // number into --phase and runs again. The tool never picks for you, so the window
    // has to offer the pick the way a terminal does — by answering the question.
    pick: { kind: "phase", writes: "phase", many: false, primary: "fill" },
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
    // It buys. `executeBatchListingBuy` is reached from both the batch and the
    // --token-id form, so this run holds the press, reads the wallet file and
    // needs --yes in a window — exactly like `hot --target`.
    canSend: true,
    needsWalletPass: true,
    pick: { kind: "tokenId", writes: "tokenId", many: false },
    accepts: { field: "tokenId", many: false, kind: "tokenId" },
    fields: [
      { key: "target", label: "Collection", flag: null, type: "text", placeholder: "slug or 0x…" },
      // Required: the form has no other way to state a chain, and the CLI will
      // not pick one (a listing states its own chain, but only once a chain says
      // where the balance is read).
      chain(),
      // These two are the whole point of a targeted buy, so they are in Details:
      // folded under "More options" they read as overrides, and the run that needs
      // them ends with the child asking for something the operator never saw.
      {
        key: "tokenId",
        label: "Token id",
        flag: "--token-id",
        type: "text",
        section: "Details",
        placeholder: "42 | 42,43",
        help: "Buy these ids — this is the `--buy 42` form. Leave blank to be asked which reported, listed id to buy.",
      },
      { key: "count", label: "How many to buy", flag: "--count", type: "number", placeholder: "1" },
      ...scanFields(["slug"]),
      f.top(),
      f.wallets(),
      f.rbf(),
      f.yes(),
      f.rpc(),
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
    // Same rule as `hot`, with the ERC-20 destination: picking a ranked token carries
    // it to the buy, so the window acts on the address instead of re-ranking the pair.
    pick: { kind: "contract", writes: "target", many: true, then: ["token-buy"] },
    accepts: { field: "target", many: true, kind: "contract" },
    fields: [
      f.window(),
      chain(),
      { key: "noBuy", label: "Read-only (no buy)", flag: "--no-buy", type: "bool" },
      {
        key: "target",
        label: "Targets",
        flag: "--target",
        type: "text",
        placeholder: "tick below, or 1,3 | all",
        help: "Ranks or contract addresses; a window sends addresses, because a rank means a different token in the next scan.",
      },
      { key: "chains", label: "Also scan (chains)", flag: "--chains", type: "text", placeholder: "base,bnb" },
      { key: "maxPriceImpact", label: "Max price impact (%)", flag: "--max-price-impact", type: "number", placeholder: "5" },
      { key: "noEnrich", label: "Skip the OpenSea enrichment", flag: "--no-enrich", type: "bool", help: "On-chain fields only — no key check, no API call." },
      // A row count limits a scan's table; a named pick has no table.
      { ...f.top(), whenTarget: "ranks" as const },
      f.rbf(),
      f.wallets(),
      f.yes(),
      f.rpc(),
      f.debug(),
    ],
  },
  {
    // F4 from the TUI study: `--tokens-ape` implemented `noTargetLine` — it knows it
    // has rows to offer — and had no action, so its cue pointed at a menu that did not
    // list it. A cue with no door is worse than a refusal: it tells the operator
    // something is waiting for them and then hides where.
    id: "tokens-ape",
    label: "Tokens ape — buy the top ranked ERC-20s",
    group: "Trade",
    summary: "Rank ERC-20s, then buy the ones you name: the Tokens hot report with the press that spends.",
    canSend: true,
    needsWalletPass: true,
    // Same direct rule as `hot` and `tokens-hot`: the picked token carries to the buy,
    // so the window acts on the address instead of re-ranking the pair to find it again.
    pick: { kind: "contract", writes: "target", many: true, then: ["token-buy"] },
    fields: [
      f.window(),
      chain(),
      {
        key: "target",
        label: "Targets",
        flag: "--target",
        type: "text",
        placeholder: "tick below, or 1,3 | all",
        help: "Ranks from this run's report.",
      },
      { key: "maxPriceImpact", label: "Max price impact (%)", flag: "--max-price-impact", type: "number", placeholder: "5" },
      { key: "noEnrich", label: "Skip the OpenSea enrichment", flag: "--no-enrich", type: "bool", help: "On-chain fields only — no key check, no API call." },
      { key: "rbf", label: "Replace-by-fee if a buy stalls", flag: "--rbf", type: "bool" },
      // A row count limits a scan's table; a named pick has no table.
      { ...f.top(), whenTarget: "ranks" as const },
      f.yes(),
      f.rpc(),
    ],
  },
  {
    id: "token-buy",
    label: "Token buy — simulated swap",
    group: "Trade",
    summary:
      "Buy an ERC-20 through OpenSea's swap route, or through a verified on-chain pool " +
      "(V2 router, or a V3 pool via SwapRouter02/QuoterV2) when OpenSea has no route for " +
      "it — or wait for it: on the first usable pool, or at a market-cap target.",
    canSend: true,
    needsWalletPass: true,
    accepts: { field: "target", many: false, kind: "contract" },
    fields: [
      { key: "target", label: "ERC-20", flag: null, type: "text", required: true, placeholder: "0x…" },
      chain(),
      { key: "amount", label: "Amount (native)", flag: "--amount", type: "text", required: true, placeholder: "0.01" },
      {
        key: "mode",
        section: "Trigger",
        label: "When to buy",
        flag: null,
        type: "choice",
        help: "Waiting never adds a way to spend: the quote, the caps and the simulation are the same buy, taken later.",
        choices: [
          {
            value: "now",
            label: "Now",
            note: "quote once and go",
            argv: [],
          },
          {
            value: "pool",
            label: "First pool",
            note: "wait for liquidity",
            argv: ["--wait"],
            runLabel: "hold to snipe",
          },
          {
            value: "mcap",
            label: "At a market cap",
            note: "wait for a price",
            argv: [],
            runLabel: "hold to snipe",
          },
        ],
      },
      {
        key: "mcap",
        section: "Trigger",
        label: "Market cap target (USD)",
        flag: "--mcap",
        type: "number",
        required: true,
        showWhen: { key: "mode", equals: "mcap" },
        placeholder: "250000",
        help:
          "Fires when the market cap rises to this. Up to 5% above it still fires (feed lag); " +
          "past that it keeps watching. Needs an OpenSea key. No deadline — Stop ends the wait.",
      },
      { key: "slippage", label: "Slippage (bps)", flag: "--slippage-bps", type: "number", placeholder: "50" },
      { key: "minOut", label: "Min out (raw)", flag: "--min-out", type: "text" },
      f.maxPrice(),
      { key: "maxPriceImpact", label: "Max price impact (%)", flag: "--max-price-impact", type: "number", placeholder: "5" },
      { key: "minProfitUsd", label: "Min profit (USD)", flag: "--min-profit-usd", type: "number" },
      { key: "minRoi", label: "Min ROI (%)", flag: "--min-roi", type: "number" },
      { key: "targetRoi", label: "Target ROI (%)", flag: "--target-roi", type: "number" },
      { key: "minLiquidityUsd", label: "Min liquidity (USD)", flag: "--min-liquidity-usd", type: "number" },
      { key: "minVolumeUsd", label: "Min volume (USD)", flag: "--min-volume-usd", type: "number" },
      { key: "maxCandleDrop", label: "Max candle drop (%)", flag: "--max-candle-drop", type: "number" },
      { key: "requireVerified", label: "Require a verified token", flag: "--require-verified", type: "bool" },
      { key: "allowLoss", label: "Allow a losing quote", flag: "--allow-loss", type: "bool", help: "Without it a quote that would lose money is refused, not sent." },
      { key: "autoSell", label: "Sell on the way out", flag: "--auto-sell", type: "bool" },
      f.wallets(),
      f.rbf(),
      f.rpc(),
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
    pick: { kind: "contract", then: ["token-buy", "tokens-hot"] },
    fields: [
      chain(),
      f.top(),
      { key: "tokens", label: "Only these tokens", flag: "--tokens", type: "text", placeholder: "0x…,0x…", help: "Candidates otherwise come from on-chain discovery." },
      { key: "chains", label: "Also scan (chains)", flag: "--chains", type: "text", placeholder: "base,bnb" },
      // f.window(), so the sweep's dropdown cannot be a seventh copy of the list.
      f.window(),
      { key: "allWindows", label: "Score every window", flag: "--all-windows", type: "bool" },
      { key: "minVolumeUsd", label: "Min volume (USD)", flag: "--min-volume-usd", type: "number" },
      { key: "nativeUsd", label: "Native token price (USD)", flag: "--native-usd", type: "number", help: "Override what the run assumes when pricing native-denominated volume." },
      { key: "minVolumeMcapPct", label: "Min volume / mcap (%)", flag: "--min-volume-mcap-pct", type: "number" },
      { key: "maxLiqMcap", label: "Max liquidity / mcap (%)", flag: "--max-liquidity-mcap-pct", type: "number", placeholder: "5" },
      { key: "source", label: "Candidate source", flag: "--source", type: "text" },
      f.rpc(),
      f.debug(),
    ],
  },
  {
    id: "lp-inspect",
    label: "LP inspect — depth, fees, break-even",
    group: "Liquidity",
    summary: "Pool depth, fee tier, impermanent loss and the turnover needed to break even.",
    accepts: { field: "target", many: false, kind: "contract" },
    fields: [
      { key: "target", label: "Pool or token", flag: null, type: "text", required: true },
      chain(),
      f.window(),
      f.top(),
      { key: "positionUsd", label: "Position size (USD)", flag: "--position-usd", type: "number", placeholder: "1000", help: "Sizes the fee, IL and break-even numbers." },
      { key: "priceMove", label: "Price move (%)", flag: "--price-move", type: "number", placeholder: "50" },
      { key: "scanBlocks", label: "Discovery scan blocks", flag: "--scan-blocks", type: "number", placeholder: "200000" },
      f.rpc(),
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
      { key: "price", label: "Price (v2)", flag: "--price", type: "text", showWhen: { key: "poolType", equals: "v2" } },
      { key: "supply", label: "Supply an existing pool", flag: "--supply", type: "bool" },
      { key: "amount1", label: "Amount 1", flag: "--amount1", type: "text" },
      { key: "pairToken", label: "Pair against", flag: "--pair-token", type: "text", placeholder: "0x… (default: native)" },
      { key: "slippageBps", label: "Slippage (bps)", flag: "--slippage-bps", type: "number", placeholder: "50" },
      { key: "deadlineSec", label: "Deadline (s)", flag: "--deadline-sec", type: "number", placeholder: "600" },
      { key: "dex", label: "DEX", flag: "--dex", type: "text", placeholder: "uniswap | pancakeswap" },
      { key: "fee", label: "Fee tier", flag: "--fee", type: "number", placeholder: "3000" },
      { key: "tickSpacing", label: "Tick spacing", flag: "--tick-spacing", type: "number", showWhen: { key: "poolType", equals: "v4" } },
      { key: "tickLower", label: "Tick lower", flag: "--tick-lower", type: "number", showWhen: { key: "poolType", equals: "v4" } },
      { key: "tickUpper", label: "Tick upper", flag: "--tick-upper", type: "number", showWhen: { key: "poolType", equals: "v4" } },
      { key: "pool", label: "Existing pool address", flag: "--pool", type: "text", placeholder: "0x…" },
      { key: "poolId", label: "v4 pool id", flag: "--pool-id", type: "text", placeholder: "0x… (32 bytes)", showWhen: { key: "poolType", equals: "v4" } },
      { key: "hooks", label: "v4 hooks address", flag: "--hooks", type: "text", placeholder: "0x…", showWhen: { key: "poolType", equals: "v4" } },
      { key: "allowHooks", label: "Allow a hook contract", flag: "--allow-hooks", type: "bool", help: "A pool with hooks runs that contract on every swap, so it is refused unless you say so." },
      { key: "fundFromGas", label: "Fund from the gas wallet", flag: "--fund-from-gas", type: "bool" },
      { key: "fundNative", label: "Fund native from", flag: "--fund-native", type: "text", placeholder: "0x…" },
      { key: "gasReserve", label: "Keep back for gas", flag: "--gas-reserve", type: "text", placeholder: "0.001" },
      { key: "scanBlocks", label: "Discovery scan blocks", flag: "--scan-blocks", type: "number", placeholder: "200000" },
      { key: "router", label: "Router override", flag: "--router", type: "text", placeholder: "0x…" },
      { key: "factory", label: "Factory override", flag: "--factory", type: "text", placeholder: "0x…" },
      { key: "quoteFrom", label: "Quote from", flag: "--quote-from", type: "text", placeholder: "0x…" },
      { key: "allowQuoteDisagreement", label: "Allow quotes to disagree", flag: "--allow-quote-disagreement", type: "bool" },
      { key: "allowTargetPoolBuy", label: "Allow a buy in the target pool", flag: "--allow-target-pool-buy", type: "bool" },
      { key: "npm", label: "Deployment source", flag: "--npm", type: "text", placeholder: "npm package or version" },
      f.wallets(),
      f.rbf(),
      f.dryRun(),
      f.yes(),
      f.rpc(),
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
      { key: "initialPrice", label: "Initial price", flag: "--initial-price", type: "text" },
      { key: "price", label: "Price (v2)", flag: "--price", type: "text", showWhen: { key: "poolType", equals: "v2" } },
      { key: "amount1", label: "Amount 1", flag: "--amount1", type: "text" },
      { key: "pairToken", label: "Pair against", flag: "--pair-token", type: "text", placeholder: "0x… (default: native)" },
      { key: "slippageBps", label: "Slippage (bps)", flag: "--slippage-bps", type: "number", placeholder: "50" },
      { key: "deadlineSec", label: "Deadline (s)", flag: "--deadline-sec", type: "number", placeholder: "600" },
      { key: "dex", label: "DEX", flag: "--dex", type: "text", placeholder: "uniswap | pancakeswap" },
      { key: "fee", label: "Fee tier", flag: "--fee", type: "number", placeholder: "3000" },
      { key: "tickSpacing", label: "Tick spacing", flag: "--tick-spacing", type: "number", showWhen: { key: "poolType", equals: "v4" } },
      { key: "tickLower", label: "Tick lower", flag: "--tick-lower", type: "number", showWhen: { key: "poolType", equals: "v4" } },
      { key: "tickUpper", label: "Tick upper", flag: "--tick-upper", type: "number", showWhen: { key: "poolType", equals: "v4" } },
      { key: "pool", label: "Existing pool address", flag: "--pool", type: "text", placeholder: "0x…" },
      { key: "poolId", label: "v4 pool id", flag: "--pool-id", type: "text", placeholder: "0x… (32 bytes)", showWhen: { key: "poolType", equals: "v4" } },
      { key: "hooks", label: "v4 hooks address", flag: "--hooks", type: "text", placeholder: "0x…", showWhen: { key: "poolType", equals: "v4" } },
      { key: "allowHooks", label: "Allow a hook contract", flag: "--allow-hooks", type: "bool", help: "A pool with hooks runs that contract on every swap, so it is refused unless you say so." },
      { key: "fundFromGas", label: "Fund from the gas wallet", flag: "--fund-from-gas", type: "bool" },
      { key: "fundNative", label: "Fund native from", flag: "--fund-native", type: "text", placeholder: "0x…" },
      { key: "gasReserve", label: "Keep back for gas", flag: "--gas-reserve", type: "text", placeholder: "0.001" },
      { key: "scanBlocks", label: "Discovery scan blocks", flag: "--scan-blocks", type: "number", placeholder: "200000" },
      { key: "router", label: "Router override", flag: "--router", type: "text", placeholder: "0x…" },
      { key: "factory", label: "Factory override", flag: "--factory", type: "text", placeholder: "0x…" },
      { key: "quoteFrom", label: "Quote from", flag: "--quote-from", type: "text", placeholder: "0x…" },
      { key: "allowQuoteDisagreement", label: "Allow quotes to disagree", flag: "--allow-quote-disagreement", type: "bool" },
      { key: "allowTargetPoolBuy", label: "Allow a buy in the target pool", flag: "--allow-target-pool-buy", type: "bool" },
      { key: "npm", label: "Deployment source", flag: "--npm", type: "text", placeholder: "npm package or version" },
      f.wallets(),
      f.rbf(),
      f.dryRun(),
      f.yes(),
      f.rpc(),
      f.debug(),
    ],
  },
  {
    id: "reveal-scan",
    label: "Reveal scan — how art maps to token ids",
    group: "Inspect",
    summary: "Resolve the id → artwork mapping (needed by --token-id position targets), and optionally score rarity.",
    pick: { kind: "tokenId", then: ["snipe"] },
    fields: [
      f.scanTarget(),
      chain(),
      f.rpc(),
      f.top(),
      ...scanFields(),
      f.yes(),
      f.debug(),
    ],
  },
  {
    id: "drop-uri",
    label: "Drop URI — SeaDrop metadata history",
    group: "Inspect",
    summary: "Read every DropURIUpdated event; the pointer exists only as a log.",
    pick: { kind: "contract", then: ["mints", "selectors", "hot"] },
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
      { key: "all", label: "Every transaction in .minter-logs", flag: "--all", type: "bool" },
      { key: "logFile", label: "From this run log", flag: "--log", type: "text", placeholder: ".minter-logs/….json", help: "One log's transactions. --last is the newest log; this is a named one." },
      { key: "budget", label: "Whole-sweep budget (ms)", flag: "--budget", type: "number", placeholder: "60000" },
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
    // A field that does not apply to this run is not a flag with a stale value: it is
    // not part of the command. (The menu never asks such a field; a caller that
    // submits values directly could, and used to get them into argv.)
    if (!fieldApplies(field, values)) continue;
    const raw = values[field.key];
    const present = raw !== undefined && raw !== null && String(raw).trim() !== "" && raw !== false;

    if (!present) {
      if (field.required) {
        throw new Error(`${field.label} is required.`);
      }
      continue;
    }

    // A choice contributes its own tokens and is never "not set": the first
    // position is the default, which is why an untouched form still says
    // `--token-buy … ` exactly as it did before the control existed.
    if (field.type === "choice") {
      const choices = field.choices ?? [];
      const pick = choices.find((c) => c.value === raw) ?? choices[0];
      if (pick) for (const token of pick.argv ?? []) argv.push(token);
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

/** The registry as the window receives it: each action carries its own subcommand flag. */
export function actionsWithFlags(): GuiAction[] {
  return ACTIONS.map((a) => ({ ...a, commandFlag: COMMAND_FLAG[a.id] }));
}

/** The flag that selects each subcommand (absent from the form on purpose). */
export const COMMAND_FLAG: Record<string, string> = {
  mints: "--mints",
  hot: "--hot",
  doctor: "--doctor",
  update: "--update",
  classify: "--classify",
  "auth-scan": "--auth-scan",
  challenge: "--challenge",
  selectors: "--selectors",
  "site-plan": "--site-plan",
  scan: "--scan",
  fcfs: "--fcfs",
  scatter: "--scatter",
  eligibility: "--eligibility",
  snipe: "--snipe",
  "tokens-hot": "--tokens-hot",
  "tokens-ape": "--tokens-ape",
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
