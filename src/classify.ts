// ── Contract standard classifier (`--classify <ca>`) ───────────────────────────
//
// Answers: is this address an EOA, a fungible token, an NFT, a proxy, or a
// non-standard callable contract — and what should the tool do with it next?
//
// Two tag families are reported explicitly:
//   * FUNGIBLE: ERC-20 on every chain; on Base also the official B20 native
//     precompile standard (confirmed via B20Factory.isB20); on BNB Chain also
//     BEP-20 and the informal aliases B20 / BNB20 / BSC20 (names for the same
//     ERC-20-shaped standard, NOT Base's B20).
//   * NFT: ERC-721, ERC-1155, ERC-165, plus ERC-5679 mint/burn extensions.
// Plus account/proxy/callable tags and `warn:` capability observations.
//
// Read-only: no wallet loaded, nothing signed or broadcast. Every answer is
// `confirmed` (ERC-165 answered), `inferred` (getter/bytecode shape) or
// `unknown` — never a guess presented as certainty.

import chalk from "chalk";
import { AbiCoder, id, Interface } from "ethers";
import { CHAINS, resolveChain, type ChainProfile } from "./chains";
import { resolveRpcsForChain } from "./rpc-resolver";
import { rpcCall, CAPABILITY_SELECTORS } from "./token-hot";
import { swallow } from "./swallow";
import { minimalProxyTarget } from "./proxy-code";

const CALL_TIMEOUT_MS = Math.min(8_000, Math.max(3000, Number(process.env.RPC_TIMEOUT_MS || 8_000)));
const ZERO_WORD = "0x" + "0".repeat(64);
const EIP1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const I = new Interface([
  "function supportsInterface(bytes4 interfaceId) view returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function owner() view returns (address)",
  "function ownerOf(uint256) view returns (address)",
  "function balanceOf(address,uint256) view returns (uint256)",
  "function tokenURI(uint256) view returns (string)",
  "function uri(uint256) view returns (string)",
]);
// Base's native B20 token standard (RWA / stablecoin precompiles, live since the
// Cobalt upgrade on 2026-09-30). B20 is an ERC-20 superset implemented as
// precompiles rather than EVM bytecode, so eth_getCode is 0x even for a real
// token. isB20(address) on the singleton factory is the authoritative check.
const B20_FACTORY = "0xB20f000000000000000000000000000000000000";
const B20_IS_B20 = "0xfa19b927";
const B20_PAUSED_FEATURES = "0xde9997e3";
const B20_SUPPLY_CAP = "0x8f770ad0";

const IDS = {
  erc165: "0x01ffc9a7",
  erc721: "0x80ac58cd",
  erc1155: "0xd9b67a26",
  erc20: "0x36372b07",
  erc5679Erc721: "0xcce39764",
  erc5679Erc1155: "0xf4cedd5a",
  erc5679Erc20: "0xd0017968",
} as const;

// Common mutating entrypoints worth reporting for "scripts that are to be called".
// Bytecode selector presence is an observation, NOT an ABI or a safety verdict.
const CALLABLE_SIGNATURES: Record<string, string> = {
  claim: id("claim()").slice(0, 10),
  "claim(address,uint256,bytes32[])": id("claim(address,uint256,bytes32[])").slice(0, 10),
  mint: id("mint()").slice(0, 10),
  "mint(address,uint256)": id("mint(address,uint256)").slice(0, 10),
  transfer: id("transfer(address,uint256)").slice(0, 10),
  approve: id("approve(address,uint256)").slice(0, 10),
  swap: id("swap(uint256,uint256,address,bytes)").slice(0, 10),
  stake: id("stake(uint256)").slice(0, 10),
  withdraw: id("withdraw(uint256)").slice(0, 10),
  execute: id("execute(address,uint256,bytes)").slice(0, 10),
  multicall: id("multicall(bytes[])").slice(0, 10),
  "addLiquidity": id("addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256)").slice(0, 10),
};

export interface ClassificationReads {
  chainKey: string;
  hasCode: boolean;
  codeBytes: number;
  delegatedEoa: boolean;
  erc165Supported: boolean | null;
  supports721: boolean | null;
  supports1155: boolean | null;
  supports20: boolean | null;
  /** Base B20 native precompile token, confirmed via B20Factory.isB20(). */
  isB20: boolean | null;
  /** B20 paused-feature ordinals (0=TRANSFER,1=MINT,2=BURN,3=SEIZE); [] = none paused. */
  b20PausedFeatures: number[] | null;
  /** B20 maximum total supply cap in base units when readable. */
  b20SupplyCap: bigint | null;
  erc5679: "erc721" | "erc1155" | "erc20" | null;
  decimalsReadable: boolean;
  balanceOfAddressReadable: boolean;
  totalSupplyReadable: boolean;
  ownerOfReadable: boolean;
  balanceOfIdReadable: boolean;
  tokenUriReadable: boolean;
  uriReadable: boolean;
  symbol: string | null;
  name: string | null;
  owner: string | null;
  eip1967Implementation: string | null;
  capabilityFlags: string[];
  mutatingSelectors: string[];
}

