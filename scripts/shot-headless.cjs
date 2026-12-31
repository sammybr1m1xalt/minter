// Screenshots of the window without Electron.
//
// Electron cannot start on a box with no GTK (a container, CI), but the renderer is
// just HTML + CSS + JS, so a headless Chromium can load it with a stubbed bridge. This
// is how docs/img/*.png are made. Needs `npm run build` first (it reads the real
// action registry) and the two devDependencies used for it.
const { chromium } = require("playwright-core");
const sparticuz = require("@sparticuz/chromium");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

let ACTIONS;
try {
  ({ ACTIONS } = require(path.join(ROOT, "dist/gui/actions.js")));
} catch (e) {
  console.error("run `npm run build` first — this reads dist/gui/actions.js");
  process.exit(1);
}

const scenario = process.env.SHOT_SCENARIO || "form";
const out = process.env.SHOT_OUT || path.join(ROOT, `shot-${scenario}.png`);

const LINES = [
  ["out", "Inspecting 0x2291D8128b1A5A4a4F0A9b1e1c9C6b3F1A2B3C4D on Ink Sepolia as 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A…"],
  ["out", "\u001b[1mAll selectors\u001b[22m on Ink (ink) · dispatch table 14 · matched 12"],
  ["out", "  ABI etherscan · code 8,214 bytes · 2 proxies resolved"],
  ["out", "\u001b[32m✓ auth scan: no third-party gate on the mint path\u001b[39m"],
  ["out", "\u001b[38;5;214m  ! price ceiling: --max-price 0.001 ETH per token\u001b[39m"],
  ["out", "  # | selector   | function             | bucket  | source | probe | note"],
  ["out", "  1 | 0x49c26d34 | buy(uint256,uint256) | seadrop | abi    | ok    | price 0.0005 ETH"],
  ["out", "  2 | 0xa0712d68 | mint(uint256)        | erc721  | abi    | ok    | —"],
  ["out", "  3 | 0x4e71d92d | claim()              | unknown | none   | revert | needs proof"],
  ["out", "\u001b[36m  quoting gas for 2 row(s) · 37,412 + L1 1,275,143 wei\u001b[39m"],
  ["out", "\u001b[32m✓ 2 row(s) selected · awaiting confirmation\u001b[39m"],
  ["err", "  note: history canary on this RPC is stale; block tags may lie"],
];

// The report `--hot` prints, and what it says through a pipe. Used by the "report"
// scenario so the picker under the Target field can be photographed.
// The `--hot` table is not invented here: REPORT_LINES is a captured run of the real
// CLI (`node dist/index.js --hot --chain ink --window 1h --top 5` with
// FORCE_COLOR=1, stdout and the no-TTY refusal merged). Screenshots made from a
// hand-padded fixture lied once already — erc721 came back as type "erc" and 721
// mints — so the shot is taken from the same bytes the product prints.
const REPORT_LINES = fs
  // A real capture from a chain this build no longer serves (Ink Sepolia, removed
  // from the table): the report text still names it, which is the point of a
  // fixture — it is what the window has to render, not what the chain is.
  .readFileSync(path.join(ROOT, "test/fixtures/hot-report-ink-sepolia.txt"), "utf8")
  .replace(/\n$/, "")
  .split("\n")
  .map((line) => (/No TTY:/.test(line) ? ["err", line] : ["out", line]));

