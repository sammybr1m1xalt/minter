// `--snipe` — standalone buy path. Everything that can spend money lives here.
// `--reveal-scan` only reports; it never loads a wallet, estimates gas or sends.
import chalk from "chalk";
import { fetchBestListing, executeListingBuy, executeBatchListingBuy, type ListingSummary } from "./buy-listings";
import { runRarity, type RarityCapture } from "./reveal-scan-cli";
import {
  loadEnvKeys, promptWalletPassphrase, refuseLockedWallet, selectFromLoaded, walletFileLocked,
} from "./wizard";
import { walletStopCode } from "./wallet-gate";
import { askText, askYesNo, closePrompts, promptsAvailable } from "./prompt";
import { noTargetLine, windowDriven } from "./gui-driven";
import { resolveChain, chainKeyFromId } from "./chains";
import { resolveRpcsForChain } from "./rpc-resolver";
import { normalizeIpfsLink } from "./reveal-scan-cli";
import { scrapeOne, scrapeMany, printTargetedScrape, resolveListingContext } from "./snipe-target";
import { swallow } from "./swallow";
import { noStatedChain, statedChain } from "./chain-choice";

interface SnipeArgs {
  target: string | null;
  tokenId: string | null;
  tokenIds: string[];
  count: number | null;
  slug: string | null;
  wallets: string | null;
  chainKey: string;
  chainExplicit: boolean;
  rpcs: string[];
  gateway: string | null;
  ipfsLink: string | null;
  rarity: boolean;
  limit: number | null;
  top: number;
  yes: boolean;
  blocks: number;
  deep: boolean;
}

/** What an interactive batch prompt answer means. Pure so it can be tested. */
export type BatchPromptSelection =
  | { kind: "cancel" }
  | { kind: "all" }
  | { kind: "count"; n: number }
  | { kind: "ids"; ids: string[] }
  | { kind: "error"; message: string };

export function parseBatchPromptAnswer(answer: string, listedIds: string[]): BatchPromptSelection {
  const a = String(answer ?? "").trim();
  if (!a || /^0+$/.test(a)) return { kind: "cancel" };
  if (/^(?:all|\*)$/i.test(a)) return { kind: "all" };
  const example = listedIds.slice(0, 2).join(",");
  if (/^\d+$/.test(a)) {
    const n = Number(a);
    // A small integer is the historic "how many" answer; a larger one that
    // matches a probed id is that id. The prompt prints ids, so both are sane.
    if (n >= 1 && n <= listedIds.length) return { kind: "count", n };
    if (listedIds.includes(a)) return { kind: "ids", ids: [a] };
    return {
      kind: "error",
      message: `Enter 1-${listedIds.length} for a count, a listed id, "all", or 0 to cancel.`,
    };
  }
  if (/^\d+(?:\s*,\s*\d+)*$/.test(a)) {
    const ids = [...new Set(a.split(",").map((s) => s.trim()))];
    const unknown = ids.filter((id) => !listedIds.includes(id));
    if (unknown.length) {
      return { kind: "error", message: `Not listed or not probed: ${unknown.join(", ")}` };
    }
    return { kind: "ids", ids };
  }
  return {
    kind: "error",
    message: `Enter a count (1-${listedIds.length}), ids like ${example}, "all", or 0 to cancel.`,
  };
}

