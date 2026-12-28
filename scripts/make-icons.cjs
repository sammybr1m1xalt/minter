#!/usr/bin/env node
// The window icon, built from assets/minter-icon.svg.
//
// Electron will happily start with no icon and then wear Chromium's — the app
// showed Electron's logo in every window list, because a window icon has to be
// an image file, not the SVG the brand is drawn in. This script rasterises the
// SVG at every size the three desktops ask for and packs the two containers they
// insist on:
//
//   assets/minter-icon.png    512 px, the one every platform can use
//   assets/minter-icon.ico    16–256 px PNG payloads (Windows: exe + window)
//   assets/minter-icon.icns   16–1024 px (macOS: app bundle + dock)
//
// Run it after changing the SVG: `npm run icons`. The outputs are committed, so a
// checkout — and a package build — needs no rasteriser, no npm install step and no
// network. Rendering goes through the same headless Chromium the screenshots use,
// because it is already a devDependency and it renders the SVG exactly.
//
// Both containers are written by hand: an ICO is a directory of PNGs, and an ICNS
// is four-CC tags around PNGs. Writing them here keeps the build free of an extra
// image dependency for two file formats that have not changed since 2007.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "assets", "minter-icon.svg");
const OUT_PNG = path.join(ROOT, "assets", "minter-icon.png");
const OUT_ICO = path.join(ROOT, "assets", "minter-icon.ico");
const OUT_ICNS = path.join(ROOT, "assets", "minter-icon.icns");

/** Sizes Windows reads out of an ICO (all as PNG payloads). */
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
/** ICNS element type → pixel size. The 2x entries are what Retina actually picks. */
const ICNS_TYPES = [
  ["ic04", 16],
  ["ic05", 32],
  ["ic11", 32], // 16@2x
  ["ic12", 64], // 32@2x
  ["ic07", 128],
  ["ic13", 256], // 128@2x
  ["ic08", 256],
  ["ic14", 512], // 256@2x
  ["ic09", 512],
  ["ic10", 1024],
];

/**
 * One page, resized per size.
 *
 * The Chromium this runs on is single-process (the container build), and closing
 * its only page takes the browser with it — the next `newPage()` then waits on a
 * connection that is already gone and the script exits silently. So: open once,
 * set the viewport per size, and let the process end take the browser.
 */
async function renderer(browser, svg) {
  const page = await browser.newPage({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 });
  await page.setContent(
    `<style>html,body{margin:0;background:transparent}svg{display:block;width:100vw;height:100vh}</style>${svg}`,
    { waitUntil: "load" }
  );
  return async (size) => {
    await page.setViewportSize({ width: size, height: size });
    // No background: the rounded corners stay transparent instead of turning
    // white on a dark dock or window bar.
    return page.screenshot({ omitBackground: true, type: "png" });
  };
}

/** ICONDIR + ICONDIRENTRY per image, payload = the PNG itself. */
function packIco(images) {
  const count = images.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // 1 = icon
  header.writeUInt16LE(count, 4);

  const entries = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  images.forEach(({ size, png }, i) => {
    const base = 16 * i;
    // 256 is written as 0: the field is one byte and 0 means 256.
    entries.writeUInt8(size >= 256 ? 0 : size, base + 0);
    entries.writeUInt8(size >= 256 ? 0 : size, base + 1);
    entries.writeUInt8(0, base + 2); // palette colours
    entries.writeUInt8(0, base + 3); // reserved
    entries.writeUInt16LE(1, base + 4); // colour planes
    entries.writeUInt16LE(32, base + 6); // bits per pixel
    entries.writeUInt32LE(png.length, base + 8);
    entries.writeUInt32LE(offset, base + 12);
    offset += png.length;
  });

  return Buffer.concat([header, entries, ...images.map((i) => i.png)]);
}

/** 'icns' + total length, then (tag, length, PNG) elements. */
function packIcns(images) {
  const elements = images.map(({ type, png }) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, "ascii");
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const body = Buffer.concat(elements);
  const head = Buffer.alloc(8);
  head.write("icns", 0, 4, "ascii");
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

(async () => {
  if (!fs.existsSync(SRC)) {
    console.error(`  missing ${path.relative(ROOT, SRC)}`);
    process.exit(1);
  }
  let chromium, sparticuz;
  try {
    ({ chromium } = require("playwright-core"));
    sparticuz = require("@sparticuz/chromium");
  } catch {
    console.error("  rendering needs playwright-core + @sparticuz/chromium (npm install)");
    process.exit(1);
  }

  const browser = await chromium.launch({
    executablePath: await sparticuz.executablePath(),
    args: sparticuz.args,
  });

  // Each distinct size is rendered once and reused by both containers.
  const sizes = [...new Set([...ICO_SIZES, ...ICNS_TYPES.map(([, s]) => s), 512])];
  const bySize = new Map();
  const shot = await renderer(browser, fs.readFileSync(SRC, "utf8"));
  for (const size of sizes) bySize.set(size, await shot(size));

  fs.writeFileSync(OUT_PNG, bySize.get(512));
  fs.writeFileSync(
    OUT_ICO,
    packIco(ICO_SIZES.map((size) => ({ size, png: bySize.get(size) })))
  );
  fs.writeFileSync(
    OUT_ICNS,
    packIcns(ICNS_TYPES.map(([type, size]) => ({ type, png: bySize.get(size) })))
  );

  const kb = (n) => `${Math.round(n / 1024)} KB`;
  console.log(`  assets/minter-icon.png   ${kb(fs.statSync(OUT_PNG).size)}  512 px`);
  console.log(`  assets/minter-icon.ico   ${kb(fs.statSync(OUT_ICO).size)}  ${ICO_SIZES.join(", ")}`);
  console.log(`  assets/minter-icon.icns  ${kb(fs.statSync(OUT_ICNS).size)}  ${ICNS_TYPES.map(([, s]) => s).join(", ")}`);

  // The single-process browser does not always shut down tidily; the files are
  // written, so end here rather than leave a stray Chromium holding the terminal.
  await browser.close().catch(() => {});
})().catch((e) => {
  console.error(`  icons failed: ${e?.stack ?? e}`);
  process.exit(1);
});
