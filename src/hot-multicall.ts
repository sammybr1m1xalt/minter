// One batched enrichment read per --hot row.
//
// A hot table used to cost ~20 separate eth_calls per row (name, screen, price,
// limit getters), which is what tripped rate limits and produced rows where
// only some fields read `unknown`. This packs every view getter we control into
// a single Multicall3 `aggregate3` call, then sends that ONE call to every
// configured endpoint. The first answer wins immediately; a short grace window
// lets the others land so we can compare them. The reply from the highest block
// is authoritative, and disagreement is reported instead of silently choosing.
//
// Only enrichment is batched here. The log scan and the contract screen are
// unchanged; where Multicall3 is not deployed the caller falls back to the
// original per-getter reads.

import { Interface } from "ethers";
import { deriveHotLimit, type HotLimit, type HotLimitReads } from "./hot-limits";
import { SEADROP_ADDRESS } from "./seadrop-public";
import { swallow } from "./swallow";

export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";

const MC = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)",
]);
const COL = new Interface([
  "function name() view returns (string)",
  "function walletLimit() view returns (uint256)",
  "function maxPerWallet() view returns (uint256)",
  "function allowlistLimit() view returns (uint256)",
  "function mintedBy(address) view returns (uint256)",
  "function numberMinted(address) view returns (uint256)",
]);
const SEA = new Interface([
  "function getPublicDrop(address nftContract) view returns (tuple(uint80 mintPrice,uint48 startTime,uint48 endTime,uint16 maxTotalMintableByWallet,uint16 feeBps,bool restrictFeeRecipients))",
]);

interface CallSpec {
  key: string;
  fn: string;
  to: string;
  iface: Interface;
  data: string;
}

export interface HotRowBatch {
  /** False when no endpoint could serve the aggregate3 call — use the old path. */
  ok: boolean;
  name: string | null;
  seadropCap: number | null;
  /** Authoritative SeaDrop mint price, or null when the drop is unset/unreadable. */
  dropPrice: bigint | null;
  reads: HotLimitReads;
  limit: HotLimit;
  /** e.g. "3/4 answered" — printed in the table's flags. */
  coverage: string;
  disagreement: boolean;
  servedBy: string | null;
}

const emptyBatch = (urls: number): HotRowBatch => ({
  ok: false,
  name: null,
  seadropCap: null,
  dropPrice: null,
  reads: {},
  limit: deriveHotLimit("", null, null, {}),
  coverage: `0/${urls} answered`,
  disagreement: false,
  servedBy: null,
});

