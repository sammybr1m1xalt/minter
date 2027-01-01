// ── Every phase, reported; then the one the operator picks ──────────────────
//
// A Scatter collection publishes its phases as a list, and a wallet is usually
// eligible for more than one at once. The tool used to choose ONE — cheapest
// first — and treat that choice as the answer. On a live drop with two public
// phases ("free mint", 500/500 claimed; "public", 0/1427, live at 0.00306 ETH)
// that meant the run ended on
//
//   ✗ "free mint" does not have 1 left (list limit 500, 500 minted).
//
// while the live phase one row below was never tried, in the TUI and the window
// alike. The fix is not "fall through silently": which phase to mint from is the
// operator's decision — a free phase that is gone and a paid one that is open are
// both "live", and the money is theirs. So the tool now prints every phase with
// its real state (status, price, phase cap, wallet cap, eligibility) and asks,
// exactly like the OpenSea phase inventory does.
//
// The shapes below are the live ones, read from api.scatter.art/v1 and from
// listSupply/minted on chain 1 for collection 0xc9D235e4…80ec on 2027-01-01.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { listStatus, matchList, rankLists, type ScatterList } from "../src/scatter";
import {
  chooseScatterPhase,
  planScatterWait,
  runtimePhaseStatus,
  type ScatterPhaseReport,
} from "../src/scatter-mint";

