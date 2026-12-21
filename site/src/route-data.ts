// Starlight route middleware. Each page that scripts/sync-docs.ts also wrote as Markdown points at
// it, so an agent that lands on the HTML finds the text. The sidebar shows the guides or the API
// reference, whichever the page belongs to, as the tabs in the header do.
import { defineRouteMiddleware, type StarlightRouteData } from "@astrojs/starlight/route-data";
import { SITE } from "../site.config.ts";
import pages from "./generated/pages.json" with { type: "json" };

type SidebarEntry = StarlightRouteData["sidebar"][number];

const markdown = new Set(["index", ...pages.flatMap((group) => group.pages.map((p) => p.slug))]);
const api = `${SITE.base}/api/`;

const isApi = (entry: SidebarEntry): boolean =>
  entry.type === "link" ? entry.href.startsWith(api) : entry.entries.some(isApi);

export const onRequest = defineRouteMiddleware(async ({ locals, url }, next) => {
  // starlight-openapi fills in the API's part of the sidebar in its own middleware.
  await next();
  const route = locals.starlightRoute;
  route.sidebar = url.pathname.startsWith(api)
    ? route.sidebar.filter(isApi).flatMap((entry) => (entry.type === "group" ? entry.entries : entry))
    : route.sidebar.filter((entry) => !isApi(entry));

  // The home page's id is "", and its Markdown is the index of every page.
  const slug = route.entry.id || "index";
  if (!markdown.has(slug)) return;
  route.head.push({
    tag: "link",
    attrs: { rel: "alternate", type: "text/markdown", href: `${SITE.base}/${slug}.md` },
  });
});
