// Draws the site's social card, site/src/assets/og.png (1200x630): the outlined lockup and three
// lines set in Manrope as paths, so the card looks the same wherever it is rendered. Run it again
// after changing the lockup or the words: bun run og. It needs the repository's own packages
// installed (bun install at the root, for fontkit) and downloads the pinned Manrope once.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as fontkit from "fontkit";
import sharp from "sharp";
import {
  MANROPE,
  type OutlineFont,
  outlinePath,
  sha256,
} from "../../scripts/brand/outline-wordmark.ts";

const site = resolve(import.meta.dirname, "..");
const root = resolve(site, "..");

const { color_tokens: tokens } = JSON.parse(
  readFileSync(join(root, "brand/tokens.json"), "utf8"),
) as { color_tokens: Record<string, string> };

const cache = join(tmpdir(), "seshi-brand", `${MANROPE.sha256}.ttf`);
if (!existsSync(cache)) {
  const response = await fetch(MANROPE.url);
  if (!response.ok) throw new Error(`${MANROPE.url}: HTTP ${response.status}`);
  mkdirSync(join(tmpdir(), "seshi-brand"), { recursive: true });
  writeFileSync(cache, new Uint8Array(await response.arrayBuffer()));
}
const bytes = readFileSync(cache);
if (sha256(bytes) !== MANROPE.sha256) throw new Error(`${cache} is not ${MANROPE.source}`);
const manrope = fontkit.create(bytes) as fontkit.Font;

function line(text: string, x: number, y: number, size: number, weight: number, fill: string) {
  const font = manrope.getVariation({ wght: weight }) as unknown as OutlineFont;
  const d = outlinePath(font, {
    element: "",
    text,
    x,
    y,
    fontFamily: "Manrope",
    fontSize: size,
    fontWeight: weight,
    letterSpacing: -size * 0.02,
    fill,
  });
  return `<path d="${d}" fill="${fill}"/>`;
}

const lockup = readFileSync(join(root, "brand/lockup/seshi-lockup-dark-outlined.svg"), "utf8")
  .replace(/^[\s\S]*?<svg\b[^>]*>/, "")
  .replace(/<\/svg>\s*$/, "")
  .replace(/<!--[\s\S]*?-->|<title>[\s\S]*?<\/title>/g, "");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <rect width="1200" height="630" fill="${tokens.night_ink}"/>
  <g transform="translate(84 96) scale(2.1)">${lockup}</g>
  ${line("Every session has a thread.", 96, 440, 64, 800, tokens.paper ?? "#F6F4EE")}
  ${line("Capture, redact and search your team's coding-agent sessions.", 96, 512, 30, 500, "#B9C1D0")}
  ${line("docs.dosu.dev/seshi", 96, 566, 26, 700, tokens.thread_mint ?? "#76D6C6")}
</svg>`;

const out = join(site, "src/assets/og.png");
mkdirSync(join(site, "src/assets"), { recursive: true });
await sharp(Buffer.from(svg)).png({ compressionLevel: 9, palette: true }).toFile(out);
console.log(`wrote ${out}`);
