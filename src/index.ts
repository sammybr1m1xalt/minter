#!/usr/bin/env node

// FIRST import, on purpose: `env-origin` records what the process inherited before
// any .env is read. tsc emits requires in source order, so a module imported further
// down (after dotenv.config below) would snapshot a process the file had already
// changed — which is exactly the difference this exists to report.
import "./env-origin";
import path from "path";
import dotenv from "dotenv";
import chalk from "chalk";

// Load .env from the REPO, not from wherever the user happened to run the
// command. Resolving against process.cwd() meant
// `node /home/anon/minter/dist/index.js` from $HOME silently ignored CHAIN,
// RPC_URL_* and OPENSEA_API_KEY — the run then defaulted to ethereum with
// public RPCs, which is both wrong and slow.
//
// tsc emits CommonJS, so __dirname is available. The repo root is one level
// above dist/ (or the source dir itself under ts-node).
const repoRoot = __dirname.endsWith("dist") ? path.dirname(__dirname) : __dirname;

// Prefer IPv4 for outbound connections.
//
// Node's default DNS order is "verbatim", so it tries the IPv6 records first.
// When IPv6 is blackholed (observed: opensea.io returned UND_ERR_CONNECT_TIMEOUT
// on 6 consecutive attempts while the same endpoint answered over IPv4 in
// 0.3s), undici's connect timeout can fire before the IPv4 fallback completes —
// the request fails with a transport error that looks like a dead host.
//
// IPv4-first removes the dead route from the path entirely. Measured on the
// affected host: 4/4 successes with ipv4first during a window where the default
// order failed 6/6. This is a process-wide default and affects every fetch.
try {
  require("dns").setDefaultResultOrder("ipv4first");
} catch {
  // Older Node without the API: there is no fallback, so a host whose IPv6
  // route is blackholed stays unreachable.
}

// Repo .env first. A .env in the CWD is read too, but WITHOUT `override`: an
// environment variable that was actually exported must win over a file, or a
// stray .env in whatever directory the CLI was launched from silently
// discards the operator's settings.
dotenv.config({ path: path.resolve(repoRoot, ".env") });
dotenv.config({ path: path.resolve(process.cwd(), ".env") });

import { createRunLogger } from "./logger";
import { runLoggerCli } from "./log-reader";
import { runConfirmCli } from "./confirm-cli";
import { runWalletCli } from "./wallet-cli";
import { recordInvocationEnd, recordInvocationStart } from "./invocation-log";
import { enableSwallowLogging, formatSwallowed } from "./swallow";
import { runDoctor } from "./doctor";
import { runUpdateCli } from "./update-cli";
import { walletStopCode } from "./wallet-gate";
import { createNoiseFilter, noiseNote } from "./gui/noise";
import { installSignalHandlers, crashNote } from "./signals";
import { stopTrackedSpinners } from "./spinner";
import { finishActiveRunLog } from "./logger";
import { runRevealScanCli } from "./reveal-scan-cli";
import { runSnipeCli } from "./snipe-cli";
import { runScanCli } from "./scan-cli";
import { runChallengeCli } from "./challenge-mint";
import { runHotCli } from "./hot-cli";
import { runTokenHotCli } from "./token-hot";
import { runTokenBuyCli } from "./token-buy";
import { runLpInspectCli } from "./lp-inspect";
import { runLpCreateCli } from "./lp-create";
import { runVolumeSweepCli } from "./volume-sweep";
import { runTokenApeCli } from "./token-ape";
import { runClassifyCli } from "./classify";
import { runMintsCli } from "./mints-cli";
import { runDropUriCli } from "./dropuri-cli";
import { runWizard, runFcfsBranchCli, runEligibilityCheck } from "./wizard";
import { runScatterBranchCli } from "./scatter-mint";
import { askText, closePrompts } from "./prompt";
import { parseWhen, isValidWhen } from "./schedule";
import { parsePriceSpec, extractMaxPriceSpec } from "./price-protection";
import { parseTarget, resolveTarget } from "./target-resolver";
import { CHAINS } from "./chains";
import { buildLine, unknownOptionMessage } from "./build-identity";
import { WALLET_FILE_COMMANDS, WALLET_FILE_VERBS, isWalletFileCommand, isWalletFileInvocation } from "./wallet-verbs";
import { finish, makeOutputSynchronous } from "./output";
import { WINDOW_LIST } from "./windows";

// Derived from the chain table so the help text can never advertise a chain the
// tool cannot serve (it previously listed polygon/arbitrum/optimism).
const SUPPORTED_CHAINS = CHAINS.map((c) => c.key).join(" | ");


