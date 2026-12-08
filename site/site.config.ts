// Where the site is published. GitHub Pages serves a project site at <owner>.github.io/<repo>/,
// so the base path is the repository's name. With a custom domain, set `origin` to it and `base`
// to "", and drop "/seshi" from the hero links in src/home.mdx.
export const SITE = {
  origin: "https://dosu-ai.github.io",
  base: "/seshi",
  repo: "https://github.com/dosu-ai/seshi",
  ref: "main",
} as const;
