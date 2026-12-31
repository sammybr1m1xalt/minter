// The menu on the other kinds of report, driven through the real window.
//
//   node scripts/audit-picks.cjs <url> mints
//   node scripts/audit-picks.cjs <url> scan
const { chromium } = require("playwright-core");
const sparticuz = require("@sparticuz/chromium");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const url = process.argv[2];
  const which = process.argv[3] || "mints";
  const browser = await chromium.launch({ executablePath: await sparticuz.executablePath(), args: sparticuz.args });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".act", { timeout: 30000 });
  await sleep(900);

  const want =
    which === "mints" ? /^Mints\s*$/ : which === "scan" ? /^Scan\s*$/ : /^Volume sweep\s*$/;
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
  if (!clicked) throw new Error(`no action labelled ${want} in the rail`);
  await sleep(500);
  console.log("action id:", JSON.stringify(await page.textContent("#a-id")));

  if (which === "mints") {
    await page.fill("#f-target", "0x646c6488da55233f0aab9e9061861ab6fffacd6d");
    await page.selectOption("#f-chain", "ink");
  } else if (which === "scan") {
    await page.fill("#f-target", "http://127.0.0.1:8799/mint.html");
  } else {
    await page.selectOption("#f-chain", "ink");
    if (await page.locator("#f-top").count()) await page.fill("#f-top", "3");
  }
  await sleep(200);
  // A read-only action takes a plain click; one that can spend wants the hold.
  const press = async () => {
    const canSend = await page.locator("#run").getAttribute("data-can-send");
    if (canSend !== "1") {
      await page.locator("#run").click();
      return;
    }
    const box = await page.locator("#run").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await sleep(700);
    await page.mouse.up();
  };
  await press();
  const waitIdle = async (secs) => {
    for (let i = 0; i < secs; i++) {
      await sleep(1000);
      const l = await page.textContent("#run-label");
      if (l.toLowerCase().indexOf("running") === -1) return true;
    }
    return false;
  };
  await waitIdle(180);
  await sleep(1500);
  console.log("exit chip:", JSON.stringify(await page.textContent("#st-run")));
  const lines = await page.locator("#out .ln").allTextContents();
  console.log("tail:", lines.slice(-3).map((l) => l.replace(/\s+/g, " ").trim().slice(0, 150)).join(" | "));
  console.log("menu title:", JSON.stringify(await page.textContent(".rp-title").catch(() => "")));
  console.log("menu note:", JSON.stringify(await page.textContent(".rp-note").catch(() => "")));
  const rows = page.locator(".report-pick .rp-row");
  const n = await rows.count();
  console.log("menu rows:", n);
  if (!n) {
    await page.screenshot({ path: `ui-check/picks-${which}.png` });
    await browser.close();
    return;
  }
  console.log("row 1:", (await rows.first().innerText()).replace(/\s+/g, " "));
  await rows.first().click();
  await sleep(200);
  if (n > 2) {
    await rows.nth(2).click();
    await sleep(300);
  }
  const planField = which === "mints" ? "select" : "target";
  console.log(
    `${planField} field:`,
    JSON.stringify(await page.locator(`#form .field[data-key="${planField}"] input`).inputValue().catch(() => "(no such field)"))
  );
  console.log("menu count:", JSON.stringify(await page.textContent(".rp-count")));
  const dest = await page.locator(".report-pick .rp-dest").count();
  console.log("destinations:", dest ? await page.locator(".report-pick .rp-dest").innerText() : "(none — this feature acts on its own)");
  console.log("button:", JSON.stringify(await page.locator(".rp-go").innerText()));
  await page.locator(".report-pick").scrollIntoViewIfNeeded();
  await sleep(300);
  await page.locator(".report-pick").screenshot({ path: `ui-check/picks-${which}.png` });
  await page.screenshot({ path: `ui-check/window-${which}.png` });
  // Press the menu's own answer and read the argv that went out.
  await page.locator(".rp-go").click();
  await sleep(2500);
  const argv = await page.evaluate(() => ((document.querySelector("#out .ln") || {}).textContent || ""));
  console.log("first transcript line after press:", JSON.stringify(argv.replace(/\s+/g, " ").trim().slice(0, 200)));
  await waitIdle(120);
  await sleep(1000);
  const after = await page.locator("#out .ln").allTextContents();
  console.log("argv seen:", (after.find((l) => l.includes("$ minter")) || "").replace(/\s+/g, " ").trim().slice(0, 220));
  console.log("after press tail:", after.slice(-3).map((l) => l.replace(/\s+/g, " ").trim().slice(0, 140)).join(" | "));
  if (dest) {
    // A handoff is only real if the destination's own form now holds the pick.
    console.log("now on action:", JSON.stringify(await page.textContent("#a-id")));
    console.log("its target field:", JSON.stringify(await page.locator('#form .field[data-key="target"] input').inputValue().catch(() => "(none)")));
    console.log("its toasts:", ((await page.evaluate(() => Array.from(document.querySelectorAll(".toast, #toast")).map((n) => n.innerText.replace(/\s+/g, " ").trim()).join(" || "))) || "").slice(0, 300));
    await page.screenshot({ path: `ui-check/window-${which}-handoff.png` });
  }
  await browser.close();
})();