const HELP = `\nNFT Mint Sniper\n\n  Mints public SeaDrop stages AND FCFS/allowlist/OVR stages, plus any\n  contract with a discoverable mint function (ERC721/ERC1155, Manifold,\n  Zora, Scatter, or a bespoke mint).\n  Public mints need no OpenSea account; FCFS stages fetch a signed\n  payload from OpenSea (free API key, auto-managed).\n\nUsage\n  npm start                          run the interactive wizard\n  npm start -- --fcfs <target>       run the FCFS/allowlist/OVR branch directly\n  npm start -- --scatter <target>    mint a Scatter.art collection: prints every phase (status, caps, eligibility)
                                     then mints from the one you pick with --phase <n|name> (never chosen for you;
                                     without it, a headless run reports and stops)\n  npm start -- --eligibility <ca>   poll eligibility + gas for a contract (no mint)\n  npm start -- --doctor             health report: keys, wallets, sessions, RPC per chain\n  npm start -- --update             pull the newest code and rebuild the CLI and the window\n                                     (--check reports whether you are behind; nothing is pulled)\n  npm start -- --hot --window 15m  rank contracts by distinct minters, then target one or several (--target 1,3 or all)
                                --chain bnb,ethereum scans several chains (or repeat --chain)
                                --wallets 1,2 --rbf picks senders and bumps a stalled mint
  npm start -- --tokens-hot [--window 15m]   rank ERC-20s, load wallet, pick target(s), show dossier, then buy
                                 --no-buy keeps it read-only; --target/--wallets/--yes for headless
  npm start -- --tokens-ape [--window 15m]   alias of the interactive hot-ERC-20 rank -> dossier -> buy flow
  npm start -- --token-buy <erc20> --amount <eth> --chain <key>   swap: OpenSea's route, or a verified on-chain V2/V3 pool
                                 when OpenSea is unsupported or has no route for the token
                                 --wait snipes the first usable pool; --mcap <usd> fires when the
                                 market cap rises to <usd> (5% lag tolerated, no deadline)
  npm start -- --lp-inspect <pool|token> --chain <key>   pool depth, fees, IL, break-even turnover (token CA auto-finds its pools)
  npm start -- --lp-create <erc20> --chain <key> --pool-type v2|v3|v4 --amount0 <n> --dry-run
                                 create the first pool (--initial-price; v4 --tick-spacing/--fee)
  npm start -- --lp-supply <erc20> --chain <key> --pool-type v2|v3|v4 --amount0 <n> --dry-run
                                 supply liquidity to an existing verified pool (v4 discovers PoolKey)
  npm start -- --volume-sweep --chain <key>     rank high-volume ERC-20s with thin liquidity vs mcap
  npm start -- --classify <ca> --chain <key>        report ERC-20/BEP-20 vs NFT ERC tags and routing
  npm start -- --mints <contract>   report all mint selectors; target several serially (--quantity, --at, --when-open, --watch-phase; gated selectors schedule inline)\n  npm start -- --snipe [target]      rarity + listing prices, then ask which to buy\n  npm start -- --drop-uri [--blocks n]  read SeaDrop DropURIUpdated event history\n  npm start -- --logger [file]      read a run log as a digest (newest, or - for stdin)
  npm start -- --gui                 the desktop window: every action as a form, streamed output
                                     (falls back to --menu when there is no window to open)
  npm start -- --menu                the same actions as a numbered shell menu; no display needed
  npm start -- --auth-scan <url>     can a headless run finish on this site? (third-party auth gates)\n  npm start -- --challenge <url>     drops that gate minting behind a puzzle: ask, decode, answer,\n                                     then mint(price, expiry, signature) with the signed voucher\n                                     (--count, --chain, --mints, --dry-run, --force, --wallets)
  npm start -- --confirm <tx…>      ask the chain whether a transaction landed
  npm start -- --confirm --last     … using the newest run log's transactions\n  npm start -- wallet <cmd>        status | encrypt | decrypt the wallet file
  npm start -- --wallet <cmd>      same, dashed\n  npm start -- --version             which build this is, and where it is running from\n  npm start -- --help                show this message\n\nTarget\n  An OpenSea / Scatter / Zora / Manifold link, a collection slug, or a contract\n  address. Chain aliases work: "0xabc… on base", "slug on arc", "slug eth".\n\nOptions\n  --at <time>           ISO 8601, unix seconds/ms, "in 5m", "30s", or "HH:MM"\n                        (HH:MM is read in this machine's local timezone)\n  --when-open           poll the chain and fire the moment the stage opens
                        (for --mints: the selector must simulate clean AND the
                        site, if one is attached, must report accepting with
                        supply left; --open-timeout <ms> bounds the wait)\n  --rbf                 enable replace-by-fee: re-sign at a higher tip if the\n                        mint has no receipt after 2.5s (asked if omitted)\n  --max-price <price>   max total price in ETH, "free", "0.05/unit", "0.05total",\n                        or "any" (no cap)\n  --wallets <spec>      all | N | 1,3,4  (1-based; an invalid spec is refused)\n  --chain <key>         ${SUPPORTED_CHAINS}\n  --mode <nft|token>    operation domain asked after chain in the wizard (default: ask)\n  --rpc <url>           repeatable endpoint override for the wizard's token branch\n  --quantity <n>        NFTs per wallet (default 1)\n  --token-id <n>        hold the fire until the minted supply puts the mint on\n                        this token id (a POSITION target; needs the id -> artwork\n                        mapping from --reveal-scan)\n  --site-auth         probe a custom mint site for a SIWE login / allowlist proof\n                        (asked interactively if omitted)\n  --site <url>       custom site URL when the target is a bare contract\n  --site-browser     fallback: drive an injected wallet in headless Chrome\n                        (needs an installed Chrome/Chromium; never downloads)\n  --proof <hex,...>   merkle proof for --mints (bytes32 values, never fabricated)\n  --signature <hex>   mint signature for --mints and the wizard's selector path\n  --mint-fn <sig>    --mints: target this exact function, e.g. "mint(string)";\n                        its declared inputs become the positional arguments\n  --args-json <json> --mints: those arguments as a JSON array, or an object\n                        keyed by parameter name; maxTotal/value sets a ceiling\n  --select <n>       --mints: pick selector n from the report without answering\n                        the prompt (0 = every usable selector)\n  --watch-phase <n>  wait for phase() to reach n (wizard selector path / --mints)\n  --at-grace <ms>    retry window for a scheduled mint (default 120000)
  --slippage-bps <n> max swap slippage for --token-buy (default 50 = 0.5%)
  --min-out <raw>    minimum token base units for --token-buy (checked against calldata)
  --dry-run          simulate --token-buy and print the quote without signing
  --wait             --token-buy: do not buy now — fire the moment a usable pool
                     exists (reserves on both sides, or a reserve in USD on OpenSea)
  --mcap <usd>       --token-buy: fire when the market cap rises to <usd>; up to 5%
                     above it still fires (feed lag), above that it keeps watching.
                     Needs an OpenSea key (market cap is OpenSea's circulating
                     stats.market_cap_usd, FDV said out loud when that is all there is).
                     No deadline: Ctrl-C, or Stop in the window, ends the wait.
  --debug            at exit, print the errors the run swallowed (reverted
                     getters, refused endpoints) — diagnostics only, no signing
  --allow-gated      schedule even when the site's own bundle shows a third-party
                     sign-in (X/Discord/Google) or human challenge on the mint path
  --min-profit-usd <n> / --min-roi <pct> / --max-price-impact <pct>
                     pre-buy profit gate (quote totals + price impact)
  --min-liquidity-usd <n> / --min-volume-usd <n> / --require-verified
                     liquidity, 1h volume and OpenSea verification gates
  --max-candle-drop <pct>  refuse if the last 1m candle dropped more than this
  --auto-sell        after the buy receipt, swap the received tokens back to native
                     (--target-roi <pct> / --allow-loss; opt-in only)\n  --lp-inspect <pool|token> --chain <key>   v2/v3 pool depth, fees, IL and break-even turnover\n                     (a token CA discovers its pools via verified factories; --window <${WINDOW_LIST}>,\n                      --position-usd <n>, --price-move <pct>, --scan-blocks <n>, --top <1..10>)
  --lp-create <erc20> --chain <key>   seed the first v2/v3/v4 pool for an LP-less token
                     (--pool-type / --version v2|v3|v4, --initial-price <n>, --amount0/--amount1,
                      --fee <pct>, --tick-spacing for v4, --dex, --factory/--npm/--router
                      for unverified chains, --dry-run, --yes, --rbf)
  --lp-supply <erc20> --chain <key>   supply liquidity to an existing v2/v3/v4 pool
                     (--pool-type v2|v3|v4, --amount0/--amount1, --pool <addr> for v2/v3,
                      --pool-id <bytes32> for v4, --fee, --tick-lower/--tick-upper, --dry-run, --yes)
                     V2 only: --fund-from-gas --fund-native <n> [--gas-reserve <n> --quote-from <addr>]
                      buys both sides from native gas (refuses unless both legs have verified routes;
                      --allow-target-pool-buy / --allow-quote-disagreement are explicit opt-ins)
  --volume-sweep      read-only: high 5m/1h/4h/24h volume with liquidity <= 10-20% of mcap
                      (--source auto|opensea|onchain, --native-usd <n>, --max-liquidity-mcap-pct 20,
                       --min-volume-mcap-pct 10, --all-windows, --min-volume-usd,
                       --tokens <addr,...>, --top 15)
  --tokens-hot / --tokens-ape   interactive: rank hot ERC-20s, load wallet + ask choice,
                      show OHLCV/OpenSea/on-chain dossier, ask amount in chain gas token,
                      dry-run then buy (--window, --chain, --top, --max-price-impact,
                      --no-enrich, --no-buy, --target, --wallets, --rbf, --yes)
  --classify <ca> --chain <key>   read-only: ERC-20 / Base B20 / BEP-20 (BNB informal B20) vs ERC-721 /
                       ERC-1155 / ERC-5679, EOA, proxy, callable scripts + routing
  --selectors <ca> --chain <key>  read-only: report ALL function selectors on a contract
                       (dispatch-table scan + ABI names; alias --all-selectors)
  --abi-file <path> | --abi-url <url>  supply an ABI for an unverified contract
  --abi-contract <name>  which contract to take from a multi-contract ABI payload

  A target may also be given positionally (npm start -- <target>) when it is not
  passed to --fcfs.

Examples
  npm start -- --fcfs de-bots
  npm start -- --fcfs de-bots --at "in 5m" --max-price 0.01
  npm start -- --eligibility 0x8d80efb61341e4b8459fbb52b213d5c25a1af179
  npm start -- --fcfs 0xabc… on base --quantity 3 --wallets all

Everything not passed as a flag is asked interactively: keys, chain, quantity,
NFT link, RPC, gas, timing and replace-by-fee. Optional defaults can be set in .env.
`;

