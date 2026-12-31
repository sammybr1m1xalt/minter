// The whole flow the operator asked for: report → menu → tick two contracts →
// press target → the run takes them one at a time, in the order shown.
// The wallet file here holds one throwaway, zero-balance key, so every target is
// stopped by the pre-mint screen: this proves the sequence, not a send.
const { chromium } = require("playwright-core");
const sparticuz = require("@sparticuz/chromium");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const url = process.argv[2];
  const browser = await chromium.launch({ executablePath: await sparticuz.executablePath(), args: sparticuz.args });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".act", { timeout: 30000 });
  await sleep(900);
  await page.locator(".act", { hasText: "Hot" }).first().click();
  await sleep(500);
  console.log("action id:", JSON.stringify(await page.textContent("#a-id")));
  await page.selectOption("#f-window", "15m");
  await page.selectOption("#f-chain", "ink");
  await page.fill("#f-top", "5");
  await sleep(300);
  const hold = async () => {
    const box = await page.locator("#run").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await sleep(700);
    await page.mouse.up();
  };
  await hold();
  const waitIdle = async (secs) => {
    for (let i = 0; i < secs; i++) {
      await sleep(1000);
      const label = await page.textContent("#run-label");
      if (label.toLowerCase().indexOf("running") === -1) return true;
    }
    return false;
  };
  await waitIdle(150);
  await sleep(1500);
  console.log("first press exit:", JSON.stringify(await page.textContent("#st-run")));
  const rows = page.locator(".report-pick .rp-row");
  console.log("menu rows:", await rows.count());
  const addrs = [];
  for (const i of [0, 1]) {
    addrs.push(await rows.nth(i).getAttribute("data-address"));
    await rows.nth(i).click();
    await sleep(200);
  }
  await sleep(300);
  console.log("ticked:", addrs.join(" "));
  console.log("target field:", JSON.stringify(await page.locator('#form .field[data-key="target"] input').inputValue()));
  await page.locator(".report-pick").scrollIntoViewIfNeeded();
  await sleep(300);
  await page.locator(".report-pick").screenshot({ path: "ui-check/menu-two-picked.png" });
  await page.locator(".rp-go").click();
  const done = await waitIdle(240);
  await sleep(1500);
  console.log("idle:", done, "second exit:", JSON.stringify(await page.textContent("#st-run")));
  const lines = await page.locator("#out .ln").allTextContents();
  const flat = lines.map((l) => l.replace(/\s+/g, " ").trim());
  const seq = flat.filter((l) => /target \d+\/\d+|sent, .* of \d+ targets|target \d (failed|sent|cancelled)/.test(l));
  console.log("sequence:", seq.join("  ||  "));
  console.log("tail:", flat.slice(-4).join(" | "));
  console.log("toast:", JSON.stringify(((await page.evaluate(() => (document.querySelector(".toast, #toast") || {}).innerText || "")).trim())));
  await page.screenshot({ path: "ui-check/window-two-targets.png" });
  await browser.close();
})();
