// The links around the docs, which the header shows on a wide screen and the menu on a narrow one.
import { SITE } from "../../site.config.ts";

export const API = `${SITE.base}/api/`;

/** The site's two halves, each with its own sidebar (src/route-data.ts). */
export const tabs = [
  { label: "Guides", href: `${SITE.base}/overview/`, api: false },
  { label: "API reference", href: API, api: true },
] as const;

export const shortcuts = [
  { label: "Install", href: `${SITE.base}/install/` },
  { label: "CLI", href: `${SITE.base}/cli/` },
  { label: "MCP", href: `${SITE.base}/agents/` },
] as const;

export const resources = [
  { ...SITE.parent, label: "Dosu", description: "Set up and run Dosu." },
  {
    label: "Bordeaux",
    href: `${SITE.origin}/bordeaux/`,
    description: "Coordinate work on a shared board.",
  },
  { label: "GitHub", href: SITE.repo, description: "Read the source and report issues." },
  { label: "dosu.dev", href: "https://dosu.dev", description: "See what Dosu does." },
] as const;
