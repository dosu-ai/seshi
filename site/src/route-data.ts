// Starlight route middleware: each page that scripts/sync-docs.ts also wrote as Markdown points
// at it, so an agent that lands on the HTML finds the text.
import { defineRouteMiddleware } from "@astrojs/starlight/route-data";
import { SITE } from "../site.config.ts";
import pages from "./generated/pages.json" with { type: "json" };

const markdown = new Set(["index", ...pages.flatMap((group) => group.pages.map((p) => p.slug))]);

export const onRequest = defineRouteMiddleware(({ locals }) => {
  const { entry, head } = locals.starlightRoute;
  // The home page's id is "", and its Markdown is the index of every page.
  const slug = entry.id || "index";
  if (!markdown.has(slug)) return;
  head.push({
    tag: "link",
    attrs: { rel: "alternate", type: "text/markdown", href: `${SITE.base}/${slug}.md` },
  });
});
