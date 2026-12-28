// ── The images the docs point at have to be there ───────────────────────────
//
// The screenshots are generated (`npm run gui:shot:headless`), so they can be
// deleted, renamed or never made — and a README whose only picture of the window
// is a broken image link is worse than a README with no picture. This checks the
// links resolve and that each file is a real PNG, on every platform, without a
// browser.

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.join(__dirname, "..");

/** Every `![alt](src)` in a markdown file, as written. */
function imageLinks(file: string): { src: string; alt: string }[] {
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  const out: { src: string; alt: string }[] = [];
  for (const m of text.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g)) out.push({ alt: m[1], src: m[2] });
  return out;
}

const MARKDOWN = ["README.md", "docs/gui.md"];

describe("every image a document shows exists", () => {
  for (const file of MARKDOWN) {
    it(file, () => {
      const links = imageLinks(file);
      expect(links.length, `${file} shows no images at all`).toBeGreaterThan(0);
      for (const { src } of links) {
        // Relative to the document, which is how a markdown viewer resolves it.
        const target = path.resolve(ROOT, path.dirname(file), src);
        expect(fs.existsSync(target), `${file} points at ${src}, which is not there`).toBe(true);
        const bytes = fs.statSync(target).size;
        expect(bytes, `${src} is empty`).toBeGreaterThan(1000);
        // A real PNG starts with the 8-byte signature: a truncated or placeholder
        // file would pass the size check and still render as nothing.
        const head = fs.readFileSync(target).subarray(0, 8);
        expect(head.toString("hex"), `${src} is not a PNG`).toBe("89504e470d0a1a0a");
      }
    });
  }
});

describe("the README's window image is the current one", () => {
  it("is the screenshot the shot script writes, not a hand-drawn or stale path", () => {
    const links = imageLinks("README.md").map((l) => l.src);
    const gui = links.filter((s) => s.includes("docs/img/gui-"));
    expect(gui).toEqual(["docs/img/gui-run.png"]);
  });

  it("names the action it is showing, so it cannot silently become a different screen", () => {
    const [link] = imageLinks("README.md").filter((l) => l.src.includes("gui-run.png"));
    expect(link.alt.toLowerCase()).toContain("mints");
  });
});
