import { satteri } from "@astrojs/markdown-satteri";
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import starlightLlmsTxt from "starlight-llms-txt";
import starlightOpenAPI, { openAPISidebarGroups } from "starlight-openapi";
import { forAgents, pageList } from "./scripts/for-agents.ts";
import { shortCode, tableLabels } from "./scripts/markdown-plugins.ts";
import { SITE } from "./site.config.ts";
import pages from "./src/generated/pages.json" with { type: "json" };
import sidebar from "./src/generated/sidebar.json" with { type: "json" };

const siteUrl = `${SITE.origin}${SITE.base}/`;
// llms-small.txt holds the home page, the overview, and the core user guides; deployment,
// security, integration, and developer reference groups are each exposed as separate sets,
// and every page is included in llms-full.txt.
const userGroupLabels = ["Get started", "Capture", "Search and AI"] as const;
const userGroups = new Set<string>(userGroupLabels);
for (const label of userGroupLabels) {
  if (!sidebar.some((group) => group.label === label)) {
    throw new Error(`docs/README.md is missing "${label}" required for llms-small.txt`);
  }
}
const referenceGroups = sidebar.filter((group) => !userGroups.has(group.label));
const slugs = (group: (typeof sidebar)[number]) => group.items.map((item) => item.slug);
const description =
  "Capture, redact, store, and search coding-agent sessions in your own object storage.";
const dosu = { "@type": "Organization", name: "Dosu", url: "https://dosu.dev" };
// Structured metadata for search engines and answer engines.
const structuredData = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      "@id": `${siteUrl}#website`,
      url: siteUrl,
      name: "Seshi Docs",
      description,
      inLanguage: "en",
      publisher: dosu,
      isPartOf: { "@type": "WebSite", name: SITE.parent.name, url: SITE.parent.href },
    },
    {
      "@type": "SoftwareApplication",
      "@id": `${siteUrl}#software`,
      name: "seshi",
      description:
        "An open source CLI, capture hooks, and server that record coding-agent sessions, redact secrets, and store searchable traces in your own object storage.",
      applicationCategory: "DeveloperApplication",
      operatingSystem: "macOS, Linux, Windows",
      url: siteUrl,
      softwareHelp: { "@type": "CreativeWork", url: siteUrl },
      downloadUrl: `${SITE.repo}/releases/latest`,
      installUrl: `${siteUrl}install/`,
      sameAs: [SITE.repo, "https://www.npmjs.com/package/@dosu/seshi"],
      license: "https://opensource.org/licenses/MIT",
      isAccessibleForFree: true,
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      image: `${siteUrl}og.png`,
      publisher: dosu,
    },
  ],
};

export default defineConfig({
  site: SITE.origin,
  base: SITE.base,
  // Smart punctuation would turn the `--flag` and `->` in prose into dashes and arrows.
  markdown: {
    processor: satteri({
      features: { smartPunctuation: false },
      hastPlugins: [shortCode, tableLabels],
    }),
  },
  integrations: [
    starlight({
      title: "seshi",
      description,
      favicon: "/favicon.svg",
      head: [
        // The social card, drawn by scripts/og-image.ts. Starlight sets the card type itself.
        { tag: "meta", attrs: { property: "og:image", content: `${siteUrl}og.png` } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
        {
          tag: "meta",
          attrs: {
            property: "og:image:alt",
            content: "Seshi documentation: capture, redact, store, and search coding-agent sessions.",
          },
        },
        { tag: "meta", attrs: { name: "twitter:image", content: `${siteUrl}og.png` } },
        {
          tag: "script",
          attrs: { type: "application/ld+json" },
          content: JSON.stringify(structuredData),
        },
      ],
      // Links each page to its Markdown copy (src/route-data.ts).
      routeMiddleware: "./src/route-data.ts",
      components: {
        Header: "./src/components/Header.astro",
        Hero: "./src/components/Hero.astro",
        PageTitle: "./src/components/PageTitle.astro",
        Sidebar: "./src/components/Sidebar.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
        TableOfContents: "./src/components/TableOfContents.astro",
      },
      customCss: [
        "@fontsource-variable/mona-sans",
        "@fontsource-variable/jetbrains-mono",
        "./src/styles/brand.css",
      ],
      sidebar: [
        { label: "Overview", link: "/overview/" },
        ...sidebar.map((group) => ({
          label: group.label,
          items: group.items.map(({ slug, label }) => ({ slug, label })),
        })),
        ...openAPISidebarGroups,
      ],
      plugins: [
        starlightOpenAPI([
          {
            base: "api",
            // spec/openapi.yaml with spec/schemas/ folded in (scripts/openapi-bundle.ts).
            schema: "./src/generated/openapi.json",
            sidebar: { label: "HTTP API" },
          },
        ]),
        starlightLlmsTxt({
          projectName: "seshi",
          details: [
            `Seshi is a single binary containing the CLI, capture hooks, and HTTP server. Documentation source files live in docs/ in ${SITE.repo}.`,
            forAgents(siteUrl),
            pageList(pages, siteUrl),
          ].join("\n\n"),
          exclude: referenceGroups.flatMap(slugs),
          customSets: referenceGroups.map((group) => ({
            label: group.label,
            paths: slugs(group),
            description: `the pages under "${group.label}": ${slugs(group).join(", ")}`,
          })),
        }),
        starlightLinksValidator({
          exclude: [`${SITE.base}/api`, `${SITE.base}/api/**`],
        }),
      ],
    }),
  ],
});