interface CliFlags {
  fcfs: string | null;
  scatter: string | null;
  eligibility: string | null;
  at: string | null;
  whenOpen: boolean;
  /** true when --rbf was passed; null means "ask interactively". */
  rbf: boolean | null;
  maxPrice: string | null;
  /** true when --yes was passed: never stop to ask, take the first usable option. */
  yes: boolean;
  /** --phase: which Scatter phase to mint from (a number from the report, or a name). */
  phase: string | null;
  wallets: string | null;
  chain: string | null;
  quantity: number | null;
  tokenId: number | null;
  /** Probe a custom site's wallet login / allowlist proof without asking. */
  siteAuth: boolean;
  /** Explicit site URL when the target is a bare contract. */
  site: string | null;
  /** Drive an injected wallet in headless Chrome when site-auth cannot help. */
  siteBrowser: boolean;
  proof: string | null;
  signature: string | null;
  watchPhase: number | null;
  atGraceMs: number;
  /** Operation domain at wizard step 2b (nft | token); asked when omitted. */
  mode: "nft" | "token" | null;
  /** Report all function selectors on a contract (read-only). */
  selectors: boolean;
  /** Path to a local site-plan descriptor JSON. */
  sitePlan: string | null;
  rpc: string[];
  rest: string[];
}

