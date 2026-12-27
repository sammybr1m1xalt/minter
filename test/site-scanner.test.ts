import { describe, expect, it } from "vitest";
import {
  CURRENCY_SENTINELS,
  expandApiPaths,
  extractAddressOccurrences,
  extractAddresses,
  extractApiPaths,
  extractScriptUrls,
  isHighConfidenceApiPath,
  isJunkAddress,
  rankCandidates,
  scanHtml,
  scriptBodies,
} from "../src/site-scanner";

const A = "0x2291D812Ed5C2bc1120add9174d0BBE42Ae8E833"; // ScrapCage packs
const B = "0xb0444cd886b6a72daaf6a5b304ec4284cec9384f"; // a wallet
const WETH = "0x4200000000000000000000000000000000000006";

describe("isJunkAddress", () => {
  it("rejects padding, repeated nibbles and periodic patterns", () => {
    expect(isJunkAddress("0x" + "0".repeat(40))).toBe(true);
    expect(isJunkAddress("0x" + "f".repeat(40))).toBe(true);
    expect(isJunkAddress("0x" + "8e3".repeat(14).slice(0, 40))).toBe(true);
  });

  it("rejects well-known bytecode prologues", () => {
    // 0x6080604052 is the classic Solidity preamble, seen as an "address" in
    // minified bundles.
    expect(isJunkAddress("0x6080604052" + "ab".repeat(15))).toBe(true);
  });

  it("keeps a real address", () => {
    expect(isJunkAddress(A)).toBe(false);
  });

  it("is not a length test: a 39-char string is simply not an address", () => {
    expect(isJunkAddress("0x" + "a".repeat(39))).toBe(false);
  });
});

describe("address extraction", () => {
  it("dedupes for the list but counts repeats for the ranking", () => {
    const html = `<p>${A}</p><p>${A}</p><p>${B}</p>`;
    expect(extractAddresses(html)).toHaveLength(2);
    const counts = extractAddressOccurrences(html);
    expect(counts.get(A.toLowerCase())).toBe(2);
    expect(counts.get(B.toLowerCase())).toBe(1);
  });

  it("counts case-insensitively under one key", () => {
    const counts = extractAddressOccurrences(`${A} ${A.toLowerCase()}`);
    expect(counts.size).toBe(1);
    expect([...counts.values()][0]).toBe(2);
  });

  it("drops padding from both views", () => {
    expect(extractAddresses("0x" + "0".repeat(40))).toEqual([]);
    expect(extractAddressOccurrences("0x" + "f".repeat(40)).size).toBe(0);
  });
});

describe("scriptBodies", () => {
  it("returns the body of each inline script and skips empty ones", () => {
    const html = `<script>var a = "${A}";</script><script src="/x.js"></script>`;
    const bodies = scriptBodies(html);
    // A src-only tag has no body — it is a fetch target, not inline code.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(A);
  });
});

describe("extractScriptUrls", () => {
  it("resolves relative and protocol-relative URLs against the page", () => {
    const html = `
      <script src="/assets/index-abc.js"></script>
      <script src="//scrapcage.com/assets/other.js"></script>`;
    const urls = extractScriptUrls(html, "https://scrapcage.com/#/pulls");
    expect(urls).toContain("https://scrapcage.com/assets/index-abc.js");
    expect(urls).toContain("https://scrapcage.com/assets/other.js");
  });

  it("ignores other origins and non-JS assets", () => {
    const html = `
      <script src="https://cdn.example.com/lib.js"></script>
      <script src="/assets/style.css"></script>`;
    expect(extractScriptUrls(html, "https://scrapcage.com/")).toEqual([]);
  });
});

describe("API path extraction", () => {
  it("finds quoted paths, absolute endpoints and template prefixes", () => {
    const js = `
      fetch("/api/packs");
      fetch("https://api.other.com/v1/drops");
      const u = \`/api/wallet-pulls/\${addr}\`;`;
    const paths = extractApiPaths(js, "https://scrapcage.com");
    expect(paths).toContain("/api/packs");
    expect(paths).toContain("https://api.other.com/v1/drops");
    expect(paths.some((p) => p.startsWith("/api/wallet-pulls"))).toBe(true);
  });

  it("drops asset and source-map paths", () => {
    const paths = extractApiPaths(`import("/assets/chunk-1.js"); fetch("/api/ready");`, "https://x.test");
    expect(paths.some((p) => p.includes("/assets/"))).toBe(false);
    expect(paths).toContain("/api/ready");
  });

  it("expands a template path with the page slug and its suffixes", () => {
    const expanded = expandApiPaths(["/api/campaigns/drops/:slug"], "https://site.test/drops/cool-cats");
    expect(expanded).toContain("/api/campaigns/drops/cool-cats");
    expect(expanded.some((p) => p.endsWith("/cool-cats"))).toBe(true);
  });

  it("knows an API prefix from an asset path", () => {
    expect(isHighConfidenceApiPath("/api/packs")).toBe(true);
    // A CDN bundle is NOT a data endpoint: the prefix list is a route test.
    expect(isHighConfidenceApiPath("https://cdn.test/assets/x.js")).toBe(false);
    expect(isHighConfidenceApiPath("/favicon.ico")).toBe(false);
  });
});

describe("rankCandidates", () => {
  const occurrences = new Map([
    [A.toLowerCase(), 9],
    [B.toLowerCase(), 1],
    [WETH.toLowerCase(), 4],
  ]);

  it("ranks a contract-looking address above a wallet", () => {
    const ranked = rankCandidates(
      [{ address: A, key: "contractAddress" }],
      [A.toLowerCase()],
      [A.toLowerCase()],
      [],
      occurrences
    );
    expect(ranked[0].address.toLowerCase()).toBe(A.toLowerCase());
    expect(ranked.every((c) => c.address.toLowerCase() !== B.toLowerCase())).toBe(true);
  });

  it("excludes currency sentinels — a wrapped-native is never the collection", () => {
    const ranked = rankCandidates(
      [{ address: WETH, key: "contractAddress" }],
      [WETH.toLowerCase()],
      [WETH.toLowerCase()],
      [],
      occurrences
    );
    expect(ranked.map((c) => c.address.toLowerCase())).not.toContain(WETH.toLowerCase());
    expect(CURRENCY_SENTINELS.has(WETH.toLowerCase())).toBe(true);
  });
});

describe("scanHtml", () => {
  it("reports an empty page as empty rather than as a failed scan", () => {
    const got = scanHtml("<html><body>nothing here</body></html>");
    expect(got.empty).toBe(true);
    expect(got.totalFound).toBe(0);
  });

  it("finds the contract address a page is about", () => {
    const html = `<html><body>
      <div data-contract-address="${A}"></div>
      <p>Connected wallet ${B}</p>
    </body></html>`;
    const got = scanHtml(html);
    expect(got.empty).toBe(false);
    expect(got.candidates[0]?.address.toLowerCase()).toBe(A.toLowerCase());
  });

  it("decodes a base64 JSON payload that hides the address", () => {
    const json = JSON.stringify({ contractAddress: A });
    const b64 = Buffer.from(json, "utf8").toString("base64");
    const got = scanHtml(`<html><body><img src="data:application/json;base64,${b64}"></body></html>`);
    expect(got.candidates.map((c) => c.address.toLowerCase())).toContain(A.toLowerCase());
  });
});
