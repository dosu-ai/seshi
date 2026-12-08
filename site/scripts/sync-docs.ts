// Builds the site's inputs from the repository: the pages from docs/*.md, the sidebar from the
// tables in docs/README.md, and the favicon from brand/. Everything it writes is generated and
// ignored by git; `astro dev` and `astro build` run it first.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { SITE } from "../site.config.ts";
import { type SiteContext, sidebarFromIndex, slugFor, toStarlightPage } from "./docs-source.ts";
import { bundleOpenAPI } from "./openapi-bundle.ts";

const site = resolve(import.meta.dirname, "..");
const root = resolve(site, "..");
const docs = join(root, "docs");

const files = readdirSync(docs, { withFileTypes: true }).filter((entry) => entry.isFile());
const pages = new Set(files.map((f) => f.name).filter((name) => name.endsWith(".md")));
const assets = new Set(files.map((f) => f.name).filter((name) => /\.(svg|png)$/.test(name)));

const context: SiteContext = {
  base: SITE.base,
  repo: SITE.repo,
  ref: SITE.ref,
  pages,
  assets,
  isDir: (repoPath) => {
    const path = join(root, repoPath);
    return existsSync(path) && statSync(path).isDirectory();
  },
};

const content = join(site, "src/content/docs");
rmSync(content, { recursive: true, force: true });
mkdirSync(content, { recursive: true });
// The home page is the one page written for the site alone, so it lives in site/src.
copyFileSync(join(site, "src/home.mdx"), join(content, "index.mdx"));
for (const page of pages) {
  const slug = slugFor(page);
  const markdown = readFileSync(join(docs, page), "utf8");
  try {
    writeFileSync(join(content, `${slug}.md`), toStarlightPage(page, markdown, context));
  } catch (error) {
    throw new Error(`docs/${page}: ${(error as Error).message}`);
  }
}

const generated = join(site, "src/generated");
mkdirSync(generated, { recursive: true });
const sidebar = sidebarFromIndex(readFileSync(join(docs, "README.md"), "utf8"), pages);
writeFileSync(join(generated, "sidebar.json"), `${JSON.stringify(sidebar, null, 2)}\n`);

// The HTTP API's spec as one document, for starlight-openapi (openapi-bundle.ts says why).
const schemas = Object.fromEntries(
  readdirSync(join(root, "spec/schemas"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => [name, JSON.parse(readFileSync(join(root, "spec/schemas", name), "utf8"))]),
);
const openapi = parseYaml(readFileSync(join(root, "spec/openapi.yaml"), "utf8"));
writeFileSync(join(generated, "openapi.json"), JSON.stringify(bundleOpenAPI(openapi, schemas)));

const publicDir = join(site, "public");
mkdirSync(publicDir, { recursive: true });
copyFileSync(join(root, "brand/glyph/seshi-glyph-badge.svg"), join(publicDir, "favicon.svg"));
for (const asset of assets) copyFileSync(join(docs, asset), join(publicDir, asset));

console.log(`synced ${pages.size} pages and ${assets.size} assets from docs/`);