function parseFlags(argv: string[]): CliFlags {
  const out: CliFlags = {
    fcfs: null,
    scatter: null,
    eligibility: null,
    at: null,
    whenOpen: false,
    rbf: null,
    maxPrice: null,
    yes: false,
    phase: null,
    wallets: null,
    chain: null,
    quantity: null,
    tokenId: null,
    siteAuth: false,
    site: null,
    siteBrowser: false,
    proof: null, signature: null, watchPhase: null, atGraceMs: 120_000,
    mode: null, selectors: false, sitePlan: null, rpc: [],
    rest: [],
  };

  /** Read the value that must follow a value-taking flag.
   *  Previously a trailing flag read `undefined` and became null, so
   *  `minter --eligibility` silently started the interactive wizard instead of
   *  reporting the missing argument. */
  const value = (flag: string, raw: string | undefined): string => {
    if (raw === undefined || raw === "") throw new Error(`${flag} requires a value.`);
    // A value that is itself a flag means the argument was missing. Consuming
    // the next flag as a value silently set e.g. chain to "--quantity".
    if (raw.startsWith("-") && raw.length > 1) {
      throw new Error(`${flag} requires a value (got "${raw}").`);
    }
    return raw;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fcfs") out.fcfs = value(a, argv[++i]);
    else if (a === "--scatter") out.scatter = value(a, argv[++i]);
    else if (a === "--eligibility") out.eligibility = value(a, argv[++i]);
    else if (a === "--at") out.at = value(a, argv[++i]);
    else if (a === "--when-open" || a === "--open") out.whenOpen = true;
    else if (a === "--mode") {
      const m = value(a, argv[++i]).toLowerCase();
      if (m !== "nft" && m !== "token") throw new Error("--mode must be nft or token.");
      out.mode = m;
    }
    else if (a === "--selectors" || a === "--all-selectors") out.selectors = true;
    else if (a === "--site-plan") out.sitePlan = value(a, argv[++i]);
    else if (a === "--rpc") out.rpc.push(value(a, argv[++i]));
    else if (a === "--rbf") out.rbf = true;
    else if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--phase") out.phase = value(a, argv[++i]);
    else if (a.startsWith("--phase=")) out.phase = value("--phase", a.split("=").slice(1).join("="));
    else if (a === "--site-auth") out.siteAuth = true;
    else if (a === "--site") out.site = value(a, argv[++i]);
    else if (a === "--site-browser") out.siteBrowser = true;
    else if (a === "--proof") out.proof = value(a, argv[++i]);
    else if (a === "--signature") out.signature = value(a, argv[++i]);
    else if (a === "--watch-phase") {
      const n = Number(value(a, argv[++i]));
      if (!Number.isInteger(n) || n < 0) throw new Error("--watch-phase must be a non-negative integer.");
      out.watchPhase = n;
    } else if (a === "--at-grace") {
      const ms = Number(value(a, argv[++i]));
      if (!Number.isFinite(ms) || ms < 0) throw new Error("--at-grace must be non-negative ms.");
      out.atGraceMs = ms;
    }
    else if (a === "--max-price" || a === "--maxprice" || a === "-p") out.maxPrice = value(a, argv[++i]);
    else if (a.startsWith("--max-price=") || a.startsWith("--maxprice=")) {
      out.maxPrice = value("--max-price", a.split("=").slice(1).join("="));
    } else if (a === "--wallets" || a === "-w") out.wallets = value(a, argv[++i]);
    else if (a === "--chain") out.chain = value(a, argv[++i]);
    else if (a === "--token-id") {
      // Same treatment as --quantity: refuse rather than silently ignore. The
      // old `Number(x) || null` turned 0 into "no target" and "abc" into "no
      // target", so a typo quietly cost the positional snipe.
      const raw = value(a, argv[++i]);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`${a} must be a positive integer, got "${raw}".`);
      }
      out.tokenId = n;
    }
    else if (a === "--quantity" || a === "-q") {
      const raw = value(a, argv[++i]);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`${a} must be a positive integer, got "${raw}".`);
      }
      out.quantity = n;
    } else if (a.startsWith("-") && a.length > 1) {
      // The wallet-file command is a bare word, not a flag. `--wallet` and
      // `--wallet-file` are the spellings people reach for, and a bare
      // "unknown option" sends them to --help without saying what to type.
      const near = a.toLowerCase().replace(/[^a-z]/g, "");
      if (near === "wallet" || near === "wallets" || near === "walletfile") {
        throw new Error(
          `"${a}" is not a flag. Use npm start -- wallet status | encrypt | decrypt ` +
            `(or --wallet ...). Dashed --wallets is the mint flag that selects which ` +
            `wallets to mint with (all | N | 1,3,4).`
        );
      }
      // An unrecognised flag used to fall into `rest` and become the mint
      // target, so a typo like `--typo` ran a snipe against a target named
      // "--typo". Refuse it instead.
      throw new Error(unknownOptionMessage(a));
    } else out.rest.push(a);
  }
  return out;
}

/** Validate the flags that can be checked without touching the network. */
function validateFlags(flags: CliFlags): string | null {
  if (flags.at && !isValidWhen(flags.at)) {
    return `--at "${flags.at}" is not a recognised time. Use ISO 8601, unix seconds/ms, "in 5m", "30s", or "HH:MM".`;
  }
  if (flags.maxPrice) {
    try {
      parsePriceSpec(flags.maxPrice);
    } catch (e: any) {
      return `--max-price "${flags.maxPrice}" is not a recognised price. Use an ETH amount, "free", or "any".`;
    }
  }
  if (flags.quantity != null && flags.quantity < 1) {
    return `--quantity must be at least 1.`;
  }
  return null;
}


/**
 * The same window, without Electron.
 *
 * `dist/gui/app/web.js` serves the identical renderer against the identical driver
 * over loopback HTTP: same rail, same form, same readouts, same runs. It exists for
 * machines that cannot install Electron, and it is the right fallback for every way
 * the engine can fail — a held install script, a proxy that eats the release
 * download, a container with no libgtk, an arch with no build. None of those are
 * reasons for a person to be told they cannot look at their own tool.
 *
 * Returns false when even that cannot start, so the caller can still fall back to
 * the shell menu.
 */
async function openBrowserWindow(): Promise<boolean> {
  try {
    const [web, browser] = await Promise.all([import("./gui/app/web"), import("./gui/app/browser")]);
    const gui = await web.startWebGui({ host: process.env.MINTER_GUI_WEB_HOST || "127.0.0.1" });
    console.log("");
    console.log(chalk.gray("  the same window, served locally (no Electron):"));
    console.log(`  ${gui.url}`);
    const found = process.env.MINTER_GUI_WEB_TAB === "1" ? null : browser.findAppBrowser();
    if (found) {
      try {
        browser.openAppWindow(gui.url, { browser: found, profileDir: browser.profileDir() });
        console.log(chalk.gray(`  opened as a window in ${found.name} — no tabs, no address bar.`));
      } catch (e: any) {
        console.log(chalk.gray(`  (could not open a browser window: ${e?.message ?? e}; paste the URL above)`));
      }
    }
    return true;
  } catch (e: any) {
    console.log(chalk.gray(`  (the browser window could not start either: ${e?.message ?? e})`));
    return false;
  }
}

