// `--scan <url>` — find the collection contract on any site.
//
// Not boxed to OpenSea: it fetches the page, pulls every address-shaped string
// out of the HTML, the inline scripts and the linked bundles, and ranks them by
// where they were found. The ranking is deliberately not volume-based — a
// contract that has not minted yet has no volume, so that signal would be
// useless here.
//
// Output is a ranked list with the evidence, not a verdict. The scanner reports
// what the site says; verifying it on-chain is a separate step.
import chalk from "chalk";
import { scanUrl, scanWithBundles, type AddressCandidate } from "./site-scanner";
import { chainsWithCode } from "./contract-verify";
import { CHAINS, chainKeyFromId } from "./chains";
import { challengeGateHint, detectChallengeGate } from "./challenge-detect";

function parseArgs(args: string[]): {
  url: string | null;
  timeoutMs: number;
  bundles: boolean;
  chains: boolean;
} {
  let url: string | null = null;
  let timeoutMs = 15_000;
  let bundles = true;
  let chains = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--timeout") timeoutMs = Number(args[++i] ?? 15000) || 15000;
    else if (a === "--no-bundles") bundles = false;
    else if (a === "--no-chains") chains = false;
    else if (a === "--help" || a === "-h") {
      console.log(`Usage: minter --scan <url> [--timeout ms] [--no-bundles] [--no-chains]

Fetches the page, extracts every address-shaped string from the HTML, inline
scripts and linked bundles, and ranks them by where they were found.

The top three are also checked for code on each supported chain, so a page that
names a contract living on Ink says "ink" instead of leaving you to guess.`);
      process.exit(0);
    } else if (!a.startsWith("--") && !url) {
      url = a;
    }
  }
  return { url, timeoutMs, bundles, chains };
}

const SOURCE_LABEL: Record<AddressCandidate["source"], string> = {
  "contracts-block": "contracts block (strongest)",
  "json-key": "JSON key",
  "script-blob": "script bundle",
  "mint-button": "mint button",
  "html-text": "page text (weakest)",
};

export async function runScanCli(args: string[]): Promise<number> {
  const { url, timeoutMs, bundles, chains } = parseArgs(args);
  if (!url) {
    console.error(chalk.red("\n❌ scan needs a url: minter --scan <url>\n"));
    return 2;
  }

  console.log(chalk.gray(`\n  scanning ${url} (bundles ${bundles ? "on" : "off"}, ${timeoutMs}ms timeout)\n`));

  const started = Date.now();
  const result =
    bundles && typeof scanWithBundles === "function"
      ? await scanWithBundles(url, timeoutMs).catch(() => null)
      : await scanUrl(url, timeoutMs);
  const elapsed = Date.now() - started;

  if (!result) {
    console.log(chalk.yellow("  No result — the page did not answer, timed out, or was not HTML."));
    console.log();
    return 1;
  }

  console.log(chalk.gray(`  ${result.totalFound} distinct address(es), ${result.candidates.length} ranked, ${elapsed}ms`));
  console.log();

  if (result.empty) {
    console.log(chalk.yellow("  Nothing found. A bot wall or consent page still returns 200 with HTML,"));
    console.log(chalk.yellow("  so this means the page had no address-shaped strings — not that it is clean."));
    console.log();
    return 1;
  }

  const top = result.candidates.slice(0, 10);

  // Which chain is each of the strongest candidates a contract on? A ranked list
  // without this answers "what did the site mention"; with it, the list answers
  // "which of these can I actually target, and where". Only the top three are
  // probed: it is one round of reads per candidate per chain, and a candidate
  // ranked below that has never been the mint contract here.
  const codeOn = new Map<string, string[]>();
  if (chains) {
    const ids = CHAINS.map((c) => c.chainId);
    await Promise.all(
      top.slice(0, 3).map(async (c) => {
        const hits = await chainsWithCode(c.address, ids).catch(() => []);
        codeOn.set(
          c.address.toLowerCase(),
          hits.map((id) => chainKeyFromId(id)).filter((k): k is string => !!k)
        );
      })
    );
  }

  top.forEach((c, i) => {
    const strong = c.score >= 70;
    const line = `  ${String(i + 1).padStart(2)}. ${c.address}  score ${String(c.score).padStart(3)}  ${SOURCE_LABEL[c.source]}`;
    console.log(strong ? chalk.green(line) : chalk.gray(line));
    const detail: string[] = [`seen ${c.occurrences}x`];
    if (c.key) detail.push(`key "${c.key}"`);
    const found = codeOn.get(c.address.toLowerCase());
    if (found) detail.push(found.length ? `code on ${found.join(", ")}` : "no code on any supported chain");
    console.log(chalk.gray(`      ${detail.join("  ·  ")}`));
  });

  if (result.candidates.length > top.length) {
    console.log(chalk.gray(`\n  …and ${result.candidates.length - top.length} more`));
  }

  console.log();
  console.log(chalk.gray("  A high score is evidence, not proof. Verify the contract on-chain before minting."));
  const gate = await detectChallengeGate(url).catch(() => null);
  const gateHint = gate ? challengeGateHint(gate) : null;
  if (gateHint) console.log(chalk.yellow(`  ${gateHint}`));

  const withCode = [...codeOn.entries()].filter(([, keys]) => keys.length === 1);
  if (withCode.length === 1) {
    const [addr, keys] = withCode[0];
    console.log(chalk.gray(`  Exactly one of the top three exists on one chain only: ${addr} on ${keys[0]}.`));
    console.log(chalk.gray(`  Target it with: minter --chain ${keys[0]} --mints ${addr}`));
  } else if (chains) {
    console.log(chalk.gray("  Passing --no-chains skips the on-chain check and the wait it costs."));
  }
  console.log();
  return 0;
}