export function parseArgs(args: string[]): SnipeArgs {
  const out: SnipeArgs = {
    target: null, tokenId: null, tokenIds: [], count: null, slug: null, wallets: null,
    // "" = nothing stated yet. `--chain`, else CHAIN in .env (applied below).
    chainKey: "", chainExplicit: false, rpcs: [],
    gateway: null, ipfsLink: null, rarity: false, limit: 20, top: 20, yes: false, blocks: 2000, deep: true,
  };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--token-id") {
      const raw = args[++i] ?? "";
      out.tokenIds.push(...raw.split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x)));
    } else if (a === "--buy") {
      // `--buy N` is shorthand for `--token-id N`, but it must NOT consume a
      // following flag: `--buy --chain bnb 123` used to swallow `--chain`,
      // leaving the balance check aimed at Ethereum.
      const next = args[i + 1];
      if (next && /^\d+(,\d+)*$/.test(next)) {
        out.tokenIds.push(...next.split(",").map((x) => x.trim()));
        i++;
      }
    } else if (a.startsWith("--token-id=")) {
      out.tokenIds.push(...a.slice(11).split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x)));
    } else if (a === "--count") out.count = Number(args[++i] ?? 0) || null;
    else if (a === "--slug") out.slug = args[++i] ?? null;
    else if (a === "--wallets" || a === "-w") out.wallets = args[++i] ?? null;
    else if (a === "--chain") { out.chainKey = args[++i] ?? ""; out.chainExplicit = true; }
    else if (a === "--rpc") out.rpcs.push(args[++i] ?? "");
    else if (a === "--gateway") out.gateway = args[++i] ?? null;
    else if (a === "--ipfs") out.ipfsLink = args[++i] ?? null;
    else if (a === "--rarity") out.rarity = true;
    else if (a === "--limit") out.limit = Number(args[++i] ?? 20) || 20;
    else if (a === "--top") out.top = Number(args[++i] ?? 20) || 20;
    else if (a === "--blocks") out.blocks = Number(args[++i] ?? 2000) || 2000;
    else if (a === "--no-deep") out.deep = false;
    else if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--help" || a === "-h") {
      console.log(`Usage: minter --snipe [target] [options]

  --token-id <id>    repeatable or comma-separated; multiple ids enter batch mode
  --count <n>        how many probed tokens to buy (headless batch mode)
  --rarity           accepted for --reveal-scan --rarity --snipe form
  --slug <slug>      override the OpenSea collection slug
  --wallets <spec>   all | N | 1,3,4 — which loaded wallet to buy with (default 1)
  --chain <key>      chain key (required; CHAIN in .env also counts)
  --rpc <url>        RPC endpoint (repeatable)
  --gateway <url>    pin an IPFS gateway
  --limit <n>        rarity sample size (default 20)
  --top <n>          rows to print (default 20)
  --yes, -y          send without a confirmation prompt
  --no-deep          skip deep reveal discovery
`);
    } else if (!a.startsWith("--")) positional.push(a);
  }
  // `--snipe 3255` is a token id, not a contract address. The contract is the
  // non-numeric positional (it was already given before --rarity/--snipe).
  // An explicit --token-id always wins over a positional number.
  const numbers = positional.filter((p) => /^\d+$/.test(p));
  out.tokenIds.push(...numbers);
  out.tokenIds = [...new Set(out.tokenIds)];
  out.tokenId = out.tokenIds[0] ?? null;
  if (!out.target) out.target = positional.find((p) => !/^\d+$/.test(p)) ?? numbers[1] ?? null;
  // Nothing stated yet: fall back to CHAIN in .env, never to a literal.
  if (!out.chainKey) out.chainKey = statedChain(null).key ?? "";
  return out;
}

function emptyListing(tokenId: string, error: string): ListingSummary {
  return {
    tokenId, orderHash: null, protocolAddress: null, chain: null, maker: null,
    currency: null, value: null, decimals: null, price: null, error,
    collection: null, paymentToken: null,
  };
}

/** Walk RPCs and use one that actually answers for this chain. */
async function pickRpc(urls: string[], chainId: number): Promise<string> {
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
        signal: AbortSignal.timeout(4000),
      });
      const body: any = await res.json();
      if (Number(body?.result) === chainId) return url;
    } catch (e) {
      swallow(e, "snipe-cli.ts:pickRpc");
      // Next endpoint.
    }
  }
  return "";
}

/**
 * A chain mismatch is the usual reason a "funded" wallet looks empty: the
 * balance was read on the chain selected by --chain, never on an assumed one, not the
 * chain the listing actually lives on. Refuse before loading a wallet or
 * estimating gas when OpenSea states a chain we recognise.
 */