function httpUrl(url: string): string {
  if (/^wss:\/\//i.test(url)) return `https://${url.slice(5)}`;
  if (/^ws:\/\//i.test(url)) return `http://${url.slice(4)}`;
  return url;
}

const hexNum = (hex: unknown): number | null => {
  if (typeof hex !== "string" || !/^0x[0-9a-f]+$/i.test(hex)) return null;
  const n = Number(BigInt(hex));
  return Number.isSafeInteger(n) ? n : null;
};

const num = (v: unknown): number | null => {
  if (v == null) return null;
  try {
    const raw = Array.isArray(v) ? v[0] : v;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch (e) {
    swallow(e, "hot-multicall.ts:num");
    return null;
  }
};

const sleep = (ms: number): Promise<null> =>
  new Promise((resolve) => setTimeout(() => resolve(null), ms));

interface Answer {
  url: string;
  raw: string;
  block: number | null;
}

async function post(url: string, payload: unknown, timeoutMs: number): Promise<Answer | null> {
  try {
    const res = await fetch(httpUrl(url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body: any = await res.json();
    if (!Array.isArray(body)) return null;
    const call = body.find((r: any) => r.id === 1);
    const head = body.find((r: any) => r.id === 2);
    if (!call?.result || typeof call.result !== "string") return null;
    return { url, raw: call.result, block: hexNum(head?.result) };
  } catch (e) {
    swallow(e, "hot-multicall.ts:post");
    return null;
  }
}

function decode(raw: string, specs: CallSpec[]): Record<string, any> {
  const out = MC.decodeFunctionResult("aggregate3", raw)?.[0];
  if (!Array.isArray(out)) return {};
  const reads: Record<string, any> = {};
  specs.forEach((spec, i) => {
    try {
      if (!out[i]?.success || typeof out[i].returnData !== "string") return;
      reads[spec.key] = spec.iface.decodeFunctionResult(spec.fn, out[i].returnData);
    } catch (e) {
      swallow(e, "hot-multicall.ts:decode");
      // allowFailure means one missing getter must not lose the other reads.
    }
  });
  return reads;
}

export interface ReadHotRowBatchOptions {
  timeoutMs?: number;
  /** How long to wait for slower endpoints after the first answer lands. */
  graceMs?: number;
}

/**
 * Batch one row's view reads, fan the single call out to every endpoint, and
 * return the answer from the freshest block. Disagreements are surfaced.
 */
export async function readHotRowBatch(
  address: string,
  from: string | null,
  urls: string[],
  opts: ReadHotRowBatchOptions = {}
): Promise<HotRowBatch> {
  if (!urls.length) return emptyBatch(0);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const graceMs = opts.graceMs ?? 1500;

  const specs: CallSpec[] = [
    { key: "name", fn: "name", to: address, iface: COL, data: COL.encodeFunctionData("name") },
    { key: "walletLimit", fn: "walletLimit", to: address, iface: COL, data: COL.encodeFunctionData("walletLimit") },
    { key: "maxPerWallet", fn: "maxPerWallet", to: address, iface: COL, data: COL.encodeFunctionData("maxPerWallet") },
    { key: "allowlistLimit", fn: "allowlistLimit", to: address, iface: COL, data: COL.encodeFunctionData("allowlistLimit") },
  ];
  if (from) {
    specs.push(
      { key: "mintedBy", fn: "mintedBy", to: address, iface: COL, data: COL.encodeFunctionData("mintedBy", [from]) },
      { key: "numberMinted", fn: "numberMinted", to: address, iface: COL, data: COL.encodeFunctionData("numberMinted", [from]) }
    );
  }
  specs.push({
    key: "getPublicDrop",
    fn: "getPublicDrop",
    to: SEADROP_ADDRESS,
    iface: SEA,
    data: SEA.encodeFunctionData("getPublicDrop", [address]),
  });

  const data = MC.encodeFunctionData("aggregate3", [
    specs.map((s) => ({ target: s.to, allowFailure: true, callData: s.data })),
  ]);
  const payload = [
    { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: MULTICALL3, data }, "latest"] },
    { jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] },
  ];
  const attempts = urls.map((url) => post(url, payload, timeoutMs));

  // First usable answer, bounded by the overall timeout.
  // A failed attempt must not win the race: map null to a promise that never
  // settles, so only a real answer (or the overall timeout) can be first.
  const first: Answer | null = await Promise.race([
    ...attempts.map((p) => p.then((v) => v || new Promise<never>(() => {}))),
    sleep(timeoutMs),
  ]);
  if (!first) return emptyBatch(urls.length);
  // Give the others a short, bounded grace window to improve coverage.
  await sleep(Math.min(graceMs, Math.max(0, timeoutMs - 200)));
  const settled = await Promise.all(
    attempts.map((p) => Promise.race([p, sleep(1).then(() => null)]))
  );
  const answers = settled.filter((a): a is Answer => a != null);
  // Highest block wins; url order breaks ties (private endpoints come first).
  answers.sort((a, b) => (b.block ?? -1) - (a.block ?? -1));
  const winner = answers[0];
  const reads = decode(winner.raw, specs);

  const distinct = new Set(answers.map((a) => a.raw));
  const rawName = reads.name?.[0];
  const name = typeof rawName === "string" && rawName.trim() ? rawName.trim().slice(0, 40) : null;
  const drop = reads.getPublicDrop?.[0];
  let seadropCap: number | null = null;
  let dropPrice: bigint | null = null;
  if (drop) {
    const price = BigInt(drop.mintPrice ?? 0n);
    const start = Number(drop.startTime ?? 0);
    const end = Number(drop.endTime ?? 0);
    const cap = num(drop.maxTotalMintableByWallet);
    // An unset mapping decodes to all zeros; that is "no drop", not a free one.
    if (!(start === 0 && end === 0 && (cap ?? 0) === 0)) {
      seadropCap = cap;
      dropPrice = price;
    }
  }

  const limitReads: HotLimitReads = {
    walletLimit: num(reads.walletLimit?.[0]),
    maxPerWallet: num(reads.maxPerWallet?.[0]),
    allowlistLimit: num(reads.allowlistLimit?.[0]),
    mintedBy: num(reads.mintedBy?.[0]),
    numberMinted: num(reads.numberMinted?.[0]),
  };

  return {
    ok: true,
    name,
    seadropCap,
    dropPrice,
    reads: limitReads,
    limit: deriveHotLimit(address, from, seadropCap, limitReads),
    coverage: `${answers.length}/${urls.length} answered`,
    disagreement: distinct.size > 1,
    servedBy: winner.url,
  };
}
