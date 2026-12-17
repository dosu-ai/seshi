import { satteri } from "@astrojs/markdown-satteri";
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import starlightLlmsTxt from "starlight-llms-txt";
import starlightOpenAPI, { openAPISidebarGroups } from "starlight-openapi";
import { forAgents, pageList } from "./scripts/for-agents.ts";
import { SITE } from "./site.config.ts";
import pages from "./src/generated/pages.json" with { type: "json" };
import sidebar from "./src/generated/sidebar.json" with { type: "json" };

const siteUrl = `${SITE.origin}${SITE.base}/`;
// llms-small.txt holds the home page, the overview, and the core user guides; deployment,
// security, integration, and developer reference groups are each exposed as separate sets,
// and every page is included in llms-full.txt.
const userGroupLabels = ["Get started", "Search and AI"] as const;
const userGroups = new Set<string>(userGroupLabels);
for (const label of userGroupLabels) {
  if (!sidebar.some((group) => group.label === label)) {
    throw new Error(`docs/README.md is missing "${label}" required for llms-small.txt`);
  }
}
const referenceGroups = sidebar.filter((group) => !userGroups.has(group.label));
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
        "Open-source CLI, capture hooks, and server that capture coding-agent sessions, redact secrets, and store searchable traces in your own object storage.",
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
  markdown: { processor: satteri({ features: { smartPunctuation: false } }) },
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
        SiteTitle: "./src/components/SiteTitle.astro",
        SocialIcons: "./src/components/SocialIcons.astro",
        TableOfContents: "./src/components/TableOfContents.astro",
      },
      // Dark terminal code blocks in both themes for consistent contrast.
      expressiveCode: {
        themes: ["github-dark-default"],
        styleOverrides: {
          borderColor: "var(--seshi-code-border)",
          borderRadius: "10px",
          codeBackground: "#0f1420",
          codeFontFamily: "var(--__sl-font-mono)",
          codeFontSize: "0.845rem",
          codeLineHeight: "1.6",
          codePaddingBlock: "0.95rem",
          codePaddingInline: "1.1rem",
          frames: {
            editorActiveTabBackground: "#0f1420",
            editorTabBarBackground: "#171e2d",
            editorTabBarBorderBottomColor: "#242e42",
            frameBoxShadowCssValue: "0 1px 2px rgba(0, 0, 0, 0.08)",
            terminalBackground: "#0f1420",
            terminalTitlebarBackground: "#171e2d",
            terminalTitlebarBorderBottomColor: "#242e42",
          },
        },
      },
      social: [{ icon: "github", label: "GitHub", href: SITE.repo }],
      customCss: [
        "@fontsource-variable/manrope",
        "@fontsource-variable/jetbrains-mono",
        "./src/styles/brand.css",
      ],
      sidebar: [
        { label: "Overview", link: "/overview/" },
        ...sidebar.map((group) => ({ label: group.label, items: group.items })),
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
          exclude: referenceGroups.flatMap((group) => group.items),
          customSets: referenceGroups.map((group) => ({
            label: group.label,
            paths: group.items,
            description: `the pages under "${group.label}": ${group.items.join(", ")}`,
          })),
        }),
        starlightLinksValidator({
          exclude: [`${SITE.base}/api`, `${SITE.base}/api/**`],
        }),
      ],
    }),
  ],
});