export interface Classification {
  family: "fungible" | "nft" | "both" | "account" | "proxy" | "callable" | "unknown";
  confidence: "confirmed" | "inferred" | "unknown";
  tags: string[];
  notes: string[];
  routing: string[];
}

/** Pure decision from collected observations. Reads nothing. */
export function buildClassification(r: ClassificationReads): Classification {
  const tags: string[] = [];
  const notes: string[] = [];
  const routing: string[] = [];
  const address = "<ca>";
  const chain = r.chainKey;

  if (r.delegatedEoa) {
    tags.push("EIP-7702 delegated EOA");
    notes.push("0xef0100 delegation designator — this is an account delegating to code, not a standalone contract");
  }
  if (r.isB20 === true) {
    tags.push("ERC-20", "B20 (Base native standard)", "B20 precompile");
    notes.push(
      "Base B20: ERC-20-compatible native precompile (RWA / stablecoin standard) — 0xef code marker is expected, not EVM bytecode",
      "B20 adds issuer roles, policies, pause, seize and supply cap; check paused features and policy before buying"
    );
    if (r.b20PausedFeatures != null) {
      const names = ["TRANSFER", "MINT", "BURN", "SEIZE"];
      const list = r.b20PausedFeatures.length
        ? r.b20PausedFeatures.map((f) => `${f}:${names[f] ?? "unknown"}`).join(", ")
        : "none paused";
      notes.push(`pausedFeatures() = ${list}`);
      if (r.b20PausedFeatures.includes(0)) {
        notes.push("⚠ TRANSFER is paused — buys/sells will revert until the issuer unpauses");
      }
    }
    if (r.b20SupplyCap != null) notes.push(`supplyCap() = ${r.b20SupplyCap.toString()} base units`);
    routing.push(
      `npm start -- --token-buy ${address} --chain ${chain} --amount <native> --dry-run`,
      `npm start -- --volume-sweep --tokens ${address} --chain ${chain}`,
      `npm start -- --lp-inspect ${address} --chain ${chain}  (auto-finds its pools)`
    );
    return { family: "fungible", confidence: "confirmed", tags, notes, routing };
  }
  if (!r.hasCode) {
    return {
      family: "account", confidence: "confirmed",
      tags: r.delegatedEoa ? tags : ["EOA"],
      notes: r.delegatedEoa ? notes : ["no bytecode on this chain — an externally owned account, not a contract"],
      routing: ["Nothing to mint or call as a contract. Check the address and chain."],
    };
  }
  if (r.eip1967Implementation) tags.push("EIP-1967 proxy");
  for (const f of r.capabilityFlags) tags.push(f);

  const fungibleConfirmed = r.supports20 === true;
  const nftConfirmed = r.supports721 === true || r.supports1155 === true;
  const fungibleInferred = !nftConfirmed && r.decimalsReadable && r.balanceOfAddressReadable && r.totalSupplyReadable;
  const nftInferred = !fungibleInferred &&
    (r.ownerOfReadable || r.balanceOfIdReadable || r.tokenUriReadable || r.uriReadable);

  const fungible = fungibleConfirmed || fungibleInferred;
  const nft = nftConfirmed || nftInferred;
  const confidence: Classification["confidence"] =
    fungibleConfirmed || nftConfirmed ? "confirmed"
      : fungible || nft ? "inferred" : r.mutatingSelectors.length || r.eip1967Implementation ? "inferred" : "unknown";

  if (fungible) {
    if (chain === "bnb") {
      tags.push("ERC-20", "BEP-20", "B20", "BNB20", "BSC20");
      notes.push("B20 / BNB20 / BSC20 are informal names for BEP-20 (ERC-20-shaped) on BNB Chain — NOT Base's official B20 precompile standard");
    } else {
      tags.push("ERC-20");
    }
    if (r.erc5679 === "erc20") tags.push("ERC-5679-ERC20");
    routing.push(
      `npm start -- --token-buy ${address} --chain ${chain} --amount <native> --dry-run`,
      `npm start -- --volume-sweep --tokens ${address} --chain ${chain}`,
      `npm start -- --lp-inspect ${address} --chain ${chain}  (auto-finds its pools)`
    );
  }
  if (nft) {
    if (r.supports721 === true || (!r.supports721 && r.ownerOfReadable)) tags.push("ERC-721");
    if (r.supports1155 === true || (!r.supports1155 && (r.balanceOfIdReadable || r.uriReadable))) tags.push("ERC-1155");
    if (r.erc5679 === "erc721") tags.push("ERC-5679-ERC721");
    if (r.erc5679 === "erc1155") tags.push("ERC-5679-ERC1155");
    if (r.erc165Supported) tags.push("ERC-165");
    routing.push(
      `npm start -- --mints ${address} --chain ${chain}`,
      "npm start  (interactive wizard — phase discovery + universal mint probe)"
    );
  }
  if (r.erc165Supported && !nft && !fungible) {
    tags.push("ERC-165 (unrecognised interface)");
    notes.push("answers ERC-165 but declares none of ERC-721 / ERC-1155 / ERC-20");
  }
  if (r.mutatingSelectors.length && !fungible && !nft) {
    tags.push("callable (non-standard)");
    notes.push("mutating selectors detected in bytecode — inspect the ABI before calling; not offered as an NFT mint");
  }
  if (!fungible && !nft && !r.mutatingSelectors.length && !r.eip1967Implementation) {
    tags.push("unknown");
    notes.push("no standard interface or known entrypoint could be confirmed");
  }
  if (r.owner) notes.push(`owner() = ${r.owner} — administrative privileges present`);
  const warns = r.capabilityFlags.filter((f) => f.startsWith("warn:"));
  if (warns.length) notes.push(`dangerous capability selectors: ${warns.join(", ")}`);

  const family: Classification["family"] =
    fungible && nft ? "both" : fungible ? "fungible" : nft ? "nft"
      : r.eip1967Implementation && !r.mutatingSelectors.length ? "proxy"
        : r.mutatingSelectors.length ? "callable" : "unknown";
  if (family === "both") {
    notes.push("answers BOTH fungible and NFT shapes — verify the intended contract before any transaction");
  }
  if (family === "fungible" || family === "both") {
    notes.push("a fungible token is NOT an NFT mint target; NFT paths refuse it on purpose");
  }
  return { family, confidence, tags, notes, routing };
}

