// Turns the Markdown in docs/ into Starlight pages. docs/ stays the source: GitHub renders it as
// it is, so it has no frontmatter and links to its siblings as `cli.md#flags` and to the rest of
// the repository as `../spec/layout.md`. This module does the conversion as pure functions;
// sync-docs.ts does the file system work.

import { posix } from "node:path";

/** Where the site lives and what it links to outside docs/. */
export interface SiteContext {
  /** The site's base path, with no trailing slash: "/seshi", or "" at a domain's root. */
  base: string;
  /** The repository's web address: https://github.com/dosu-ai/seshi. */
  repo: string;
  /** The branch or tag that links outside docs/ point at. */
  ref: string;
  /** The Markdown files directly in docs/, by file name: "cli.md", "README.md". */
  pages: ReadonlySet<string>;
  /** Other files directly in docs/ that the site serves at its root, by file name. */
  assets: ReadonlySet<string>;
  /** Whether a path from the repository root is a directory ("deploy/compose"). */
  isDir: (repoPath: string) => boolean;
}

/** The page's URL slug for a file in docs/. README.md, the docs' table of contents, is the
 * overview; the site's home page is site/src/home.mdx. */
export function slugFor(fileName: string): string {
  return fileName === "README.md" ? "overview" : fileName.replace(/\.md$/, "").toLowerCase();
}

/** Where a link in a docs/ page should go on the site. */
export function rewriteHref(href: string, site: SiteContext): string {
  // Absolute URLs (https:, mailto:), anchors on the same page, and site-absolute paths stay.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#") || href.startsWith("/")) {
    return href;
  }
  const cut = href.search(/[?#]/);
  const path = cut === -1 ? href : href.slice(0, cut);
  const suffix = cut === -1 ? "" : href.slice(cut);
  const repoPath = posix.normalize(posix.join("docs", path)).replace(/\/$/, "");
  if (repoPath.startsWith("..")) return href;

  const inDocs = repoPath.startsWith("docs/") ? repoPath.slice("docs/".length) : undefined;
  if (inDocs !== undefined && !inDocs.includes("/")) {
    if (site.pages.has(inDocs)) {
      return `${site.base}/${slugFor(inDocs)}/${suffix}`;
    }
    if (site.assets.has(inDocs)) return `${site.base}/${inDocs}${suffix}`;
  }
  return outsideLink(repoPath, suffix, site);
}

/** A link to a file the site does not publish: the design notes in docs/seshi/, spec/, deploy/
 * and the rest of the repository. */
export function outsideLink(repoPath: string, suffix: string, site: SiteContext): string {
  const kind = site.isDir(repoPath) ? "tree" : "blob";
  return `${site.repo}/${kind}/${site.ref}/${repoPath}${suffix}`;
}

function nextFenceState(line: string, current: string | undefined): { fence: string | undefined; isMarker: boolean } {
  if (current !== undefined) {
    const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/)?.[1];
    if (close && close[0] === current[0] && close.length >= current.length) {
      return { fence: undefined, isMarker: true };
    }
    return { fence: current, isMarker: false };
  }
  const open = line.match(/^\s{0,3}(`{3,}|~{3,})/)?.[1];
  if (open) return { fence: open, isMarker: true };
  return { fence: undefined, isMarker: false };
}

/** Rewrites every inline link and link definition outside code. Fenced blocks and inline code
 * are copied as they are, so a `[x](y.md)` written as an example stays an example. */
export function rewriteLinks(markdown: string, site: SiteContext): string {
  const lines = markdown.split("\n");
  let fence: string | undefined;
  return lines
    .map((line) => {
      const state = nextFenceState(line, fence);
      const wasInFence = fence !== undefined;
      fence = state.fence;
      if (wasInFence || state.isMarker) return line;
      const definition = line.match(/^(\s{0,3}\[[^\]]+\]:\s*)(\S+)(.*)$/);
      if (definition) {
        return `${definition[1]}${rewriteHref(definition[2] ?? "", site)}${definition[3]}`;
      }
      return line
        .split(/(`+[^`]*`+)/)
        .map((part, i) =>
          i % 2 === 1
            ? part
            : part.replace(
                /\]\(([^)\s]+)((?:\s+"[^"]*")?)\)/g,
                (_, target: string, title: string) => `](${rewriteHref(target, site)}${title})`,
              ),
        )
        .join("");
    })
    .join("\n");
}

/** The page's title (its first-level heading), and the body without the heading, which Starlight
 * draws from the title. */
