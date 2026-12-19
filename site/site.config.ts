// Where the site is published. It is a static site under one path, /seshi, so it can share a
// domain: https://docs.dosu.dev rewrites /seshi/* to the Vercel deployment (vercel.json), which
// serves the build from /seshi/. Canonical links, the sitemap and llms.txt use `origin` + `base`.
// To serve it at a domain's root instead, set `base` to "" and drop "/seshi" from the hero links
// in src/home.mdx.
export const SITE = {
  origin: "https://docs.dosu.dev",
  base: "/seshi",
  repo: "https://github.com/dosu-ai/seshi",
  ref: "main",
  // The docs this site sits inside, linked from the header.
  parent: { name: "Dosu Docs", href: "https://docs.dosu.dev/" },
} as const;