/** Hold the process open while the browser window is in use; the server owns it. */
function waitForSignal(): Promise<void> {
  return new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  // Before the first byte of output: when stdout is a pipe (the window's driver,
  // `| tee`, any CI log) Node buffers writes, and a later `process.exit()` drops
  // whatever has not reached the pipe yet. This one call makes every existing
  // exit safe. See src/output.ts.
  makeOutputSynchronous();

  // Signals and crashes are handled before anything else can run: a run that is
  // stopped (Ctrl-C, the window's Stop, a dropped SSH session) must still write its
  // run log, and a crash must say what died instead of exiting 0 or printing a raw
  // Node stack. See src/signals.ts for why each of the three matters.
  installSignalHandlers({
    stopSpinner: stopTrackedSpinners,
    write: (text) => process.stderr.write(text),
  });
  process.on("unhandledRejection", (reason) => {
    finishActiveRunLog();
    process.stderr.write(crashNote("unhandled rejection", reason));
    finish(walletStopCode(1));
  });
  process.on("uncaughtException", (err) => {
    finishActiveRunLog();
    process.stderr.write(crashNote("uncaught exception", err));
    finish(walletStopCode(1));
  });

  // `--debug` is handled BEFORE dispatch and then removed from the argv: it is a
  // process-wide diagnostic switch, not a per-command flag, and every command
  // parses its own arguments. Errors the run swallows are recorded in a bounded
  // ring buffer (src/swallow.ts) and printed at exit — a report that says
  // "price: ?" and one that says "the getter reverted" look identical without it.
  if (args.includes("--debug")) {
    const at = args.indexOf("--debug");
    args.splice(at, 1);
    enableSwallowLogging(process.env.MINTER_DEBUG_SWALLOWS === "1");
    process.on("exit", () => {
      const dump = formatSwallowed();
      // Say "none" explicitly: an empty dump must not be confused with a dump
      // that failed to print.
      process.stderr.write(dump ? `\n${dump}\n` : `\nno errors were swallowed during this run (0 recorded)\n`);
    });
  }

  // Record the invocation BEFORE anything can fail. Runs that die early --
  // a wallet-file command, --doctor, or an abort at the passphrase prompt --
  // never reach the run logger, and without this they leave no trace at all.
  recordInvocationStart(args);
  process.on("exit", (code) => recordInvocationEnd(code));

  // Update runs alone, and first: it is about the code on this machine, not a
  // mint. Pulling and rebuilding in the middle of a run would replace the program
  // that is executing, so it takes the whole invocation for itself.
  if (args.includes("--update")) {
    try {
      // `repair: true` is this call site saying "you are the real updater": the pass it
      // switches on is the one that installs and rebuilds the machine underneath the
      // build, and only a real run should do that.
      const code = await runUpdateCli(args.filter((a) => a !== "--update"), { repair: true });
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ update failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // `--gui` opens the desktop window; `--menu` is the shell menu that does the
  // same thing without a display. Opt-in only, and they dispatch nothing else,
  // so every CLI path below is untouched.
  const wantsMenu = args.includes("--menu");
  if (args.includes("--gui") && !wantsMenu) {
    // Provision before anything else: dependencies, then a compiled CLI, then a
    // compiled window — whatever is missing or stale, once, out loud. Telling the
    // operator to go and run `npm install` and `npm run build:app` is a poor answer
    // to `--gui`, and on a fresh or stale checkout it is the only thing standing
    // between them and a window. MINTER_GUI_NO_PROVISION=1 leaves it all to whoever
    // manages the machine. This runs before the launch import on purpose: on a
    // partial build that import is exactly what would fail.
    try {
      const { ensureWindow } = await import("./gui/ensure");
      const { probeInstallPolicy } = await import("./gui/install-policy");
      const { spawnSync } = await import("node:child_process");
      ensureWindow({
        log: (line) => console.log(chalk.gray(line)),
        warn: (line) => console.error(chalk.yellow(line)),
        // Asked only when Electron's package is installed and its program is not —
        // the held-script state — because that is when the answer changes the plan.
        installPolicy: () =>
          probeInstallPolicy((argv, cwd) => {
            const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: "utf8", timeout: 20_000 });
            return { status: r.status, stdout: r.stdout ?? "", error: r.error };
          }, process.cwd()),
      });
    } catch (e: any) {
      console.error(chalk.gray(`  could not check the build: ${e?.message ?? e}`));
    }

    // dist/ can be partial (an interrupted build, a `build:app` without `build`).
    // Saying so beats a MODULE_NOT_FOUND stack from inside a lazy import.
    let launchModule: typeof import("./gui/launch");
    try {
      launchModule = await import("./gui/launch");
    } catch (e) {
      console.error(chalk.red("\n❌ the window's code is missing from dist/ — this is a partial build."));
      console.error(chalk.gray("   run: npm run build   then: npm start -- --gui\n"));
      process.exit(1);
    }
    const { planWindowLaunch, launchInputs } = launchModule;
    const plan = planWindowLaunch(launchInputs());
    if (plan.kind === "window") {
      const { spawn } = await import("node:child_process");
      if (plan.warn) console.log(chalk.yellow(`  ${plan.warn}`));
      // Which Electron, and where it came from: the first question anyone asks when
      // a window misbehaves on a machine someone else set up.
      const where = plan.source && plan.source !== "this project" ? ` from ${plan.source}` : "";
      if (plan.note) console.log(chalk.gray(`  ${plan.note}`));
      const version = plan.version ? ` (Electron ${plan.version}${where})` : "";
      console.log(chalk.gray(`  opening the minter window…${version}`));
      // The window owns the terminal until it closes; its exit code is ours.
      //
      // stderr is piped, not inherited, for one reason: Chromium logs every X11
      // atom it interns at ERROR level (`atom_cache.cc` — the drag-and-drop MIME
      // types it takes from xdg-desktop-portal), and inheriting stdio drops that
      // into the operator's shell as if it were ours. It is filtered by exact
      // shape on the way past; everything else — a missing library, a GPU
      // refusal, a crash — still prints. stdout is untouched.
      const noise = createNoiseFilter({ show: process.env.MINTER_GUI_STDERR === "all" });
      const startedAt = Date.now();
      let startFailed = false;
      const code = await new Promise<number>((resolve) => {
        const child = spawn(plan.binary, plan.args, { stdio: ["inherit", "inherit", "pipe"] });
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          for (const line of noise.push(chunk)) process.stderr.write(`${line}\n`);
        });
        child.on("error", (e: Error) => {
          startFailed = true;
          console.error(chalk.red(`\n❌ the window failed to start: ${e.message}\n`));
          resolve(1);
        });
        child.on("exit", (c) => {
          for (const line of noise.flush()) process.stderr.write(`${line}\n`);
          const note = noiseNote(noise.dropped, process.env.MINTER_GUI_STDERR === "all");
          if (note) console.log(chalk.gray(note));
          resolve(c ?? 0);
        });
      });
      if (code !== 0) {
        console.log(
          chalk.gray("\n  if that was a missing system library, `npm run setup:window` prints the install command")
        );
        // An engine that cannot execute its own program — a missing libgtk-3, the
        // wrong architecture, a truncated download — is not a crash to report and
        // walk away from. If the window never became a window (it failed to spawn,
        // or it died within a few seconds), open the same one without Electron.
        const neverOpened = startFailed || Date.now() - startedAt < 5000;
        if (neverOpened && (await openBrowserWindow())) {
          console.log(chalk.gray("  → the Electron repair is optional: that is the same window\n"));
          await waitForSignal();
          closePrompts();
          process.exit(0);
        }
        console.log("");
      }
      closePrompts();
      process.exit(code);
    }
    // Say why first: a fallback that arrives without a reason is a mystery, and the
    // reason is the whole content of the repair instructions below it.
    console.log("");
    console.log(chalk.yellow(`  ${plan.reason}`));
    console.log(chalk.gray(`  → ${plan.hint}`));

    // No engine: open the same window without it.
    //
    // The browser mode is the same renderer and the same driver behind HTTP — every
    // action, every readout, every run. Dropping straight to the shell menu because a
    // 100 MB binary did not download is a worse answer than the window the person
    // asked for, one launch path over.
    if (plan.browserFallback) {
      const opened = await openBrowserWindow();
      if (opened) {
        console.log(chalk.gray("  → the Electron repair is optional: that is the same window\n"));
        // The server holds the event loop; the window closes when this process stops.
        await waitForSignal();
        closePrompts();
        process.exit(0);
      }
    }
    // No window on this machine: give them the menu instead of a dead end. Both
    // faces read the same registry, so nothing is lost.
    if (plan.electronProbe) {
      // The claim above is only worth as much as its evidence: name every directory
      // that was tried and what was in it. This is what reconciles "--gui says no"
      // with "setup says yes" without another round trip.
      try {
        const { diagnoseElectron, electronProbeLines } = launchModule;
        for (const line of electronProbeLines(diagnoseElectron())) console.log(chalk.gray(`  ${line}`));
      } catch (e: any) {
        console.log(chalk.gray(`  (could not inspect the Electron paths: ${e?.message ?? e})`));
      }
    }
    console.log(chalk.gray("  falling back to the shell menu (--menu)\n"));
  }

  if (args.includes("--gui") || wantsMenu) {
    try {
      const { runGuiTui } = await import("./gui/tui");
      const code = await runGuiTui();
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ gui failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Wallet-file management runs alone, like --doctor: it is a file operation,
  // not a mint mode, and combining it with a mint would either be ignored or
  // rewrite the keys a run is about to use. Dispatched before the generic
  // --help check so `wallets --help` describes the subcommand.
  const walletInvocation = isWalletFileInvocation(args);
  if (walletInvocation.handled) {
    try {
      const verb = walletInvocation.verb;
      // The bare form arrives as ["decrypt", …]; the wallet CLI wants the verb in
      // its own argv. A stray --wallets on a file command is the mint flag, so it is
      // dropped with a word rather than silently ignored.
      const rest = isWalletFileCommand(args[0])
        ? args.slice(1)
        : WALLET_FILE_VERBS.has(args[0].trim().toLowerCase())
          ? [args[0].trim().toLowerCase(), ...args.slice(1)]
          : args.slice(1);
      const cleaned: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === "--wallets" || a === "-w") {
          if (rest[i + 1] && !rest[i + 1].startsWith("--")) i++;
          console.log(
            chalk.gray(
              `  --wallets selects which wallets a mint uses; \`wallet ${verb ?? "<cmd>"}\` works on the file itself, so it is not needed here.`
            )
          );
          continue;
        }
        cleaned.push(a);
      }
      const code = await runWalletCli(cleaned);
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ wallets failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Confirm re-asks the chain about transactions that were already sent. It
  // runs alone and BEFORE the generic --help check (like `wallet <cmd>`) so
  // `--confirm --help` describes the subcommand rather than the whole CLI, and
  // so a positional hash is never parsed as a mint target.
  if (args.includes("--confirm")) {
    try {
      const code = await runConfirmCli(args.filter((a) => a !== "--confirm"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      // Every other subcommand prints a clean message here; an unprotected
      // throw was an unhandled rejection with a raw stack.
      console.error(chalk.red(`\n❌ confirm failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Which build is speaking. One line, answerable before anything else runs — the
  // question behind `minter --update` printing "unknown option" on a machine with
  // an older install on PATH.
  if (args.includes("--version") || args.includes("-v")) {
    console.log(buildLine());
    return;
  }

  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return;
  }

  // Log reader runs alone, like --doctor: it reads a finished run rather than
  // starting one, and a trailing file argument would otherwise be parsed as a
  // mint target.
  if (args.includes("--logger")) {
    try {
      const code = await runLoggerCli(args.filter((a) => a !== "--logger"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ logger failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Third-party auth gate scan runs alone: read-only, answers "can a headless
  // run finish here at all". Useful before attaching a site to --mints.
  if (args.includes("--auth-scan")) {
    try {
      const { runAuthScanCli } = await import("./auth-scan");
      const code = await runAuthScanCli(args.filter((a) => a !== "--auth-scan"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ auth-scan failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // A challenge-gated drop: the site hands out a puzzle and a signed voucher.
  // Runs alone — it is its own mint mode, and its answer expires in minutes.
  if (args.includes("--challenge")) {
    try {
      const code = await runChallengeCli(args);
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ challenge mint failed: ${e?.message ?? e}\n`));
      closePrompts();
      process.exit(walletStopCode(1));
    }
  }

  // Site scan runs alone: read-only reconnaissance, not a mint mode.
  if (args.includes("--scan")) {
    try {
      const code = await runScanCli(args.filter((a) => a !== "--scan"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ scan failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Full selector report runs alone: read-only, no wallet key needed.
  if (args.includes("--selectors") || args.includes("--all-selectors")) {
    try {
      const { runSelectorCli } = await import("./selector-inspect");
      const code = await runSelectorCli(
        args.filter((a) => a !== "--selectors" && a !== "--all-selectors")
      );
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ selectors failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Descriptor-driven site mint plan runs alone (dry-run first unless --yes).
  if (args.includes("--site-plan")) {
    try {
      const { runSitePlanCli } = await import("./site-plan");
      const code = await runSitePlanCli(args.filter((a) => a !== "--site-plan"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ site-plan failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Hot scanner runs alone: it ranks contracts by mint activity, then optionally
  // targets one. It is not a mint mode until the user explicitly picks a target.
  if (args.includes("--hot")) {
    try {
      const code = await runHotCli(args.filter((a) => a !== "--hot"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ hot failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // On-chain fungible-token discovery (read-only) and OpenSea swap buy.
  if (args.includes("--tokens-hot")) {
    try {
      const code = await runTokenHotCli(args.filter((a) => a !== "--tokens-hot"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ tokens-hot failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }
  if (args.includes("--token-buy")) {
    try {
      const code = await runTokenBuyCli(args.filter((a) => a !== "--token-buy"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ token-buy failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // LP pool inspector runs alone: read-only v2/v3 pool screen, never signs.
  if (args.includes("--lp-inspect")) {
    try {
      const code = await runLpInspectCli(args.filter((a) => a !== "--lp-inspect"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ lp-inspect failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Contract standard classifier runs alone: read-only tags + routing.
  if (args.includes("--classify")) {
    try {
      const code = await runClassifyCli(args.filter((a) => a !== "--classify"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ classify failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Interactive hot-ERC-20 ape flow runs alone: read-only until confirmed.
  if (args.includes("--tokens-ape")) {
    try {
      const code = await runTokenApeCli(args.filter((a) => a !== "--tokens-ape"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ tokens-ape failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Thin-liquidity / high-volume sweep runs alone: read-only screen.
  if (args.includes("--volume-sweep")) {
    try {
      const code = await runVolumeSweepCli(args.filter((a) => a !== "--volume-sweep"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ volume-sweep failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Supply liquidity to an existing verified pool (v2/v3/v4).
  if (args.includes("--lp-supply")) {
    try {
      const code = await runLpCreateCli(["--supply", ...args.filter((a) => a !== "--lp-supply")]);
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ lp-supply failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // First-pool creator runs alone: explicit price + receipt-gated sequence.
  if (args.includes("--lp-create")) {
    try {
      const code = await runLpCreateCli(args.filter((a) => a !== "--lp-create"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ lp-create failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Mint-selector inspector runs alone: enumerate every mint function, then
  // optionally target several of them serially.
  if (args.includes("--mints")) {
    try {
      const code = await runMintsCli(args.filter((a) => a !== "--mints"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ mints failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // DropURIUpdated runs alone: a read-only event scan, not a mint mode.
  if (args.includes("--drop-uri")) {
    try {
      const code = await runDropUriCli(args.filter((a) => a !== "--drop-uri"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ drop-uri failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // --snipe is the ONLY spend path in this branch. It owns wallet loading,
  // gas estimation, balance checks, id targeting and confirmation.
  if (args.includes("--snipe") || args.includes("--buy")) {
    try {
      const code = await runSnipeCli(args.filter((a) => a !== "--snipe"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ snipe failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Reveal scan runs alone: read-only reconnaissance, not a mint mode.
  if (args.includes("--reveal-scan")) {
    try {
      const code = await runRevealScanCli(args.filter((a) => a !== "--reveal-scan"));
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ reveal-scan failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  // Doctor runs alone: it is a read-only health report, not a mint mode, so
  // combining it with --fcfs or --eligibility would either be ignored or would
  // run a mint after printing a report the user may not have read.
  if (args.includes("--doctor")) {
    try {
      const code = await runDoctor();
      closePrompts();
      process.exit(code);
    } catch (e: any) {
      console.error(chalk.red(`\n❌ doctor failed: ${e?.message ?? e}\n`));
      closePrompts();
      // The window offers the passphrase when the code says the run stopped there.
      process.exit(walletStopCode(1));
    }
  }

  let flags: CliFlags;
  try {
    flags = parseFlags(args);
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e.message}\n`));
    process.exit(walletStopCode(1));
  }

  const err = validateFlags(flags);
  if (err) {
    console.error(chalk.red(`\n❌ ${err}\n`));
    process.exit(1);
  }

  // `--wallets encrypt` is a mistyped wallet-file command, not a wallet
  // selection: the two share a word and the dashed form is the older one, so
  // this is the most common mistake the CLI sees. Say what each one is.
  const walletFileCmd = (flags.wallets || "").trim().toLowerCase();
  if (WALLET_FILE_COMMANDS.has(walletFileCmd)) {
    console.error(
      chalk.red(`\n❌ --wallets selects WHICH wallets to mint with (all | N | 1,3,4) — it is not a file operation.`)
    );
    console.error(chalk.gray(`   To manage the wallet file, run:  npm start -- wallet ${walletFileCmd}\n`));
    process.exit(1);
  }

  // A target can be given positionally or after --fcfs. Prefer the flag.
  // A positional target is the FCFS target only when no other platform flag
  // claimed the run. Falling back to `rest` while --scatter was given ran the
  // OpenSea FCFS branch against the positional and exited before Scatter ran.
  const fcfsTarget =
    flags.fcfs ?? (!flags.scatter && flags.rest.length > 0 ? flags.rest.join(" ") : null);

  // ── FCFS branch ──────────────────────────────────────────────────────────
  if (fcfsTarget) {
    const log = createRunLogger({ mode: "fcfs", label: fcfsTarget });
    log.field("target", fcfsTarget);
    log.field("chain_env", process.env.CHAIN || "<unset>");
    log.field("api_key_set", !!(process.env.OPENSEA_API_KEY));
    log.field("rpc_env", process.env[`RPC_URL_${(process.env.CHAIN || "base").toUpperCase()}`] || "<unset>");
    if (flags.at) log.field("scheduled_at", String(parseWhen(flags.at)));
    if (flags.maxPrice) log.field("max_price", flags.maxPrice);
    if (flags.wallets) log.field("wallets", flags.wallets);
    if (flags.quantity != null) log.field("quantity", flags.quantity);

    try {
      log.info("Calling runFcfsBranchCli...");
      await runFcfsBranchCli(log, fcfsTarget, {
        at: flags.at,
        whenOpen: flags.whenOpen,
        rbf: flags.rbf,
        maxPrice: flags.maxPrice,
        wallets: flags.wallets,
        chain: flags.chain,
        quantity: flags.quantity,
        tokenId: flags.tokenId ?? null,
      } as any);
      log.info("FCFS branch completed successfully");
      log.end();
      closePrompts();
      process.exit(0);
    } catch (e: any) {
      log.dumpError(e);
      log.end();
      closePrompts();
      console.error(chalk.red(`\n❌ ${e.message}\n`));
      process.exit(walletStopCode(1));
    }
  }

  // ── Scatter branch ───────────────────────────────────────────────────────
  // Scatter's mint entrypoint is bespoke, so the OpenSea drops path cannot see
  // it; the Scatter API builds the transaction instead.
  if (flags.scatter) {
    const log = createRunLogger({ mode: "scatter", label: flags.scatter });
    log.field("target", flags.scatter);
    log.field("chain_env", process.env.CHAIN || "<unset>");
    if (flags.chain) log.field("chain_flag", flags.chain);
    if (flags.wallets) log.field("wallets", flags.wallets);
    if (flags.quantity != null) log.field("quantity", flags.quantity);
    try {
      log.info("Calling runScatterBranchCli...");
      await runScatterBranchCli(log, flags.scatter, {
        wallets: flags.wallets,
        chain: flags.chain,
        quantity: flags.quantity,
        rbf: flags.rbf,
        phase: flags.phase,
        yes: flags.yes,
        maxPrice: flags.maxPrice,
        at: flags.at,
        whenOpen: flags.whenOpen,
      });
      log.info("Scatter branch completed successfully");
      log.end();
      closePrompts();
      process.exit(0);
    } catch (e: any) {
      log.dumpError(e);
      log.end();
      closePrompts();
      console.error(chalk.red(`\n❌ ${e.message}\n`));
      process.exit(walletStopCode(1));
    }
  }

  // ── Eligibility check ────────────────────────────────────────────────────
  if (flags.eligibility) {
    const targetArg = flags.eligibility;
    const log = createRunLogger({ mode: "eligibility", label: targetArg });
    log.field("target", targetArg);
    log.field("chain_env", process.env.CHAIN || "<unset>");
    log.field("api_key_set", !!(process.env.OPENSEA_API_KEY));
    try {
      log.info("Calling runEligibilityCheck...");
      await runEligibilityCheck(log, targetArg, { chain: flags.chain });
      log.info("Eligibility check completed");
      log.end();
      closePrompts();
      process.exit(0);
    } catch (e: any) {
      log.dumpError(e, { phase: "runEligibilityCheck", target: targetArg });
      log.end();
      closePrompts();
      console.error(chalk.red(`\n❌ ${e.message}\n`));
      process.exit(walletStopCode(1));
    }
  }

  // ── Interactive wizard (default) ─────────────────────────────────────────
  const log = createRunLogger({ mode: "wizard", label: "interactive" });
  log.field("chain_env", process.env.CHAIN || "<unset>");
  log.field("api_key_set", !!(process.env.OPENSEA_API_KEY));
  log.field("rpc_env", process.env[`RPC_URL_${(process.env.CHAIN || "base").toUpperCase()}`] || "<unset>");
  if (flags.at) log.field("scheduled_at", String(parseWhen(flags.at)));
  if (flags.maxPrice) log.field("max_price", flags.maxPrice);
  log.info("Starting interactive wizard");
  try {
    await runWizard(log, {
      at: flags.at,
      whenOpen: flags.whenOpen,
      rbf: flags.rbf,
      maxPrice: flags.maxPrice,
      wallets: flags.wallets,
      chain: flags.chain,
      quantity: flags.quantity,
      tokenId: flags.tokenId ?? null,
      siteAuth: flags.siteAuth,
      site: flags.site ?? undefined,
      siteBrowser: flags.siteBrowser,
      proof: flags.proof,
      signature: flags.signature,
      watchPhase: flags.watchPhase,
      atGraceMs: flags.atGraceMs,
      mode: flags.mode ?? undefined,
      rpc: flags.rpc,
      target: flags.rest.length > 0 ? flags.rest.join(" ") : null,
    });
    log.info("Wizard completed successfully");
    log.end();
    closePrompts();
    process.exit(0);
  } catch (e: any) {
    log.dumpError(e);
    log.end();
    closePrompts();
    console.error(chalk.red(`\n❌ ${e.message}\n`));
    // A throw is still allowed to be the wallet gate: the key loaders mark the
    // latch when the file is encrypted and this process holds no passphrase, so
    // the window offers the passphrase rather than reporting a bare failure.
    process.exit(walletStopCode(1));
  }
}

void main();
