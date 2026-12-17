// Lays the built site out for Vercel in dist-vercel/: the site under its base path
// (dist-vercel/seshi/), as https://docs.dosu.dev/seshi/ forwards it, and the 404 page at the root
// as well, where Vercel looks for it. dist/ stays as GitHub Pages serves it. Run after astro build.

import { copyFileSync, cpSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { SITE } from "../site.config.ts";

const site = resolve(import.meta.dirname, "..");
const dist = join(site, "dist");
const out = join(site, "dist-vercel");

rmSync(out, { recursive: true, force: true });
cpSync(dist, join(out, SITE.base), { recursive: true });
copyFileSync(join(dist, "404.html"), join(out, "404.html"));
console.log(`staged dist/ at dist-vercel${SITE.base}/`);