function listingChainKey(listing: ListingSummary): string | null {
  if (!listing.chain) return null;
  const raw = listing.chain.trim().toLowerCase();
  return resolveChain(raw)?.key ?? (/^\d+$/.test(raw) ? chainKeyFromId(Number(raw)) : null);
}

function listingChainMismatch(listing: ListingSummary, selectedKey: string): string | null {
  const listed = listingChainKey(listing);
  const selected = resolveChain(selectedKey)?.key ?? null;
  if (!listed || !selected || listed === selected) return null;
  return (
    `listing is on ${resolveChain(listed)?.name ?? listed} (--chain ${listed}), but --chain ${selected} was selected. ` +
    `Re-run with --chain ${listed} and fund that wallet there.`
  );
}

/**
 * When --chain was not given, the listing's own chain is authoritative. The
 * default is only a convenience for read-only scans; using it for a spend read
 * the balance on the wrong network (an "insufficient funds" verdict for a
 * wallet that is well funded where the listing actually lives).
 */
function followListingChain(
  listings: ListingSummary[], selectedKey: string, explicit: boolean
): { key: string; switched: boolean } {
  if (explicit) return { key: selectedKey, switched: false };
  const detected = listings.map(listingChainKey).find((k): k is string => !!k);
  if (!detected || detected === resolveChain(selectedKey)?.key) {
    return { key: selectedKey, switched: false };
  }
  return { key: detected, switched: true };
}

/** Never fall back to Ethereum for an unknown key — that reads the wrong balance. */
function chainIdOrRefuse(key: string): number | null {
  // Nothing stated at all. `--snipe` then has no chain to read a balance on, and
  // guessing one is how a funded wallet reads as empty.
  if (!key) {
    console.log(chalk.yellow(`\n  ${noStatedChain("--snipe", "A listing states its own chain, but only once --chain says where to read it from.")}\n`));
    return null;
  }
  const profile = resolveChain(key);
  if (!profile) {
    console.log(chalk.yellow(`\n  Unknown chain "${key}" — nothing was sent. Pass --chain <key> from --help.\n`));
    return null;
  }
  return profile.chainId;
}

/** The one wallet loader every spend path uses. */
async function loadBuyerWallet(spec?: string | null): Promise<string | null> {
  await promptWalletPassphrase();
  const loaded = loadEnvKeys();
  let wallets = loaded;
  if (spec) {
    try {
      wallets = selectFromLoaded(loaded, spec);
    } catch (e: any) {
      console.log(chalk.yellow(`  ${e?.message ?? e}`));
      return null;
    }
  }
  if (!wallets.length) {
    // An encrypted file with no passphrase has exactly one fix; say that one
    // instead of listing the options that cannot work in this process.
    if (walletFileLocked()) return refuseLockedWallet();
    console.log(chalk.yellow("  No usable wallet: set PRIVATE_KEY/PRIVATE_KEYS, or WALLETS_FILE with WALLETS_PASSPHRASE."));
    console.log(chalk.gray("  Nothing was sent."));
    return null;
  }
  return wallets[0].privateKey;
}

