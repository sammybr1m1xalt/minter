// Does picking a reported row act on the ADDRESS, or re-run the discovery?
//
//   node scripts/audit-direct.cjs "<window url>" [tokens|hot]
//
// The TUI continues with the rows it already probed: picking rank 3 mints the
// contract that was rank 3. A window starts a fresh process per press, so the
// question is *which* fresh process. Before this audit the pick bar's press wrote
// the picked addresses into the scanner's own `--target` and re-ran the scanner —
// `--tokens-hot --target 0x…` — which re-ranks the pair and then acts. This asserts
// the press now carries to the destination that starts from an address
// (`--token-buy <address>`), and that the re-run is still reachable, second.
const { chromium } = require("playwright-core");
const sparticuz = require("@sparticuz/chromium");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const url = process.argv[2];
  const which = process.argv[3] || "tokens";
  if (!url) throw new Error("usage: audit-direct.cjs <url> [tokens|hot]");

  const browser = await chromium.launch({
    executablePath: await sparticuz.executablePath(),
    args: sparticuz.args,
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".act", { timeout: 30000 });
  await sleep(900);

  const want = which === "hot" ? /^Hot\b/ : /^Tokens hot/;
  const items = page.locator(".act");
  const total = await items.count();
  let clicked = false;
  for (let i = 0; i < total; i++) {
    const text = (await items.nth(i).innerText()).trim();
    if (want.test(text)) {
      await items.nth(i).click();
      clicked = true;
      break;
    }
  }
  if (!clicked) throw new Error(`no action matching ${want} in the rail`);
  await sleep(400);
  const fromId = (await page.textContent("#a-id")).trim();
  console.log("action:", fromId);

  await page.selectOption("#f-chain", "ink");
  // Read-only on purpose: this audit is about the pick bar, and no run of it
  // should be able to spend anything.
  const noBuy = page.locator("label", { hasText: "Read-only" }).locator("input");
  if (await noBuy.count()) await noBuy.first().check();
  await sleep(200);

  // A run that can send wants the 400 ms hold; a read-only one takes a click.
  const canSend = await page.getAttribute("#run", "data-can-send");
  if (canSend === "1") {
    const box = await page.locator("#run").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await sleep(650);
    await page.mouse.up();
  } else {
    await page.click("#run");
  }

  await page.waitForSelector(".report-pick", { timeout: 180000 });
  await sleep(600);
  const rows = await page.locator(".report-pick tbody tr, .report-pick .rp-row").count();
  console.log("rows in the report:", rows);

  // Tick the first row and read what the bar offers.
  const firstKey = await page.evaluate(() => {
    const row = document.querySelector(".report-pick tr.pick, .report-pick .pick");
    if (!row) return null;
    row.click();
    return row.getAttribute("data-key");
  });
  await sleep(300);
  console.log("picked:", firstKey);

  const buttons = await page.$$eval(".report-pick .btn", (bs) =>
    bs.map((b) => ({ cls: b.className, text: (b.textContent || "").trim(), disabled: b.disabled }))
  );
  console.log("bar buttons:", JSON.stringify(buttons));

  const carry = page.locator(".report-pick .rp-go").first();
  const carryText = (await carry.textContent().catch(() => "")) || "";
  const fill = page.locator(".report-pick .rp-fill");
  if (!(await fill.count())) throw new Error("no .rp-fill button: the re-run is not reachable as a secondary");
  console.log("primary:", JSON.stringify(carryText.trim()), "| secondary (re-run):", JSON.stringify((await fill.first().textContent()).trim()));

  await carry.click();
  await sleep(700);

  const toId = (await page.textContent("#a-id")).trim();
  const target = await page.inputValue("#f-target").catch(() => "");
  const out = await page.textContent("#out");
  // The window's own sentence about what to press — it has to name the direct press,
  // or it teaches the re-run the fix just made secondary.
  const guidance = ((out || "").match(/reported \d+[^\n]*tick one or more[^\n]*/) || [""])[0];
  console.log("guidance line:", JSON.stringify(guidance.slice(0, 160)));
  const toastText = (await page.textContent(".toast, #toast").catch(() => "")) || "";
  const carried = /carried target/.test(toastText) || /picked from/.test(out || "");
  await page.screenshot({ path: "ui-check/direct-pick.png" });

  console.log("destination action:", toId);
  console.log("destination target field:", target);
  console.log("carry toast/line present:", carried);

  // The destination is the registry's answer for this scanner: a hot NFT contract is
  // probed by `mints`, an ERC-20 by `token-buy`. Hardcoding one made this probe
  // report FAIL on a run that had done exactly the right thing.
  const expectDest = which === "hot" ? "mints" : "token-buy";
  const ok =
    toId === expectDest &&
    /^0x[0-9a-fA-F]{40}$/.test(target) &&
    /probe/i.test(carryText) &&
    carried;
  console.log(
    ok
      ? `\nPASS: the pick carried to ${toId} on the address, not back into ${fromId}`
      : `\nFAIL: expected ${expectDest}, got ${toId}`
  );
  await browser.close();
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error("probe failed:", e.message);
  process.exit(1);
});
