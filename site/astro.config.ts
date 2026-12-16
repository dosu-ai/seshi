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
// llms-small.txt holds the home page, the overview and the pages for using seshi; the groups for
// running and building on a server are each a set of their own, and all are in llms-full.txt.
const userGroup = "Using it";
if (!sidebar.some((group) => group.label === userGroup)) {
  throw new Error(`docs/README.md has no "${userGroup}" section for llms-small.txt`);
}
const referenceGroups = sidebar.filter((group) => group.label !== userGroup);
const description =
  "Capture, redact, store and search coding-agent sessions, in your own storage.";
const dosu = { "@type": "Organization", name: "Dosu", url: "https://dosu.dev" };
// What search engines and answer engines read about the site and the tool it documents.
const structuredData = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      "@id": `${siteUrl}#website`,
      url: siteUrl,
      name: "seshi docs",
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
        "An open source toolkit that captures a team's coding-agent sessions, redacts them, and keeps them in the team's own storage, where people and agents can search them.",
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
          attrs: { property: "og:image:alt", content: "seshi: Every session has a thread." },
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
        Hero: "./src/components/Hero.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
        SocialIcons: "./src/components/SocialIcons.astro",
      },
      // Code sits on a night-ink panel in both themes, like a terminal.
      expressiveCode: {
        themes: ["github-dark-default"],
        styleOverrides: {
          borderColor: "var(--seshi-rule)",
          borderRadius: "8px",
          codeBackground: "#10151f",
          codeFontFamily: "var(--__sl-font-mono)",
          frames: {
            editorActiveTabBackground: "#10151f",
            editorTabBarBackground: "#1d2433",
            frameBoxShadowCssValue: "none",
            terminalBackground: "#10151f",
            terminalTitlebarBackground: "#1d2433",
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
            `seshi is one binary: the server, the CLI, and the hooks that capture coding-agent sessions. The pages come from docs/ in ${SITE.repo}.`,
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
        starlightLinksValidator(),
      ],
    }),
  ],
});