/** Buy one listed id with the wizard's wallet loader, not a copy of it. */
export async function buyListedToken(o: {
  tokenId: string;
  slug: string;
  apiKey: string;
  chainKey: string;
  chainExplicit?: boolean;
  rpcs: string[];
  yes: boolean;
  wallets?: string | null;
}): Promise<boolean> {
  const buyerKey = await loadBuyerWallet(o.wallets);
  if (!buyerKey) return false;
  // Re-read the listing immediately before send; the reported order may be gone.
  const listing = await fetchBestListing(o.slug, o.tokenId, o.apiKey).catch((e: any) =>
    emptyListing(o.tokenId, e?.message ?? "fetch failed")
  );
  if (listing.error || listing.price == null) {
    console.log(chalk.yellow(`  token ${o.tokenId}: cannot buy — ${listing.error ?? "price unknown"}`));
    return false;
  }
  const { key: chainKey, switched } = followListingChain(
    [listing], o.chainKey, Boolean(o.chainExplicit)
  );
  if (switched) {
    console.log(chalk.gray(`  ↳ Chain set to ${resolveChain(chainKey)!.name} from the listing (no --chain given).`));
  }
  const mismatch = listingChainMismatch(listing, chainKey);
  if (mismatch) {
    console.log(chalk.yellow(`\n  Not sent: ${mismatch}\n`));
    return false;
  }
  const chainId = chainIdOrRefuse(chainKey);
  if (chainId === null) return false;
  const rpcs = switched ? resolveRpcsForChain(chainKey, []).urls : o.rpcs;
  const rpcUrl = await pickRpc(rpcs, chainId);
  if (!rpcUrl) {
    console.log(chalk.yellow("  No RPC answered eth_chainId — nothing was sent."));
    return false;
  }
  const out = await executeListingBuy({
    listing,
    buyerKey,
    apiKey: o.apiKey,
    rpcUrl,
    chainId,
    yes: o.yes,
    ask: askYesNo,
  });
  if (out.sent) console.log(chalk.green(`  sent: ${out.txHash}`));
  else console.log(chalk.yellow(`  not sent: ${out.reason}`));
  return out.sent;
}

