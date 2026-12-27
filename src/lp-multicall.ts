// Shared Multicall3 aggregate3 fan-out for LP discovery and inspection.
// One batched eth_call sent to every configured endpoint; the first answer wins,
// a short grace window lets slower endpoints land for comparison, and the reply
// from the highest block is authoritative. Coverage and disagreement are
// reported rather than silently choosing one node.

import { Interface } from "ethers";
import { MULTICALL3 } from "./hot-multicall";
import { swallow } from "./swallow";

export const MC = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)",
]);

export interface CallSpec {
  key: string;
  to: string;
  iface: Interface;
  fn: string;
  args?: unknown[];
}

export interface Aggregated {
  reads: Record<string, any[]>;
  coverage: string;
  disagreement: boolean;
}

export const hexNum = (h: unknown): number | null => {
  if (typeof h !== "string" || !/^0x[0-9a-f]+$/i.test(h)) return null;
  const n = Number(BigInt(h));
  return Number.isSafeInteger(n) ? n : null;
};

const sleep = (ms: number): Promise<null> =>
  new Promise((r) => setTimeout(() => r(null), ms));

export async function mcAggregate(
  urls: string[], specs: CallSpec[], timeoutMs: number
): Promise<Aggregated> {
  if (!specs.length) return { reads: {}, coverage: `0/${urls.length} answered`, disagreement: false };
  const calls = specs.map((s) => ({
    target: s.to, allowFailure: true, callData: s.iface.encodeFunctionData(s.fn, s.args ?? []),
  }));
  const payload = [
    { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: MULTICALL3, data: MC.encodeFunctionData("aggregate3", [calls]) }, "latest"] },
    { jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] },
  ];
  const attempts = urls.map(async (url) => {
    try {
      const res = await fetch(
        url.startsWith("wss://") ? `https://${url.slice(5)}`
          : url.startsWith("ws://") ? `http://${url.slice(4)}` : url,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        }
      );
      if (!res.ok) return null;
      const body: any = await res.json();
      if (!Array.isArray(body)) return null;
      const call = body.find((r: any) => r.id === 1);
      const head = body.find((r: any) => r.id === 2);
      if (!call?.result || typeof call.result !== "string") return null;
      return { raw: call.result, block: hexNum(head?.result), url };
    } catch (e) {
      swallow(e, "lp-multicall.ts:mcAggregate");
      return null;
    }
  });
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), timeoutMs));
  if (typeof (timeout as any).unref === "function") (timeout as any).unref?.();
  attempts.forEach((p) => p.catch(() => null));
  const first = await Promise.race([
    ...attempts.map((p) => p.then((v) => v || new Promise<never>(() => {}))),
    timeout,
  ]);
  if (!first) return { reads: {}, coverage: `0/${urls.length} answered`, disagreement: false };
  await sleep(350);
  const answers = (await Promise.all(attempts)).filter((a): a is { raw: string; block: number | null; url: string } => a != null);
  answers.sort((a, b) => (b.block ?? -1) - (a.block ?? -1));
  let out: any[];
  try {
    out = MC.decodeFunctionResult("aggregate3", answers[0].raw)?.[0];
  } catch (e) {
    swallow(e, "lp-multicall.ts:answers");
    return { reads: {}, coverage: `${answers.length}/${urls.length} answered`, disagreement: true };
  }
  const reads: Record<string, any[]> = {};
  specs.forEach((s, i) => {
    try {
      if (out[i]?.success && typeof out[i].returnData === "string") {
        reads[s.key] = s.iface.decodeFunctionResult(s.fn, out[i].returnData) as any[];
      }
    } catch (e) { swallow(e, "lp-multicall.ts:answers"); /* allowFailure: one missing getter must not lose the others */ }
  });
  return {
    reads,
    coverage: `${answers.length}/${urls.length} answered`,
    disagreement: new Set(answers.map((a) => a.raw)).size > 1,
  };
}