export function splitPage(markdown: string): { title: string; body: string } {
  const heading = markdown.match(/^# (.+)\n+/m);
  if (!heading || heading.index === undefined) {
    throw new Error("a docs page has no first-level heading (# Title) for its title");
  }
  const title = heading[1]?.trim() ?? "";
  const body = markdown.slice(0, heading.index) + markdown.slice(heading.index + heading[0].length);
  return { title, body };
}

const CALLOUT_MAP: Record<string, { type: string; title?: string }> = {
  NOTE: { type: "note" },
  TIP: { type: "tip" },
  IMPORTANT: { type: "note", title: "Important" },
  WARNING: { type: "caution" },
  CAUTION: { type: "danger" },
};

/** Converts GitHub-Flavored Markdown callouts (`> [!NOTE]`, `> [!WARNING]`, etc.) into
 * Starlight aside directives (`:::note`, `:::caution`, etc.) outside fenced code blocks. */
export function convertCallouts(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let fence: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const state = nextFenceState(line, fence);
    const wasInFence = fence !== undefined;
    fence = state.fence;
    if (wasInFence || state.isMarker) {
      out.push(line);
      continue;
    }

    const header = line.match(/^(\s*)>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/);
    if (!header) {
      out.push(line);
      continue;
    }

    const indent = header[1] ?? "";
    const kind = CALLOUT_MAP[header[2] ?? ""];
    if (!kind) {
      out.push(line);
      continue;
    }

    const body: string[] = [];
    const contRe = new RegExp(`^${indent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>`);
    while (i + 1 < lines.length && contRe.test(lines[i + 1] ?? "")) {
      i++;
      body.push(indent + (lines[i] ?? "").slice(indent.length).replace(/^>\s?/, ""));
    }

    const opener = kind.title
      ? `${indent}:::${kind.type}[${kind.title}]`
      : `${indent}:::${kind.type}`;
    out.push(opener, ...body, `${indent}:::`);
  }

  return out.join("\n");
}

/** The page's Markdown with the frontmatter Starlight needs. JSON strings are valid YAML. */
export function toStarlightPage(
  fileName: string,
  markdown: string,
  description: string,
  site: SiteContext,
): string {
  const { title, body } = splitPage(markdown);
  const front = [
    "---",
    `title: ${JSON.stringify(title)}`,
    `description: ${JSON.stringify(description)}`,
    `editUrl: ${JSON.stringify(`${site.repo}/edit/${site.ref}/docs/${fileName}`)}`,
    "---",
    "",
  ];
  return front.join("\n") + convertCallouts(rewriteLinks(body, site));
}

/** The page as plain Markdown, served beside its HTML at <base>/<slug>.md for agents and other
 * readers that want the text: the title as a heading, then the body with every link made absolute
 * under `origin`, so the file reads the same wherever it is copied to. */
export function toMarkdownPage(markdown: string, site: SiteContext, origin: string): string {
  const { title, body } = splitPage(markdown);
  const text = rewriteLinks(body, { ...site, base: `${origin}${site.base}` });
  return `# ${title}\n\n${text.trimEnd()}\n`;
}

export interface SidebarItem {
  slug: string;
  /** What the index calls the page, which the sidebar uses too. */
  label: string;
  /** The index's sentence about the page, as plain text. Search engines, llms.txt and the home
   * page all describe the page with it. */
  description: string;
}

export interface SidebarGroup {
  label: string;
  items: SidebarItem[];
}

/** The sidebar, read from the tables in docs/README.md: one group per `## Heading`, one item per
 * row whose first cell links to a page in docs/. Throws when a page is in no table, so the index
 * and the sidebar cannot drift apart. */
export function sidebarFromIndex(index: string, pages: ReadonlySet<string>): SidebarGroup[] {
  const groups: SidebarGroup[] = [];
  const listed = new Set<string>();
  for (const line of index.split("\n")) {
    const heading = line.match(/^## (.+)$/);
    if (heading) {
      groups.push({ label: heading[1]?.trim() ?? "", items: [] });
      continue;
    }
    const row = line.match(/^\|\s*\[([^\]]*)\]\(([^)#\s]+)[^)]*\)\s*\|\s*(.*?)\s*\|?\s*$/);
    const [, label = "", target = "", description = ""] = row ?? [];
    const group = groups.at(-1);
    if (!group || !pages.has(target) || target === "README.md") continue;
    if (!description) throw new Error(`docs/README.md does not describe ${target}`);
    group.items.push({ slug: slugFor(target), label, description: description.replaceAll("`", "") });
    listed.add(target);
  }
  const missing = [...pages].filter((page) => page !== "README.md" && !listed.has(page));
  if (missing.length > 0) {
    throw new Error(
      `docs/README.md does not list ${missing.join(", ")}: add each to one of its tables`,
    );
  }
  return groups.filter((group) => group.items.length > 0);
}