(async () => {
  const browser = await chromium.launch({
    executablePath: await sparticuz.executablePath(),
    args: [...sparticuz.args, "--font-render-hinting=none"],
    headless: true,
  });
  const width = Number(process.env.SHOT_WIDTH || 1440);
  const height = Number(process.env.SHOT_HEIGHT || 900);
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: Number(process.env.SHOT_DSF || 2) });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

  // The build cell is the program's own answer, so the screenshot asks the program:
  // the version from package.json and the commit this checkout is on. A stub would
  // print whatever string it was given and go stale in a way the docs could not show.
  let identity = { version: "unknown", commit: "unknown", stamp: "vunknown", cliPath: "" };
  try {
    const id = require(path.join(ROOT, "dist/build-identity.js"));
    identity = { version: id.buildVersion(ROOT), commit: id.buildCommit(ROOT), stamp: id.buildStamp({ root: ROOT }), cliPath: "dist/index.js" };
  } catch (e) {
    /* built below dist/? then the cell says vunknown, which is honest */
  }

  await page.addInitScript(({ actions, lines, scenario, identity }) => {
    const lineSubs = [], endSubs = [];
    // `held` is what the bridge would report: a run scenario starts unlocked, the
    // wallet scenario starts locked and the stub remembers the unlock it accepted.
    let held = scenario === "run" || scenario === "table";
    const locked = scenario === "wallet-locked";
    window.minter = {
      identity: async () => identity,
      listActions: async () => actions,
      preview: async () => ({ ok: true, argv: [], warnings: [] }),
      walletState: async () => held
        ? { held: true, wallet: { state: "encrypted", path: "wallets.json", verified: true, usable: true, walletCount: 2, note: "unlocked wallets.json (2 wallets)" } }
        : locked
          // What the popover says before anyone types: the file is there, it is
          // encrypted, and this process holds no passphrase for it.
          ? { held: false, wallet: { state: "encrypted", path: "wallets.json", verified: false, usable: false, walletCount: 0, note: "wallets.json is encrypted — a passphrase opens it" } }
          : { held: false, wallet: null },
      // Succeeds, so the screenshot shows the outcome: the readout flips to
      // "2 unlocked" in the strip and the passphrase panel closes.
      unlock: async () => {
        held = true;
        return { held: true, note: "unlocked wallets.json (2 wallets)", wallet: { state: "encrypted", path: "wallets.json", verified: true, usable: true, walletCount: 2 } };
      },
      forget: async () => {
        held = false;
        return { held: false };
      },
      run: async (id) => {
        setTimeout(() => lines.forEach(([stream, line], i) => setTimeout(() => lineSubs.forEach((fn) => fn({ stream, line })), i * 70)), 120);
        return { ok: true, jobId: "abc123", argv: ["--mints", "0x2291D8128b1A5A4a4F0A9b1e1c9C6b3F1A2B3C4D", "--chain", "ink", "--max-price", "0.001"], warnings: ["This run can send transactions, and a confirmation is asked on a terminal. With \u201cskip the confirmation prompt\u201d unticked the CLI stops before sending rather than guess."] };
      },
      stop: async () => true,
      listJobs: async () => [
        { id: "j1", label: "Mints — inspect selectors, then fire", startedAt: Date.now() - 94000, endedAt: Date.now() - 12000, exitCode: 0, lineCount: 214, walletUnlocked: true, argv: ["--mints", "0x2291…", "--chain", "ink"] },
        { id: "j2", label: "Auth gate scan — can a headless run even finish?", startedAt: Date.now() - 300000, endedAt: Date.now() - 292000, exitCode: 2, lineCount: 18, walletUnlocked: false, argv: [] },
        { id: "j3", label: "Doctor — keys, wallets, RPC and history health", startedAt: Date.now() - 600000, endedAt: Date.now() - 590000, exitCode: 0, lineCount: 96, walletUnlocked: false, argv: [] },
      ],
      replay: async () => ({ lines: lines.map(([stream, line]) => ({ stream, line })), exitCode: 0 }),
      onLine: (cb) => { lineSubs.push(cb); return () => {}; },
      onEnd: (cb) => { endSubs.push(cb); return () => {}; },
      // Test hooks, not part of the real bridge: let a screenshot end the run.
      _emit: (stream, line) => lineSubs.forEach((fn) => fn({ stream, line })),
      _end: (exitCode) => endSubs.forEach((fn) => fn({ exitCode, endedAt: Date.now(), walletLocked: exitCode === 3 })),
    };
  }, { actions: ACTIONS, lines: scenario === "report" || scenario === "report-pick" ? REPORT_LINES : LINES, scenario, identity });

  await page.goto("file://" + path.join(ROOT, "src/gui/app/renderer/index.html"));
  await page.waitForTimeout(450);

  // The press is a hold, so a screenshot has to hold it: a bare .click() fires
  // pointerdown and pointerup in the same tick and the bar correctly cancels.
  const press = async () => {
    const box = await page.locator("#run").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(560);
    await page.mouse.up();
    await page.waitForTimeout(320);
  };

  const fillMints = async () => {
    await page.fill("#f-target", "0x2291D8128b1A5A4a4F0A9b1e1c9C6b3F1A2B3C4D");
    await page.fill("#f-maxPrice", "0.001");
    await page.selectOption("#f-chain", "ink");
    await page.waitForTimeout(150);
  };

  if (scenario === "palette") {
    await page.click("#palette-open");
    await page.fill("#palette-input", "liq");
    await page.waitForTimeout(300);
  }
  if (["form", "run", "table", "advanced", "invalid"].includes(scenario)) {
    await page.locator("button.act").filter({ hasText: /^Mints/ }).first().click();
    await page.waitForTimeout(200);
    await fillMints();
  }
  if (process.env.SHOT_AT) {
    await page.fill("#f-at", process.env.SHOT_AT);
    await page.waitForTimeout(120);
  }
  if (scenario === "invalid") {
    await page.fill("#f-target", "");
    await page.selectOption("#f-chain", "ink");
    await press();
    await page.waitForTimeout(400);
  }
  if (scenario === "advanced") {
    await page.click(".sec-toggle");
    await page.waitForTimeout(250);
  }
  if (scenario === "run" || scenario === "table") {
    await press();
    await page.waitForTimeout(2400); // let the stubbed stream finish
  }
  if (process.env.SHOT_END) {
    await page.evaluate((code) => window.minter._end(Number(code)), process.env.SHOT_END);
    await page.waitForTimeout(250);
  }
  if (process.env.SHOT_EVAL) {
    await page.evaluate(process.env.SHOT_EVAL);
    await page.waitForTimeout(250);
  }
  if (scenario === "table") {
    await page.click('.tab[data-view="table"]');
    await page.waitForTimeout(350);
  }
  if (scenario === "wallet-ask") {
    await page.locator("button.act").filter({ hasText: /^Mints/ }).first().click();
    await fillMints();
    await press();
    await page.evaluate(() => window.minter._end(3));
    await page.waitForTimeout(350);
  }
  if (scenario === "report") {
    // The scan as a window sees it: the table, then the refusal a pipe gets, then the
    // end of the run. Driven through the bridge rather than the press, because what
    // this shot is about is what the window does with the *report*, not the hold.
    await page.locator("button.act").filter({ hasText: /^Hot/ }).first().click();
    await page.waitForTimeout(250);
    await page.selectOption("#f-chain", "ink");
    await page.waitForTimeout(150);
    await page.evaluate((lines) => {
      for (const [stream, line] of lines) window.minter._emit(stream, line);
      window.minter._end(1);
    }, REPORT_LINES);
    await page.waitForTimeout(600);
  }
  if (scenario === "report-pick") {
    // Same report, then the interactions that matter: tick two ranks, "all", "none",
    // and the address fill a non-ranked action gets. Prints the argv each step produces,
    // so the shot and the harness agree on what the window would actually run.
    const clickHot = async () => {
      await page.locator("button.act").filter({ hasText: /^Hot/ }).first().click();
      await page.waitForTimeout(200);
      await page.selectOption("#f-chain", "ink");
      await page.waitForTimeout(120);
      await page.evaluate((lines) => {
        for (const [stream, line] of lines) window.minter._emit(stream, line);
        window.minter._end(1);
      }, REPORT_LINES);
      await page.waitForTimeout(450);
    };
    const show = async (label) => {
      const out = await page.evaluate(() => ({
        argv: document.querySelector("#argv-preview").textContent,
        target: document.querySelector("#f-target")?.value,
        picked: [...document.querySelectorAll(".rp-row.on .rp-rank")].map((n) => n.textContent.trim()),
        count: document.querySelector(".rp-count")?.textContent.trim(),
      }));
      console.log("PICK " + label + " " + JSON.stringify(out));
    };
    await clickHot();
    await show("initial");
    const rows = page.locator(".rp-row");
    await rows.nth(0).click();
    await page.waitForTimeout(120);
    await rows.nth(2).click();
    await page.waitForTimeout(200);
    await show("tick 1+3");
    await page.locator(".rp-bar button", { hasText: /^all$/ }).click();
    await page.waitForTimeout(200);
    await show("all");
    await page.locator(".rp-bar button", { hasText: /^none$/ }).click();
    await page.waitForTimeout(200);
    await show("none");
    await rows.nth(0).click();
    await page.waitForTimeout(120);
    await rows.nth(2).click();
    await page.waitForTimeout(250);
    await show("tick 1+3 (final shot)");
    // A ranked action takes ranks; every other action with a target takes the address.
    if (process.env.PICK_STOP === "hot") {
      // stop here: the ranked shot is the one being taken
    } else {
      await page.locator("button.act").filter({ hasText: /^Snipe/ }).first().click();
      await page.waitForTimeout(200);
      await page.selectOption("#f-chain", "ink");
      await page.waitForTimeout(150);
      await show("snipe, before pick");
      await page.locator(".rp-row").nth(2).click();
      await page.waitForTimeout(250);
      await show("snipe, address picked");
    }
  }

  if (scenario === "runs") {
    await page.locator("button.act").filter({ hasText: /^Mints/ }).first().click();
    await page.click('.tab[data-view="runs"]');
    await page.waitForTimeout(400);
  }
  if (scenario === "wallet-locked") {
    await page.locator("button.act").filter({ hasText: /^Mints/ }).first().click();
    await page.click("#wallet-chip");
    await page.waitForTimeout(350);
  }
  if (scenario === "wallet") {
    await page.locator("button.act").filter({ hasText: /^Mints/ }).first().click();
    await page.click("#wallet-chip");
    await page.fill("#pass", "correct horse battery staple");
    await page.click("#unlock");
    await page.waitForTimeout(400);
  }

  await page.screenshot({ path: out });
  console.log(`wrote ${out}`, errors.length ? `ERRORS: ${JSON.stringify(errors)}` : "");
  await browser.close();
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
