// What the operator sees after a report, at the place the pick is made.
const { chromium } = require("playwright-core");
const sparticuz = require("@sparticuz/chromium");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const url = process.argv[2];
  const action = process.argv[3] || "Hot";
  const out = process.argv[4] || "ui-check/menu.png";
  const browser = await chromium.launch({ executablePath: await sparticuz.executablePath(), args: sparticuz.args });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".act", { timeout: 30000 });
  await sleep(1000);
  await page.click(`.act:has-text("${action}")`);
  await sleep(400);
  if (await page.locator("#f-window").count()) await page.selectOption("#f-window", "15m");
  if (await page.locator("#f-chain").count()) await page.selectOption("#f-chain", "ink");
  if (await page.locator("#f-top").count()) await page.fill("#f-top", "4");
  await sleep(300);
  const box = await page.locator("#run").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await sleep(700);
  await page.mouse.up();
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    const label = await page.textContent("#run-label");
    if (label.toLowerCase().indexOf("running") === -1) break;
  }
  await sleep(1500);
  console.log("exit chip:", JSON.stringify(await page.textContent("#st-run")));
  console.log("picker present:", await page.locator(".report-pick").count());
  console.log("picker rows:", await page.locator(".report-pick .rp-row").count());
  console.log(
    "picker head:",
    JSON.stringify(
      (await page.locator(".report-pick").count())
        ? (await page.locator(".report-pick").innerText()).replace(/\s+/g, " ").slice(0, 400)
        : ""
    )
  );
  const el = page.locator(".report-pick");
  if (await el.count()) {
    await el.scrollIntoViewIfNeeded();
    await sleep(400);
    await el.screenshot({ path: out });
  } else {
    await page.screenshot({ path: out });
  }
  await browser.close();
})();