async function tryCall(url: string, to: string, data: string): Promise<string | null> {
  try { return await rpcCall<string>(url, "eth_call", [{ to, data }, "latest"], CALL_TIMEOUT_MS); }
  catch (e) { swallow(e, "classify.ts:tryCall"); return null; }
}

/** Read the minimum on-chain evidence needed by buildClassification(). */
export async function classifyContract(
  address: string, chain: ChainProfile, urls: string[]
): Promise<ClassificationReads> {
  const lower = address.toLowerCase();
  let code = "0x";
  for (const url of urls.slice(0, 4)) {
    try {
      const c = await rpcCall<string>(url, "eth_getCode", [address, "latest"], CALL_TIMEOUT_MS);
      if (typeof c === "string") { code = c; break; }
    } catch (e) { swallow(e, "classify.ts:classifyContract");}
  }
  const readUrl = urls[0];
  const supports = async (idHex: string): Promise<boolean | null> => {
    const raw = await tryCall(readUrl, address, I.encodeFunctionData("supportsInterface", [idHex]));
    if (!raw || raw === "0x") return null;
    try { return I.decodeFunctionResult("supportsInterface", raw)[0] === true; } catch (e) { swallow(e, "classify.ts:supports"); return null; }
  };
  // Full signatures are required because `balanceOf(address)` and
  // `balanceOf(address,uint256)` share a name and ethers rejects ambiguity.
  const getter = async (sig: string, ...args: unknown[]): Promise<boolean> => {
    const raw = await tryCall(readUrl, address, I.encodeFunctionData(sig, args));
    if (!raw || raw === "0x") return false;
    try { I.decodeFunctionResult(sig, raw); return true; } catch (e) { swallow(e, "classify.ts:getter"); return false; }
  };
  const rawOwner = await tryCall(readUrl, address, I.encodeFunctionData("owner"));
  let owner: string | null = null;
  // Decode only an ANSWER. `decodeFunctionResult(sig, null)` throws
  // INVALID_ARGUMENT ("invalid BytesLike value"), which is not "no owner" — it is
  // the absence of an answer, and treating the two the same hid which one
  // happened.
  if (rawOwner && rawOwner !== "0x") {
    try {
      const o = String(I.decodeFunctionResult("owner", rawOwner)[0]).toLowerCase();
      if (o !== "0x" + "0".repeat(40)) owner = o;
    } catch (e) { swallow(e, "classify.ts:owner");}
  }
  let impl: string | null = null;
  // A clone carries its implementation in its own bytecode, not in a slot: the
  // address you are looking at is 45 bytes and answers nothing on its own.
  impl = minimalProxyTarget(code)?.implementation ?? null;
  if (!impl) try {
    const slot = await rpcCall<string>(readUrl, "eth_getStorageAt", [address, EIP1967_IMPL_SLOT, "latest"], CALL_TIMEOUT_MS);
    if (typeof slot === "string" && /^0x[0-9a-f]{64}$/i.test(slot) && BigInt(slot) !== 0n) {
      impl = "0x" + slot.slice(-40).toLowerCase();
    }
  } catch (e) { swallow(e, "classify.ts:getter");}
  const rawSymbol = await tryCall(readUrl, address, I.encodeFunctionData("symbol"));
  const rawName = await tryCall(readUrl, address, I.encodeFunctionData("name"));
  const decodeText = (sig: string, raw: string | null, max: number): string | null => {
    if (!raw || raw === "0x") return null;
    try {
      const s = I.decodeFunctionResult(sig, raw)[0];
      return typeof s === "string" && s.trim() ? s.trim().slice(0, max) : null;
    } catch (e) { swallow(e, `classify.ts:${sig}`); return null; }
  };
  const sym = decodeText("symbol", rawSymbol, 16);
  const nam = decodeText("name", rawName, 24);

  // Only Base hosts the B20 factory precompile; never claim B20 on another chain.
  let isB20: boolean | null = null;
  let b20PausedFeatures: number[] | null = null;
  let b20SupplyCap: bigint | null = null;
  if (chain.key === "base") {
    const rawB20 = await tryCall(readUrl, B20_FACTORY, B20_IS_B20 + lower.slice(2).padStart(64, "0"));
    if (rawB20 && rawB20 !== "0x") {
      try { isB20 = BigInt(rawB20) === 1n; } catch (e) { swallow(e, "classify.ts:nam");}
    }
    if (isB20) {
      const [rawPaused, rawCap] = await Promise.all([
        tryCall(readUrl, address, B20_PAUSED_FEATURES),
        tryCall(readUrl, address, B20_SUPPLY_CAP),
      ]);
      try {
        if (rawPaused && rawPaused !== "0x") {
          b20PausedFeatures = AbiCoder.defaultAbiCoder().decode(["uint8[]"], rawPaused)[0]
            .map((x: any) => Number(x));
        }
      } catch (e) { swallow(e, "classify.ts:nam");}
      try { if (rawCap && rawCap !== "0x") b20SupplyCap = BigInt(rawCap); } catch (e) { swallow(e, "classify.ts:nam");}
    }
  }
  const [s721, s1155, s20, s5679_721, s5679_1155, s5679_20,
    dec, balAddr, totalSupply, ownerOf, balId, tokenUri, uri] = await Promise.all([
    supports(IDS.erc721), supports(IDS.erc1155), supports(IDS.erc20),
    supports(IDS.erc5679Erc721), supports(IDS.erc5679Erc1155), supports(IDS.erc5679Erc20),
    getter("decimals()"), getter("balanceOf(address)", address), getter("totalSupply()"),
    getter("ownerOf(uint256)", 1), getter("balanceOf(address,uint256)", address, 1),
    getter("tokenURI(uint256)", 1), getter("uri(uint256)", 1),
  ]);
  const lowerCode = code.toLowerCase();
  const capabilityFlags: string[] = [];
  if (owner) capabilityFlags.push("notice:owner-privileges");
  for (const [label, sel] of Object.entries(CAPABILITY_SELECTORS)) {
    if (lowerCode.includes(sel.slice(2))) capabilityFlags.push(`warn:${label}-selector`);
  }
  const mutatingSelectors = Object.entries(CALLABLE_SIGNATURES)
    .filter(([, sel]) => lowerCode.includes(sel.slice(2)))
    .map(([sig]) => sig);

  return {
    chainKey: chain.key,
    hasCode: code.length > 2 && code !== "0x",
    codeBytes: Math.max(0, Math.round((code.length - 2) / 2)),
    delegatedEoa: code.toLowerCase().startsWith("0xef0100"),
    erc165Supported: s721 !== null || s1155 !== null || s20 !== null,
    supports721: s721, supports1155: s1155, supports20: s20,
    isB20, b20PausedFeatures, b20SupplyCap,
    erc5679: s5679_721 ? "erc721" : s5679_1155 ? "erc1155" : s5679_20 ? "erc20" : null,
    decimalsReadable: dec, balanceOfAddressReadable: balAddr, totalSupplyReadable: totalSupply,
    ownerOfReadable: ownerOf, balanceOfIdReadable: balId,
    tokenUriReadable: tokenUri, uriReadable: uri,
    symbol: sym, name: nam, owner, eip1967Implementation: impl,
    capabilityFlags, mutatingSelectors,
  };
}

