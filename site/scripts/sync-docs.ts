// Builds the site's inputs from the repository: the pages from docs/*.md, the sidebar from the
// tables in docs/README.md, and the favicon from brand/. It also writes each page as plain
// Markdown into public/ (served as /seshi/<slug>.md, with /seshi/index.md listing them) for
// agents. Everything it writes is generated and ignored by git; `astro dev` and `astro build` run
// it first.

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
import { forAgents, type PageGroup, type PageSummary, pageList } from "./for-agents.ts";
import {
  type SiteContext,
  sidebarFromIndex,
  slugFor,
  splitPage,
  toMarkdownPage,
  toStarlightPage,
} from "./docs-source.ts";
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
const publicDir = join(site, "public");
rmSync(publicDir, { recursive: true, force: true });
mkdirSync(publicDir, { recursive: true });
// The home page is the one page written for the site alone, so it lives in site/src.
copyFileSync(join(site, "src/home.mdx"), join(content, "index.mdx"));
const sidebar = sidebarFromIndex(readFileSync(join(docs, "README.md"), "utf8"), pages);
const descriptions = new Map(
  sidebar.flatMap((group) => group.items.map(({ slug, description }) => [slug, description])),
);
descriptions.set(slugFor("README.md"), "What Seshi does, and every guide by topic.");
const titles = new Map<string, string>();
for (const page of pages) {
  const slug = slugFor(page);
  const markdown = readFileSync(join(docs, page), "utf8");
  const description = descriptions.get(slug) ?? "";
  try {
    writeFileSync(
      join(content, `${slug}.md`),
      toStarlightPage(page, markdown, description, context),
    );
    writeFileSync(join(publicDir, `${slug}.md`), toMarkdownPage(markdown, context, SITE.origin));
    titles.set(slug, splitPage(markdown).title);
  } catch (error) {
    throw new Error(`docs/${page}: ${(error as Error).message}`);
  }
}

const generated = join(site, "src/generated");
mkdirSync(generated, { recursive: true });
writeFileSync(join(generated, "sidebar.json"), `${JSON.stringify(sidebar, null, 2)}\n`);

// The pages in sidebar order, for llms.txt (astro.config.ts) and the Markdown index below.
const summary = (slug: string): PageSummary => ({
  slug,
  title: titles.get(slug) ?? slug,
  description: descriptions.get(slug) ?? "",
});
const groups: PageGroup[] = [
  { label: "Start here", pages: [summary("overview")] },
  ...sidebar.map((group) => ({
    label: group.label,
    pages: group.items.map((item) => summary(item.slug)),
  })),
];
writeFileSync(join(generated, "pages.json"), `${JSON.stringify(groups, null, 2)}\n`);
const siteUrl = `${SITE.origin}${SITE.base}/`;
const home = parseYaml(readFileSync(join(site, "src/home.mdx"), "utf8").split("---")[1] ?? "");
writeFileSync(
  join(publicDir, "index.md"),
  [
    "# seshi documentation",
    "",
    `> ${home.description}`,
    "",
    forAgents(siteUrl),
    "",
    pageList(groups, siteUrl),
    "",
    `The HTTP API's reference is at ${siteUrl}api/, from ${SITE.repo}/blob/${SITE.ref}/spec/openapi.yaml.`,
    "",
  ].join("\n"),
);

// The HTTP API's spec as one document, for starlight-openapi (openapi-bundle.ts says why).
const schemas = Object.fromEntries(
  readdirSync(join(root, "spec/schemas"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => [name, JSON.parse(readFileSync(join(root, "spec/schemas", name), "utf8"))]),
);
const openapi = parseYaml(readFileSync(join(root, "spec/openapi.yaml"), "utf8"));
writeFileSync(join(generated, "openapi.json"), JSON.stringify(bundleOpenAPI(openapi, schemas)));

copyFileSync(join(root, "brand/glyph/seshi-glyph-badge.svg"), join(publicDir, "favicon.svg"));
// The social card, drawn by scripts/og-image.ts.
copyFileSync(join(site, "src/assets/og.png"), join(publicDir, "og.png"));
for (const asset of assets) copyFileSync(join(docs, asset), join(publicDir, asset));

console.log(`synced ${pages.size} pages and ${assets.size} assets from docs/`);
