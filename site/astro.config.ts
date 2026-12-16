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
      // Links each page to its Markdown copy (src/route-data.ts).
      routeMiddleware: "./src/route-data.ts",
      components: {
        Hero: "./src/components/Hero.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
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