/** Format the classification as the compact lines shared by --classify and the wizard. */
export function formatClassification(reads: ClassificationReads, c: Classification): string[] {
  const lines: string[] = [];
  lines.push(chalk.bold.white(
    `  Contract:  ${reads.name ?? "unknown"}${reads.symbol ? ` (${reads.symbol})` : ""} · ` +
    `${reads.isB20 ? "B20 precompile (0xef)" : `${reads.codeBytes} bytes`} · ${c.family} [${c.confidence}]`
  ));
  lines.push(`  Tags:      ${c.tags.length ? c.tags.join(", ") : "none"}`);
  if (reads.eip1967Implementation) lines.push(chalk.gray(`  Proxy:     implementation ${reads.eip1967Implementation}`));
  if (reads.mutatingSelectors.length) lines.push(chalk.gray(`  Callable:  ${reads.mutatingSelectors.slice(0, 8).join(", ")}`));
  for (const n of c.notes) lines.push(chalk.gray(`  Note:      ${n}`));
  lines.push(chalk.green(`  Route:     ${c.routing[0] ?? "none"}`));
  for (const r of c.routing.slice(1)) lines.push(chalk.gray(`             ${r}`));
  return lines;
}

export function parseClassifyArgs(argv: string[]): { address: string; chain: string | null; rpc: string[] } {
  let chain: string | null = null;
  const rpc: string[] = [];
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--chain") {
      const raw = argv[++i];
      if (!raw || raw.startsWith("-")) throw new Error("--chain requires a value.");
      chain = raw.toLowerCase();
    } else if (a === "--rpc") {
      const raw = argv[++i];
      if (!raw || raw.startsWith("-")) throw new Error("--rpc requires a value.");
      rpc.push(raw);
    } else if (a.startsWith("-") && a.length > 1) throw new Error(`Unknown --classify option: ${a}`);
    else positional.push(a);
  }
  if (positional.length >= 3 && positional[1].toLowerCase() === "on") {
    chain ??= positional[2].toLowerCase();
    positional.splice(1, 2);
  }
  const address = positional[0] ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("--classify requires a contract address (0x + 40 hex).");
  chain ??= process.env.CHAIN?.trim().toLowerCase() || null;
  if (!chain) throw new Error("--classify requires an explicit --chain <key> (or \"<ca> on <chain>\").");
  return { address: address.toLowerCase(), chain, rpc };
}

