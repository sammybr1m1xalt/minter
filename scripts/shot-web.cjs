// A screenshot of the window on its real launch path, without Electron.
//
//   npm run gui:web                       (note the URL it prints, token and all)
//   SHOT_OUT=shot.png node scripts/shot-web.cjs "http://127.0.0.1:PORT/?t=TOKEN"
//
// Unlike shot-headless.cjs this stubs nothing: the page is served by startWebGui, the
// bridge is the HTTP one, the driver is the real GuiDriver and the child is the real
// dist/index.js. It runs the Hot action, waits for the report, ticks two ranks and
// saves what it sees. The first run of this script is what found that browser mode was
// spawning scripts/gui-web.cjs instead of the CLI.
const { chromium } = require("playwright-core");
const sparticuz = require("@sparticuz/chromium");

const URL = process.argv[2];

(async () => {
  const browser = await chromium.launch({
    executablePath: await sparticuz.executablePath(),
    args: [...sparticuz.args, "--force-device-scale-factor=2"],
    defaultViewport: { width: 1440, height: 1000, deviceScaleFactor: 2 },
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text()); });
  await page.goto(URL);
  await page.waitForTimeout(1200);

  const scenario = process.env.SHOT_WEB_SCENARIO || "report";
  if (scenario === "hot") {
    const press = async () => {
      const box = await page.locator("#run").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(700);
      await page.mouse.up();
      await page.locator(".stamp").last().waitFor({ timeout: 180000 });
      await page.waitForTimeout(800);
    };
    await page.locator("button.act").filter({ hasText: /^Hot/ }).first().click();
    await page.waitForTimeout(300);
    await page.selectOption("#f-window", process.env.SHOT_WINDOW || "5m");
    await page.selectOption("#f-chain", process.env.SHOT_CHAIN || "xlayer");
    if (process.env.SHOT_TOP) await page.fill("#f-top", process.env.SHOT_TOP);
    if (process.env.SHOT_ADVANCED === "1") {
      await page.locator("button.sec-toggle").first().click();
      await page.waitForTimeout(250);
    }
    if (process.env.SHOT_CHAINS_MORE) await page.fill("#f-chains", process.env.SHOT_CHAINS_MORE);
    if (process.env.SHOT_WALLETS) await page.fill("#f-wallets", process.env.SHOT_WALLETS);
    if (process.env.SHOT_NEW) await page.fill("#f-newHours", process.env.SHOT_NEW);
    await press();
    if (process.env.SHOT_RANKS) {
      for (const r of process.env.SHOT_RANKS.split(",")) {
        const sel = r.trim() === "last" ? ".rp-row.pick:last-of-type" : `.rp-row.pick[data-rank="${r.trim()}"]`;
        await page.locator(sel).last().click();
      }
      await page.waitForTimeout(300);
      if (process.env.SHOT_PRESS_AGAIN === "1") await press();
    }
    if (process.env.SHOT_OUT) await page.screenshot({ path: process.env.SHOT_OUT });
    const txt = await page.locator("#out").innerText();
    console.log("HOT run(s) ended. tail:\n" + txt.trim().split("\n").slice(-5).join("\n"));
    const picks = await page.locator(".rp-row.pick").count();
    const ranks = await page.evaluate(() => [...document.querySelectorAll(".rp-row")].map((n) => `${n.dataset.rank}${n.className.includes("pick") ? "" : "(addr)"}`));
    console.log("picker rows:", picks, "ranks:", ranks.join(","));
    await browser.close();
    return;
  }
  if (scenario === "snipe") {
    await page.locator("button.act").filter({ hasText: /^Snipe/ }).first().click();
    await page.waitForTimeout(300);
    await page.fill("#f-target", process.env.SHOT_CONTRACT || "0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D");
    await page.fill("#f-tokenId", process.env.SHOT_TOKEN_ID || "42");
    await page.selectOption("#f-chain", process.env.SHOT_CHAIN || "ethereum");
    const slug = process.env.SHOT_SLUG || "";
    if (slug) await page.fill("#f-slug", slug);
    await page.waitForTimeout(200);
    const box = await page.locator("#run").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
    await page.locator(".stamp").first().waitFor({ timeout: 180000 });
    await page.waitForTimeout(600);
    const tail = await page.locator("#out").innerText();
    await page.screenshot({ path: process.env.SHOT_OUT || "shot-web.png" });
    console.log("LIVE snipe run ended. last lines:\n" + tail.trim().split("\n").slice(-6).join("\n"));
    await browser.close();
    return;
  }

  await page.locator("button.act").filter({ hasText: /^Hot/ }).first().click();
  await page.waitForTimeout(300);
  await page.selectOption("#f-chain", "ink-sepolia");
  await page.waitForTimeout(200);

  const box = await page.locator("#run").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(700);
  await page.mouse.up();

  try {
    await page.locator(".rp-row").first().waitFor({ timeout: 90000 });
  } catch (e) {
    await page.screenshot({ path: (process.env.SHOT_OUT || "shot-web.png").replace(/\.png$/, "-failed.png") });
    const out = await page.locator("#out").innerText().catch(() => "(no #out)");
    console.log("NO PICKER. console tail:\n" + out.slice(-1200));
    throw e;
  }
  const rows = await page.locator(".rp-row").count();
  await page.locator(".rp-row").nth(0).click();
  await page.waitForTimeout(150);
  await page.locator(".rp-row").nth(2).click();
  await page.waitForTimeout(600);
  const argv = await page.locator("#argv-preview").textContent();
  await page.screenshot({ path: process.env.SHOT_OUT || "shot-web.png" });
  console.log("LIVE rows=" + rows + " argv=" + JSON.stringify(argv));
  await browser.close();
})().catch((e) => {
  console.error("FAILED", e.message);
  process.exit(1);
});