const ROOT = path.join(__dirname, "..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const NOW = Date.parse("2027-01-01T13:19:34Z");

function list(over: Partial<ScatterList>): ScatterList {
  return {
    id: "id",
    name: "phase",
    root: "0x" + "0".repeat(64),
    address: "0xc9D235e4255B575dB2C9bd11Ff3bc805030C80ec",
    token_price: "0",
    currency_address: "0x0000000000000000000000000000000000000000",
    currency_symbol: "ETH",
    decimals: 18,
    start_time: "2027-01-01T11:00:00.000Z",
    end_time: null,
    wallet_limit: 5,
    list_limit: 500,
    unit_size: 1,
    ...over,
  };
}

// The two live phases of the drop, exactly as the API returned them.
const FREE = list({ id: "ugqpzsexybssedpltlvzuqhr", name: "free mint", token_price: "0", wallet_limit: 5, list_limit: 500, start_time: "2027-01-01T11:00:00.000Z" });
const PUBLIC = list({ id: "bbnwysmslacrj0kr3gvlm0d6", name: "public", root: "0x" + "0".repeat(63) + "1", token_price: "0.00306", wallet_limit: 15, list_limit: 1427, start_time: "2027-01-01T11:20:00.000Z" });

function report(over: Partial<ScatterPhaseReport> & { list: ScatterList }): ScatterPhaseReport {
  return {
    index: 1,
    window: "live",
    status: "sold-out",
    statusLabel: "SOLD OUT — window open, 500/500 claimed",
    statusEvidence: "phase allocation used up (500/500)",
    windowLabel: "…",
    priceLabel: "free",
    currencySymbol: "ETH",
    walletLimit: 5,
    listLimit: 500,
    listMinted: 500,
    listLeft: 0,
    walletMinted: 0,
    walletCanMint: 0,
    eligible: true,
    usable: false,
    reason: "phase allocation used up (500/500)",
    ...over,
  };
}

describe("the status is what the phase is doing now, not what the clock says", () => {
  const openWindow = listStatus(FREE, NOW); // LIVE (open-ended) by the clock alone

  it("calls a live-by-the-clock phase SOLD OUT once its allocation is gone", () => {
    // This is the pilk free phase: the old report printed
    //   Status: LIVE (open-ended)
    // above "500/500 used — 0 left".
    const rt = runtimePhaseStatus({
      window: openWindow, listLimit: 500, listMinted: 500,
      walletLimit: 5, walletMinted: 0, requested: 1, collectionMintedOut: false,
    });
    expect(rt.status).toBe("sold-out");
    expect(rt.label).toContain("SOLD OUT");
    expect(rt.label).toContain("500/500");
    expect(rt.label).not.toContain("LIVE —");
  });

  it("distinguishes the wallet's own cap from the phase's", () => {
    const rt = runtimePhaseStatus({
      window: openWindow, listLimit: 500, listMinted: 10,
      walletLimit: 5, walletMinted: 5, requested: 1, collectionMintedOut: false,
    });
    expect(rt.status).toBe("wallet-exhausted");
    expect(rt.label).toContain("this wallet has taken 5/5");
  });

  it("says LIVE with the real numbers when there is room", () => {
    const rt = runtimePhaseStatus({
      window: openWindow, listLimit: 1427, listMinted: 3,
      walletLimit: 15, walletMinted: 0, requested: 1, collectionMintedOut: false,
    });
    expect(rt.status).toBe("live");
    expect(rt.label).toContain("1424 of 1427 left");
    expect(rt.label).toContain("15 for this wallet");
  });

  it("keeps a future phase NOT YET LIVE and a closed one ENDED", () => {
    const soon = runtimePhaseStatus({
      window: listStatus(list({ start_time: new Date(NOW + 60_000).toISOString() }), NOW),
      listLimit: 100, listMinted: 0, walletLimit: 5, walletMinted: 0, requested: 1, collectionMintedOut: false,
    });
    expect(soon.status).toBe("not-yet-live");
    expect(soon.label).toContain("NOT YET LIVE");

    const gone = runtimePhaseStatus({
      window: listStatus(list({ start_time: "2027-01-01T09:00:00.000Z", end_time: "2027-01-01T10:00:00.000Z" }), NOW),
      listLimit: 100, listMinted: 0, walletLimit: 5, walletMinted: 0, requested: 1, collectionMintedOut: false,
    });
    expect(gone.status).toBe("ended");
    expect(gone.label).toContain("ENDED");
  });

  it("says MINTED OUT when the collection is at max supply", () => {
    const rt = runtimePhaseStatus({
      window: openWindow, listLimit: null, listMinted: 0,
      walletLimit: null, walletMinted: 0, requested: 1, collectionMintedOut: true,
    });
    expect(rt.status).toBe("minted-out");
  });

  it("refuses to call a phase LIVE when the claimed count could not be read", () => {
    const rt = runtimePhaseStatus({
      window: openWindow, listLimit: 500, listMinted: null,
      walletLimit: 5, walletMinted: null, requested: 1, collectionMintedOut: false,
    });
    expect(rt.status).toBe("unknown");
    expect(rt.label).not.toContain("LIVE —");
  });

  it("says how short it is when the phase has less than the quantity asked for", () => {
    const rt = runtimePhaseStatus({
      window: openWindow, listLimit: 100, listMinted: 98,
      walletLimit: 15, walletMinted: 0, requested: 5, collectionMintedOut: false,
    });
    expect(rt.status).toBe("live");
    expect(rt.label).toContain("only 2 mintable");
    expect(rt.label).toContain("fewer than the 5 requested");
  });
});

describe("a phase's status is a fact, not a colour", () => {
  it("calls a phase with no end time LIVE, not ended", () => {
    const s = listStatus(FREE, NOW);
    expect(s.status).toBe("live");
    expect(s.open).toBe(true);
    expect(s.label).toContain("LIVE");
    expect(s.label).toContain("open-ended");
  });

  it("says how long until a phase that has not opened", () => {
    const soon = list({ start_time: new Date(NOW + 90_000).toISOString() });
    const s = listStatus(soon, NOW);
    expect(s.status).toBe("not-yet-live");
    expect(s.open).toBe(false);
    expect(s.label).toMatch(/opens in 1\.5min/);
  });

  it("calls a phase whose end has passed ended, and names when", () => {
    const gone = list({ start_time: "2027-01-01T09:00:00.000Z", end_time: "2027-01-01T10:00:00.000Z" });
    const s = listStatus(gone, NOW);
    expect(s.status).toBe("ended");
    expect(s.open).toBe(false);
    expect(s.label).toContain("ended");
  });

  it("admits an unknown window instead of guessing LIVE", () => {
    const s = listStatus(list({ start_time: null, end_time: null }), NOW);
    expect(s.status).toBe("unknown");
    expect(s.label).toContain("unknown");
  });
});

describe("the ranking is a preference, and now returns every list", () => {
  it("still puts the free phase first, because that is what a person would want", () => {
    const ranked = rankLists([PUBLIC, FREE], NOW);
    expect(ranked.map((l) => l.name)).toEqual(["free mint", "public"]);
  });

  it("keeps the phase that cannot mint in the ranking, so it can be reported", () => {
    // The old pickBestList returned ranked[0] only — the exhausted free phase —
    // and the caller treated that as "there is nothing to mint here".
    expect(rankLists([PUBLIC, FREE], NOW)).toHaveLength(2);
  });
});

describe("picking a phase", () => {
  const reports = [
    report({ index: 1, list: FREE }),
    report({
      index: 2, list: PUBLIC, priceLabel: "0.00306 ETH", walletLimit: 15, listLimit: 1427,
      listMinted: 0, listLeft: 1427, walletMinted: 0, walletCanMint: 15,
      window: "live", status: "live",
      statusLabel: "LIVE — 1427 of 1427 left, 15 for this wallet",
      statusEvidence: "1427 of 1427 left, 15 for this wallet",
      usable: true, reason: null,
    }),
  ];

  it("does NOT pick a phase when nobody can be asked — it names the choice", async () => {
    // "public" is the only phase that can mint here, and the tool still refuses:
    // a phase costs money, and quietly deciding "there was only one" is the tool
    // making the operator's choice for them.
    const got = await chooseScatterPhase({ reports, interactive: false });
    expect("error" in got).toBe(true);
    if ("error" in got) {
      expect(got.needsChoice).toBe(true);
      expect(got.error).toContain("only phase that can mint");
      expect(got.error).toContain("--phase 2");
      expect(got.error).toContain("Nothing was sent");
    }
  });

  it("lists every candidate when several can mint headlessly", async () => {
    const second = report({
      index: 3, list: list({ id: "x", name: "allowlist", token_price: "0.001" }),
      usable: true, reason: null, status: "live", statusLabel: "LIVE", statusEvidence: "…",
    });
    const got = await chooseScatterPhase({ reports: [...reports, second], interactive: false });
    expect("error" in got).toBe(true);
    if ("error" in got) {
      expect(got.error).toContain("2 phases can mint right now");
      expect(got.error).toContain("[2] public");
      expect(got.error).toContain("[3] allowlist");
    }
  });

  it("still asks, and still honours the answer, when a terminal is attached", async () => {
    const got = await chooseScatterPhase({ reports, interactive: true, ask: async () => "2" });
    expect("report" in got && got.report.list.name).toBe("public");
  });

  it("honours --phase by number", async () => {
    const got = await chooseScatterPhase({ reports, spec: "2", interactive: false });
    expect("report" in got && got.report.index).toBe(2);
  });

  it("honours --phase by name, case-insensitively", async () => {
    const got = await chooseScatterPhase({ reports, spec: "PUBLIC", interactive: false });
    expect("report" in got && got.report.list.name).toBe("public");
  });

  it("refuses a phase that cannot mint, and says why", async () => {
    const got = await chooseScatterPhase({ reports, spec: "free mint", interactive: false });
    expect("error" in got).toBe(true);
    if ("error" in got) expect(got.error).toContain("allocation used up");
  });

  it("refuses when nothing can mint, naming every phase's reason", async () => {
    const got = await chooseScatterPhase({
      reports: [report({ index: 1, list: FREE }), report({ index: 2, list: PUBLIC, reason: "opens in 9.0min", usable: false })],
      interactive: false,
    });
    expect("error" in got).toBe(true);
    if ("error" in got) {
      expect(got.error).toContain("free mint");
      expect(got.error).toContain("public");
    }
  });

  it("re-prompts on an unusable answer instead of minting the wrong phase", async () => {
    const answers = ["free mint", "2"];
    let asked = 0;
    const got = await chooseScatterPhase({
      reports,
      interactive: true,
      ask: async () => answers[asked++],
    });
    expect(asked).toBe(2);
    expect("report" in got && got.report.list.name).toBe("public");
  });

  it("takes the default on a bare Enter", async () => {
    const got = await chooseScatterPhase({ reports, interactive: true, ask: async () => "" });
    expect("report" in got && got.report.list.name).toBe("public");
  });
});

describe("naming a phase by what was typed", () => {
  it("accepts an exact name, a unique fragment, and an index", () => {
    expect(matchList([FREE, PUBLIC], "public")).toHaveProperty("list");
    expect(matchList([FREE, PUBLIC], "pub")).toHaveProperty("list");
    expect(matchList([FREE, PUBLIC], "1")).toHaveProperty("list");
  });

  it("refuses an ambiguous fragment rather than picking one", () => {
    const a = list({ name: "whitelist early" });
    const b = list({ name: "whitelist late" });
    const got = matchList([a, b], "whitelist");
    expect("error" in got).toBe(true);
    if ("error" in got) expect(got.error).toContain("matches 2 phases");
  });

  it("lists the phases it knows when the name is wrong", () => {
    const got = matchList([FREE, PUBLIC], "cheap");
    expect("error" in got).toBe(true);
    if ("error" in got) expect(got.error).toContain("free mint");
  });

  it("refuses an index outside the report", () => {
    const got = matchList([FREE, PUBLIC], "7");
    expect("error" in got).toBe(true);
    if ("error" in got) expect(got.error).toContain("out of range");
  });
});

describe("the report is what both surfaces print, and the choice is pinned", () => {
  it("prints status, price, phase cap, wallet cap and eligibility for every phase", () => {
    const q = src("src/scatter-mint.ts");
    for (const line of ["Status:", "Price:", "Allocation:", "You can mint:", "✓ eligible", "Not usable:"]) {
      expect(q).toContain(line);
    }
  });

  it("is printed and then chosen in the CLI and in the wizard alike", () => {
    for (const file of ["src/scatter-mint.ts", "src/wizard.ts"]) {
      const body = src(file);
      expect(body).toContain("reportScatterPhases(");
      expect(body).toContain("printScatterPhases(");
      expect(body).toContain("chooseScatterPhase(");
      // The plan must be pinned to the chosen phase, or a later fall-through
      // could mint a phase the operator declined.
      expect(body).toContain("onlyListId:");
    }
  });

  it("does not silently fall through past a phase the operator chose", () => {
    const q = src("src/scatter-mint.ts");
    expect(q).toContain("args.onlyListId");
    expect(q).toContain("filter((l) => l.id === args.onlyListId)");
  });

  it("honours --max-price, which the window has always offered", () => {
    const cli = src("src/index.ts");
    expect(cli).toContain('a === "--phase"');
    expect(cli).toContain('a === "--yes"');
    expect(cli).toContain("phase: flags.phase");
    const sm = src("src/scatter-mint.ts");
    expect(sm).toContain("parsePriceSpec(opts.maxPrice");
    expect(sm).toContain("per NFT ceiling");
  });
});

// ── Scheduling ──────────────────────────────────────────────────────────────
// "It auto-fired" was the bug report: --at and --when-open were parsed, passed to
// the FCFS/OpenSea branch, and never reached Scatter at all, so pointing the tool
// at a drop whose only usable phase opened later minted immediately (or refused)
// with no way to say "wait".
describe("scheduling a phase that has not opened", () => {
  const future = (mins: number) => new Date(NOW + mins * 60_000).toISOString();

  const soldOut = report({ index: 1, list: FREE });
  const openNow = report({
    index: 2, list: PUBLIC, usable: true, reason: null, status: "live",
    statusLabel: "LIVE — 1427 of 1427 left, 15 for this wallet", statusEvidence: "…",
    listMinted: 0, listLeft: 1427, walletCanMint: 15, walletLimit: 15, listLimit: 1427,
  });
  const later = report({
    index: 3, list: list({ id: "later", name: "allowlist", start_time: future(30), token_price: "0.001" }),
    status: "not-yet-live", statusLabel: "NOT YET LIVE — opens in 30.0min",
    statusEvidence: "opens in 30.0min", usable: false, reason: "opens in 30.0min",
  });
  const soon = report({
    index: 4, list: list({ id: "soon", name: "early", start_time: future(5), token_price: "0.002" }),
    status: "not-yet-live", statusLabel: "NOT YET LIVE — opens in 5.0min",
    statusEvidence: "opens in 5.0min", usable: false, reason: "opens in 5.0min",
  });

  it("fires now when nothing asked it to wait", () => {
    const w = planScatterWait({ reports: [soldOut, openNow], nowMs: NOW });
    expect(w.kind).toBe("none");
    expect(w.fireAtMs).toBe(null);
  });

  it("waits until --at", () => {
    const at = NOW + 120_000;
    const w = planScatterWait({ reports: [openNow], nowMs: NOW, atMs: at });
    expect(w.kind).toBe("at");
    expect(w.fireAtMs).toBe(at);
    expect(w.reason).toContain("--at");
  });

  it("treats a past --at as now rather than an error", () => {
    const w = planScatterWait({ reports: [openNow], nowMs: NOW, atMs: NOW - 60_000 });
    expect(w.kind).toBe("none");
    expect(w.fireAtMs).toBe(null);
    expect(w.reason).toContain("already passed");
  });

  it("waits for the EARLIEST opening phase under --when-open", () => {
    const w = planScatterWait({ reports: [soldOut, later, soon], nowMs: NOW, whenOpen: true });
    expect(w.kind).toBe("phase-open");
    expect(w.target?.list.name).toBe("early");
    expect(w.fireAtMs).toBe(Date.parse(soon.list.start_time!));
  });

  it("fires immediately under --when-open when a phase is already open", () => {
    const w = planScatterWait({ reports: [soldOut, openNow, later], nowMs: NOW, whenOpen: true });
    expect(w.kind).toBe("none");
    expect(w.fireAtMs).toBe(null);
    expect(w.reason).toContain("already open");
  });

  it("refuses --when-open when nothing is going to open", () => {
    const w = planScatterWait({ reports: [soldOut], nowMs: NOW, whenOpen: true });
    expect(w.error).toBeTruthy();
    expect(w.error).toContain("no phase is going to open");
  });

  it("schedules the phase named by --phase when it has not opened", () => {
    const w = planScatterWait({ reports: [soldOut, openNow, later], nowMs: NOW, phaseSpec: "allowlist" });
    expect(w.kind).toBe("phase-open");
    expect(w.target?.list.name).toBe("allowlist");
    expect(w.fireAtMs).toBe(Date.parse(later.list.start_time!));
  });

  it("does not wait for a phase that is sold out or ended — waiting cannot fix it", () => {
    for (const spec of ["free mint"]) {
      const w = planScatterWait({ reports: [soldOut, openNow], nowMs: NOW, phaseSpec: spec });
      expect(w.error).toBeTruthy();
      expect(w.error).toContain("cannot mint right now");
    }
  });

  it("refuses to schedule a phase whose window is unknown, instead of guessing a time", () => {
    const unknown = report({
      index: 5, list: list({ id: "u", name: "mystery", start_time: null, end_time: null }),
      status: "unknown", statusLabel: "UNKNOWN — window unknown", statusEvidence: "window unknown",
      usable: false, reason: "window unknown",
    });
    const w = planScatterWait({ reports: [unknown], nowMs: NOW, phaseSpec: "mystery" });
    expect(w.error).toBeTruthy();
    // No start time means no schedule: say which phase, and why it cannot be one.
    expect(w.error).toContain("mystery");
    expect(w.error).toContain("window unknown");
  });

  it("refuses before spending a scheduled wait on a decision it cannot make", () => {
    const cli = src("src/scatter-mint.ts");
    const block = cli.slice(cli.indexOf("const canAsk"), cli.indexOf("const wait = planScatterWait("));
    expect(block).toContain("chooseScatterPhase({ reports: reports0, interactive: false })");
    expect(block).toContain("return;");
  });

  it("is wired into the run: the CLI waits, re-reads at T-0 and sends nothing before", () => {
    const cli = src("src/scatter-mint.ts");
    expect(cli).toContain("planScatterWait(");
    expect(cli).toContain("await waitForMintTime(when, 0)");
    expect(cli).toContain("Re-read at fire time:");
    expect(cli).toContain("Nothing is sent before then");
    const idx = src("src/index.ts");
    expect(idx).toContain("whenOpen: flags.whenOpen");
    expect(idx).toContain("at: flags.at");
    const wiz = src("src/wizard.ts");
    expect(wiz).toContain("await waitForMintTime(fireAt, 0)");
    // The interactive path asks the same question the OpenSea flow asks about a
    // stage that has not started.
    expect(wiz).toContain("promptTiming(new Date(Date.parse(soonest.list.start_time!)))");
  });
});