export async function runClassifyCli(
  args: string[],
  onResult?: (verdict: Classification, opts: { address: string; chain: ChainProfile }) => void | Promise<void>
): Promise<number> {
  let opts;
  try { opts = parseClassifyArgs(args); }
  catch (e: any) { console.error(chalk.red(`\n❌ ${e?.message ?? e}\n`)); return 2; }
  const chain = resolveChain(opts.chain);
  if (!chain) {
    console.error(chalk.red(`❌ Unknown chain "${opts.chain}". Known: ${CHAINS.map((c) => c.key).join(", ")}\n`));
    return 2;
  }
  const urls = resolveRpcsForChain(chain.key, opts.rpc).urls;
  let readUrl: string | null = null;
  for (const u of urls.slice(0, 4)) {
    try {
      if (Number(BigInt(await rpcCall<string>(u, "eth_chainId", [], CALL_TIMEOUT_MS))) === chain.chainId) {
        readUrl = u; break;
      }
    } catch (e) { swallow(e, "classify.ts:runClassifyCli");}
  }
  if (!readUrl) {
    console.error(chalk.red(`\n❌ No RPC served ${chain.name} (chain id ${chain.chainId}). Nothing was sent.\n`));
    return 1;
  }
  console.log(chalk.bold.white(`\nClassify — ${chain.name} (${chain.key})`));
  console.log(chalk.gray(`  Address:   ${opts.address}`));
  const reads = await classifyContract(opts.address, chain, [readUrl, ...urls.filter((u) => u !== readUrl)]);
  const verdict = buildClassification(reads);
  for (const line of formatClassification(reads, verdict)) console.log(line);
  if (onResult) {
    await onResult(verdict, { address: opts.address, chain });
  } else {
    console.log(chalk.gray("  Read-only — no wallet loaded, nothing signed or sent.\n"));
  }
  return verdict.family === "unknown" ? 1 : 0;
}