export async function runSnipeCli(args: string[]): Promise<number> {
  const o = parseArgs(args);
  let target = o.target;
  if (!target) target = (await askText("Contract address or IPFS link to score", "")).trim();
  if (!target && o.ipfsLink) target = o.ipfsLink;
  if (!target) {
    console.log(chalk.yellow("\n  No target — nothing was scanned or sent.\n"));
    return 2;
  }

  // Batch form: several exact ids, one listing page, one Seaport tx.
  if (o.tokenIds.length > 1) {
    const contract = normalizeIpfsLink(target) ? null : target;
    const ctx = await resolveListingContext({ contract, slug: o.slug });
    if (!ctx) {
      console.log(chalk.yellow(
        "\n  No usable OpenSea key/slug — listings unknown, nothing was sent.\n" +
        "  If the address maps to several collections, name one: --slug <collection-slug>.\n"
      ));
      return 2;
    }
    const rpcs = o.rpcs.length > 0 ? o.rpcs : resolveRpcsForChain(o.chainKey, []).urls;
    const rows = await scrapeMany({
      contract, cid: normalizeIpfsLink(target), tokenIds: o.tokenIds,
      chainKey: o.chainKey, rpcs, gateway: o.gateway, slug: ctx.slug, apiKey: ctx.apiKey,
    });
    console.log();
    console.log(chalk.bold.white("  probed tokens"));
    for (const r of rows) {
      const traits = r.traits.slice(0, 3).map((t) => `${t.type}=${t.value}`).join(", ");
      console.log(
        `    token ${String(r.tokenId).padStart(6)}  ${r.listing.error ? r.listing.error : `listed ${r.listing.price} ${r.listing.currency ?? "ETH"}`}` +
        `${traits ? `  ${traits.slice(0, 100)}` : ""}`
      );
    }
    const listed = rows.filter((r) => !r.listing.error && r.listing.price != null);
    if (!listed.length) {
      console.log(chalk.yellow("\n  None of the probed tokens is listed — nothing was sent.\n"));
      return 2;
    }
    const listedIds = listed.map((r) => r.tokenId);
    let pick: typeof listed;
    if (o.count != null) {
      const count = o.count;
      if (!Number.isInteger(count) || count < 0 || count > listed.length) {
        console.log(chalk.yellow(`\n  Count must be 0..${listed.length} — nothing was sent.\n`));
        return 2;
      }
      if (count === 0) {
        console.log(chalk.gray("\n  Cancelled — nothing was sent.\n"));
        return 2;
      }
      pick = listed.slice(0, count);
    } else {
      if (!process.stdin.isTTY) {
        console.log(chalk.yellow("\n  Batch snipe needs --count <n> in a headless run.\n"));
        return 2;
      }
      // The prompt prints the ids, so accept the ids (or "all") as well as a
      // count. Re-prompt on a bad entry instead of losing the whole scan.
      const example = listedIds.slice(0, 2).join(",");
      for (;;) {
        const answer = (
          await askText(
            `Buy which listed tokens? count (e.g. 2), ids (e.g. ${example}), all, or 0 to cancel`,
            "0"
          )
        ).trim();
        const selected = parseBatchPromptAnswer(answer, listedIds);
        if (selected.kind === "cancel") {
          console.log(chalk.gray("\n  Cancelled — nothing was sent.\n"));
          return 2;
        }
        if (selected.kind === "error") {
          console.log(chalk.yellow(`  ${selected.message} — try again.`));
          continue;
        }
        if (selected.kind === "all") pick = listed;
        else if (selected.kind === "count") pick = listed.slice(0, selected.n);
        else pick = selected.ids.map((id) => listed.find((r) => r.tokenId === id)!);
        break;
      }
    }
    // Re-read the chosen orders immediately before vending the batch payload.
    const chosen = await Promise.all(
      pick.map(async (r) => {
        const fresh = await fetchBestListing(ctx.slug, r.tokenId, ctx.apiKey).catch((e: any) =>
          emptyListing(r.tokenId, e?.message ?? "fetch failed")
        );
        return { ...r, listing: fresh };
      })
    );
    const vanished = chosen.filter((r) => r.listing.error || !r.listing.orderHash);
    if (vanished.length) {
      console.log(chalk.yellow(`\n  ${vanished.map((r) => r.tokenId).join(", ")} no longer listed — nothing was sent.\n`));
      return 2;
    }
    const { key: chainKey, switched } = followListingChain(
      chosen.map((r) => r.listing), o.chainKey, o.chainExplicit
    );
    if (switched) {
      console.log(chalk.gray(`  ↳ Chain set to ${resolveChain(chainKey)!.name} from the listing (no --chain given).`));
    }
    const mismatch = chosen.map((r) => listingChainMismatch(r.listing, chainKey)).find(Boolean);
    if (mismatch) {
      console.log(chalk.yellow(`\n  Not sent: ${mismatch}\n`));
      return 2;
    }
    // Say exactly which ids are in the single transaction before asking.
    console.log(chalk.bold.white(`\n  selected ${chosen.length} listing(s) for ONE transaction:`));
    for (const r of chosen) {
      const price =
        r.listing.price != null ? `${r.listing.price} ${r.listing.currency ?? "ETH"}` : "unknown price";
      console.log(chalk.gray(`    token ${r.tokenId} — ${price} on ${r.listing.chain ?? chainKey}`));
    }
    const buyerKey = await loadBuyerWallet(o.wallets);
    if (!buyerKey) return walletStopCode();
    const chainId = chainIdOrRefuse(chainKey);
    if (chainId === null) return 2;
    const rpcUrl = await pickRpc(switched ? resolveRpcsForChain(chainKey, []).urls : rpcs, chainId);
    if (!rpcUrl) {
      console.log(chalk.yellow("\n  No RPC answered eth_chainId — nothing was sent.\n"));
      return 2;
    }
    const out = await executeBatchListingBuy({
      listings: chosen.map((r) => r.listing),
      buyerKey, apiKey: ctx.apiKey, rpcUrl, chainId, yes: o.yes, ask: askYesNo,
    });
    if (out.sent) console.log(chalk.green(`  sent: ${out.txHash}`));
    else console.log(chalk.yellow(`  not sent: ${out.reason}`));
    return out.sent ? 0 : 2;
  }

  // Targeted form: `--reveal-scan <contract> --rarity --snipe --token-id N`
  // routes here too. One JSON + one listing GET, no full rarity crawl.
  if (o.tokenId) {
    const ctx = await resolveListingContext({ contract: normalizeIpfsLink(target) ? null : target, slug: o.slug });
    if (!ctx) {
      console.log(chalk.yellow(
        "\n  No usable OpenSea key/slug — listing unknown, nothing was sent.\n" +
        "  If the address maps to several collections, name one: --slug <collection-slug>.\n"
      ));
      return 2;
    }
    const scraped = await scrapeOne({
      contract: normalizeIpfsLink(target) ? null : target,
      cid: normalizeIpfsLink(target),
      tokenId: o.tokenId,
      chainKey: o.chainKey,
      rpcs: o.rpcs.length > 0 ? o.rpcs : resolveRpcsForChain(o.chainKey, []).urls,
      gateway: o.gateway,
      slug: ctx.slug,
      apiKey: ctx.apiKey,
    });
    printTargetedScrape(scraped);
    if (scraped.listing.error || scraped.listing.price == null) {
      console.log(chalk.yellow("\n  Token is not listed with a known price — nothing was sent.\n"));
      return 2;
    }
    const sent = await buyListedToken({
      tokenId: o.tokenId,
      slug: ctx.slug,
      apiKey: ctx.apiKey,
      chainKey: o.chainKey,
      chainExplicit: o.chainExplicit,
      rpcs: o.rpcs.length > 0 ? o.rpcs : resolveRpcsForChain(o.chainKey, []).urls,
      yes: o.yes,
      wallets: o.wallets,
    });
    return sent ? 0 : 2;
  }

  const cid = normalizeIpfsLink(target);
  let captured: RarityCapture | null = null;
  const code = await runRarity(
    {
      cid,
      gateway: o.gateway,
      limit: o.limit,
      concurrency: 8,
      top: o.top,
      pick: 0,
      listings: true,
      verifyIpfs: false,
      opensea: false,
      yes: false,
      slug: o.slug,
      contract: cid ? null : target,
      chainKey: o.chainKey,
      chainExplicit: o.chainExplicit,
      rpcs: o.rpcs.length > 0 ? o.rpcs : resolveRpcsForChain(o.chainKey, []).urls,
      blocks: o.blocks,
      deep: o.deep,
      ids: [],
    },
    (r) => { captured = r; }
  );
  if (code !== 0 || !captured) {
    console.log(chalk.yellow("\n  No usable rarity report — nothing was sent.\n"));
    return 2;
  }
  const cap: RarityCapture = captured;
  if (!cap.listings) {
    console.log(chalk.yellow("\n  No OpenSea listing data for this collection — nothing was sent.\n"));
    return 2;
  }
  const listed = new Set(cap.listedIds);
  const choices = cap.rows.filter((r) => listed.has(String(r.tokenId))).map((r) => String(r.tokenId));
  if (!choices.length) {
    console.log(chalk.yellow("\n  None of the reported tokens is listed on OpenSea — nothing was sent.\n"));
    return 2;
  }
  let tokenId = o.tokenId;
  if (!tokenId) {
    // A piped run cannot answer a prompt: without --token-id this used to fall into
    // readline, hit a closed stdin and abort with "Input closed" — a crash dressed
    // as the operator's mistake. The rows are printed above either way, so say which
    // ending this is: a cue when the window has them tickable, a refusal otherwise.
    if (!promptsAvailable()) {
      const cue = noTargetLine(choices.length, windowDriven(), "listed tokens", "--token-id <id>");
      console.log((cue.refusal ? chalk.red : chalk.gray)(`\n  ${cue.line}\n`));
      return cue.refusal ? 2 : 0;
    }
    tokenId = (await askText(`Token id to snipe (${choices.slice(0, 8).join(", ")}…), blank to skip`, "")).trim();
  }
  if (!tokenId) {
    console.log(chalk.gray("\n  Skipped — nothing was sent.\n"));
    return 2;
  }
  if (!choices.includes(tokenId)) {
    console.log(chalk.yellow(`\n  token ${tokenId} was not among the listed rarity rows — nothing was sent.\n`));
    return 2;
  }
  const sent = await buyListedToken({
    tokenId,
    slug: cap.listings.slug,
    apiKey: cap.listings.apiKey,
    chainKey: cap.listings.chainKey,
    chainExplicit: o.chainExplicit,
    rpcs: cap.listings.rpcs,
    yes: o.yes,
    wallets: o.wallets,
  });
  return sent ? 0 : 2;
}
