// `--mints <contract|target>` — report every mint-looking selector on a
// contract, classify what each needs and whether it is open now, then target
// several of them serially.
import chalk from "chalk";
import { resolveChain } from "./chains";
import { parseTarget, resolveTarget } from "./target-resolver";
import { loadHotWallets } from "./hot-cli";
import { askYesNo } from "./prompt";
import {
  inspectMintSelectors, printSelectorTable, selectSelectorRanks, runSelectedMints,
} from "./mint-inspect";
import type { RbfOptions } from "./rbf";

interface MintsArgs {
  target: string | null;
  chain: string | null;
  select: string | null;
  wallets: string | null;
  rpc: string[];
  rbf: boolean;
  yes: boolean;
}

function parseMintsArgs(args: string[]): MintsArgs {
  const out: MintsArgs = {
    target: null, chain: null, select: null, wallets: null, rpc: [], rbf: false, yes: false,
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
    else if (a === "--wallets" || a === "-w") out.wallets = value(a);
    else if (a === "--rbf") out.rbf = true;
    else if (a === "--yes" || a === "-y") out.yes = true;
    else if (a.startsWith("-")) throw new Error(`Unknown --mints option: ${a}`);
    else if (!out.target) out.target = a;
    else throw new Error(`Unexpected extra argument: ${a}`);
  }
  return out;
}

export async function runMintsCli(args: string[]): Promise<number> {
  const opts = parseMintsArgs(args);
  if (!opts.target) {
    console.error(chalk.red("\n❌ Pass a contract address, a known-platform link, or a custom mint site URL.\n"));
    return 2;
  }

  let contract: string;
  let chainKey = opts.chain ?? process.env.CHAIN?.trim().toLowerCase() ?? "ethereum";
  try {
    const parsed = parseTarget(opts.target);
    if (parsed.chain) chainKey = parsed.chain;
    const resolved = await resolveTarget(parsed, process.env.OPENSEA_API_KEY || "", chainKey);
    if (!resolved) {
      console.error(chalk.red(`\n❌ Could not resolve "${opts.target}" to a contract. Nothing was inspected.\n`));
      return 2;
    }
    contract = resolved.contract;
    chainKey = resolved.chainKey;
  } catch (e: any) {
    console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`));
    return 2;
  }

  const chain = resolveChain(chainKey);
  if (!chain) {
    console.error(chalk.red(`\n❌ Unknown chain "${chainKey}".\n`));
    return 2;
  }

  const wallets = await loadHotWallets(opts.wallets);
  if (!wallets) return 2;
  const from = wallets[0].address;

  console.log(chalk.gray(`\nInspecting ${contract} on ${chain.name} as ${from}…`));
  const reports = await inspectMintSelectors(contract, chain, from, {
    apiKey: process.env.ETHERSCAN_API_KEY,
    rpc: opts.rpc,
  });
  if (!reports.length) {
    console.log(chalk.yellow("\nNo mint-looking selectors found (no verified ABI and no known selector answered). Nothing was sent."));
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

  const rbfEnabled =
    opts.rbf ||
    (process.stdin.isTTY &&
      (await askYesNo("Enable replace-by-fee if a mint has no receipt after 2.5s?", false)));
  const rbf: RbfOptions | undefined = rbfEnabled ? { enabled: true } : undefined;

  return runSelectedMints(reports, ranks, contract, chain, {
    wallets: opts.wallets,
    yes: opts.yes,
    rbf,
    rpc: opts.rpc,
  });
}
