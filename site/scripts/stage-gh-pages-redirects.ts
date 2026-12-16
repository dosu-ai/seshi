// Build lightweight 1:1 redirect stubs for GitHub Pages (dosu-ai.github.io/seshi/)
// so existing bookmarks and crawlers move cleanly to https://docs.dosu.dev/seshi/,
// while keeping machine-readable Markdown and llms*.txt files (whose links point to
// docs.dosu.dev/seshi/) available for non-JS clients.

import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SITE } from "../site.config.ts";

const CANONICAL_BASE = `${SITE.origin}${SITE.base}`;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Map a built HTML file path relative to dist/ to its canonical URL on docs.dosu.dev/seshi/. */
export function targetUrlForHtmlPath(relativeHtmlPath: string): string {
  const normalized = relativeHtmlPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized === "index.html" || normalized === "404.html") {
    return `${CANONICAL_BASE}/`;
  }
  if (normalized.endsWith("/index.html")) {
    const dir = normalized.slice(0, -"/index.html".length);
    return `${CANONICAL_BASE}/${dir}/`;
  }
  return `${CANONICAL_BASE}/${normalized}`;
}

/** Plaintext agent docs preserved alongside redirect stubs for non-JS fetchers. */
export function isPlaintextDocPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\/+/, "");
  return (
    normalized.endsWith(".md") ||
    normalized === "llms.txt" ||
    normalized === "llms-small.txt" ||
    normalized === "llms-full.txt" ||
    normalized.startsWith("_llms-txt/")
  );
}

export function renderRedirectHtml(targetUrl: string, isNotFoundFallback = false): string {
  const escaped = escapeHtml(targetUrl);
  const redirectScript = isNotFoundFallback
    ? `const prefix = ${JSON.stringify(SITE.base)};
const rawPath = window.location.pathname;
const rest = rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
const suffix = rest.startsWith("/") ? rest : "/" + rest;
window.location.replace(${JSON.stringify(CANONICAL_BASE)} + suffix + window.location.search + window.location.hash);`
    : `window.location.replace(${JSON.stringify(targetUrl)} + window.location.search + window.location.hash);`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Redirecting to ${escaped}</title>
  <meta name="robots" content="noindex, follow">
  <link rel="canonical" href="${escaped}">
  <meta http-equiv="refresh" content="0; url=${escaped}">
  <script>${redirectScript}</script>
</head>
<body>
  <p>seshi documentation has moved to <a href="${escaped}">${escaped}</a>.</p>
</body>
</html>
`;
}

function collectFiles(dir: string, root = dir): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, root));
    } else if (entry.isFile()) {
      results.push(relative(root, full));
    }
  }
  return results.sort();
}

export function stageGitHubPagesRedirects(siteDir: string): { html: number; plaintext: number } {
  const distDir = join(siteDir, "dist");
  const outDir = join(siteDir, "dist-gh-pages");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  let html = 0;
  let plaintext = 0;

  for (const relPath of collectFiles(distDir)) {
    const outPath = join(outDir, relPath);
    if (relPath.endsWith(".html")) {
      const targetUrl = targetUrlForHtmlPath(relPath);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, renderRedirectHtml(targetUrl, relPath === "404.html"), "utf8");
      html += 1;
    } else if (isPlaintextDocPath(relPath)) {
      mkdirSync(dirname(outPath), { recursive: true });
      copyFileSync(join(distDir, relPath), outPath);
      plaintext += 1;
    }
  }

  return { html, plaintext };
}

const isMain = resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1] ?? "");
if (isMain) {
  const siteDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const counts = stageGitHubPagesRedirects(siteDir);
  console.log(
    `staged ${counts.html} GitHub Pages redirect pages and ${counts.plaintext} plaintext files in dist-gh-pages/`,
  );
}
