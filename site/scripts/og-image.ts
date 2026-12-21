// Draws the site's social card, site/src/assets/og.png (1200x630): the outlined lockup and three
// lines set in Mona Sans, the docs' typeface, as paths, so the card looks the same wherever it is
// rendered. Run it again after changing the lockup or the words: bun run og. It needs the
// repository's own packages installed (bun install at the root, for fontkit) and downloads the
// pinned font once: fontkit cannot set a weight in the compressed copy the site itself uses.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as fontkit from "fontkit";
import sharp from "sharp";
import { type OutlineFont, outlinePath, sha256 } from "../../scripts/brand/outline-wordmark.ts";

/** Mona Sans (OFL-1.1) in Google Fonts' repository, at one commit. */
const MONA_SANS = {
  url: "https://raw.githubusercontent.com/google/fonts/8b0a1d0f5983c89bc2b93f1b5fb55f9e252744b5/ofl/monasans/MonaSans%5Bwdth%2Cwght%5D.ttf",
  sha256: "fd6e79634b5ae804a45aac7e2e3c2a325b41291fba59034f4732b0135b8475b3",
};

const site = resolve(import.meta.dirname, "..");
const root = resolve(site, "..");

const { color_tokens: tokens } = JSON.parse(
  readFileSync(join(root, "brand/tokens.json"), "utf8"),
) as { color_tokens: Record<string, string> };

const cache = join(tmpdir(), "seshi-brand", `${MONA_SANS.sha256}.ttf`);
if (!existsSync(cache)) {
  const response = await fetch(MONA_SANS.url);
  if (!response.ok) throw new Error(`${MONA_SANS.url}: HTTP ${response.status}`);
  mkdirSync(join(tmpdir(), "seshi-brand"), { recursive: true });
  writeFileSync(cache, new Uint8Array(await response.arrayBuffer()));
}
const bytes = readFileSync(cache);
if (sha256(bytes) !== MONA_SANS.sha256) throw new Error(`${cache} is not ${MONA_SANS.url}`);
const monaSans = fontkit.create(bytes) as fontkit.Font;

function line(text: string, x: number, y: number, size: number, weight: number, fill: string) {
  const font = monaSans.getVariation({ wght: weight }) as unknown as OutlineFont;
  const d = outlinePath(font, {
    element: "",
    text,
    x,
    y,
    fontFamily: "Mona Sans",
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
  ${line("Every session has a thread.", 96, 440, 64, 700, tokens.paper ?? "#F6F4EE")}
  ${line("Capture, redact, store, and search coding-agent sessions.", 96, 512, 30, 500, "#B9C1D0")}
  ${line("docs.dosu.dev/seshi", 96, 566, 26, 700, tokens.thread_mint ?? "#76D6C6")}
</svg>`;

const out = join(site, "src/assets/og.png");
mkdirSync(join(site, "src/assets"), { recursive: true });
await sharp(Buffer.from(svg)).png({ compressionLevel: 9, palette: true }).toFile(out);
console.log(`wrote ${out}`);
