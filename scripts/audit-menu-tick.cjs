// The menu after a report: tick two rows, read the field the ticks wrote, press the
// menu's own button, and report the argv that actually went out.
const { chromium } = require("playwright-core");
const sparticuz = require("@sparticuz/chromium");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const url = process.argv[2];
  const action = process.argv[3] || "Hot";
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
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    const label = await page.textContent("#run-label");
    if (label.toLowerCase().indexOf("running") === -1) break;
  }
  await sleep(1500);

  const rows = page.locator(".report-pick .rp-row");
  const n = await rows.count();
  console.log("menu rows:", n);
  console.log("menu title:", JSON.stringify(await page.textContent(".rp-title")));
  console.log("menu note:", JSON.stringify(await page.textContent(".rp-note")));
  const btnBefore = await page.locator(".rp-go").innerText();
  const disabledBefore = await page.locator(".rp-go").isDisabled();
  // Tick the first and the third row.
  const picks = [];
  for (const i of [0, 2]) {
    if (i >= n) continue;
    const addr = await rows.nth(i).getAttribute("data-address");
    await rows.nth(i).click();
    await sleep(250);
    picks.push(addr);
  }
  await sleep(400);
  const field = await page.locator('#form .field[data-key="target"] input').inputValue();
  console.log("ticked:", picks.join(" "));
  console.log("target field:", JSON.stringify(field));
  console.log("menu count:", JSON.stringify(await page.textContent(".rp-count")));
  console.log("menu button before a tick:", JSON.stringify(btnBefore), "disabled:", disabledBefore);
  console.log("menu button after:", JSON.stringify(await page.locator(".rp-go").innerText()), "disabled:", await page.locator(".rp-go").isDisabled());
  await page.locator(".report-pick").scrollIntoViewIfNeeded();
  await sleep(300);
  await page.locator(".report-pick").screenshot({ path: "ui-check/menu-ticked.png" });
  // Press the menu's own button and read what the child was actually given.
  await page.locator(".rp-go").click();
  await sleep(2500);
  const argv = await page.evaluate(() =>
    (document.querySelector("#argv") || {}).textContent || ""
  );
  console.log("argv line:", JSON.stringify(argv.replace(/\s+/g, " ").trim().slice(0, 300)));
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    const label = await page.textContent("#run-label");
    if (label.toLowerCase().indexOf("running") === -1) break;
  }
  await sleep(1200);
  const lines = await page.locator("#out .ln").allTextContents();
  console.log("exit chip:", JSON.stringify(await page.textContent("#st-run")));
  console.log("tail:", lines.slice(-6).map((l) => l.replace(/\s+/g, " ").trim().slice(0, 140)).join(" | "));
  await page.screenshot({ path: "ui-check/menu-pressed.png" });
  await browser.close();
})();
