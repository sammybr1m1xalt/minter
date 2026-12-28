// ── Which chain? Only the one you named. ─────────────────────────────────────
//
// A wallet file is not tied to a network: the same keys mint on every chain this
// tool serves, so nothing about a key says "ink-sepolia". A *contract address*
// is tied to exactly one chain, and a log scan is tied to one RPC. That asymmetry
// is why a chain has to be stated and never guessed — and why the old literal
// `|| "ethereum"` in eight commands was a bad default dressed as a convenience:
// it put a run on Ethereum because `.env` was quiet.
//
// Precedence, and nothing else:
//   1. `--chain <key>`                the operator, on this command
//   2. the target itself              "0xabc… on base", a chain in an OpenSea URL,
//                                     a listing's own chain
//   3. `CHAIN=<key>` in `.env`        the operator, for this machine
//   4. otherwise: stop, and say which flag is missing
//
// Both the CLI and the window come through here, so the two cannot disagree
// about when a chain counts as stated.

import { CHAINS, resolveChain } from "./chains";
import { chainSlug } from "./target-resolver";

export interface ChainChoice {
  /** The normalised key, or null when nothing stated one. */
  key: string | null;
  /** Where it came from, for the line that says so. */
  from: "--chain" | "CHAIN in .env" | null;
}

/** The chain this command was told to use, if any. Never invents one. */
export function statedChain(flag?: string | null, env: NodeJS.ProcessEnv = process.env): ChainChoice {
  const fromFlag = (flag ?? "").trim();
  if (fromFlag) return { key: chainSlug(fromFlag), from: "--chain" };
  const fromEnv = (env.CHAIN ?? "").trim();
  if (fromEnv) return { key: chainSlug(fromEnv), from: "CHAIN in .env" };
  return { key: null, from: null };
}

/** The keys a command can be told to use, for the refusal message. */
export function chainKeys(): string {
  return CHAINS.map((c) => c.key).join(", ");
}

/** True when `key` is a chain this build can actually serve. */
export function isKnownChain(key: string | null | undefined): boolean {
  return !!key && !!resolveChain(key);
}

/**
 * The refusal, in one place so every command says the same thing.
 *
 * `command` is the spelling the operator typed (`--mints`, `--hot`). `extra` adds
 * a sentence about target-derived options where they exist (a URL, a listing).
 */
export function noStatedChain(command: string, extra?: string): string {
  return (
    `${command}: no chain given. Pass --chain <key> or set CHAIN in .env ` +
    `(supported: ${chainKeys()}).` +
    (extra ? `\n  ${extra}` : "") +
    `\n  A wallet is not tied to a chain — the same keys work on every one — but a contract address is, ` +
    `so the chain is never assumed.`
  );
}

/** The same refusal, for the call sites that abort by throwing. */
export function requireChain(command: string, flag?: string | null, extra?: string): string {
  const choice = statedChain(flag);
  if (!choice.key) throw new Error(noStatedChain(command, extra));
  return choice.key;
}

/** A short, consistent note when the chain came from `.env` rather than the flag. */
export function chainSourceNote(choice: ChainChoice): string | null {
  if (!choice.key || choice.from !== "CHAIN in .env") return null;
  return `chain ${choice.key} from CHAIN in .env — pass --chain to override`;
}
