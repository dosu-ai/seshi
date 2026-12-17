// What a coding agent reading these docs should know first, and the list of pages, as Markdown.
// llms.txt (astro.config.ts) and /seshi/index.md (sync-docs.ts) carry both; llms.txt allows no
// headings in its details, so neither uses one. The home page says the same in src/home.mdx.

export interface PageSummary {
  slug: string;
  title: string;
  description?: string;
}

export interface PageGroup {
  label: string;
  pages: PageSummary[];
}

/** `siteUrl` is the site's address with its base and a trailing slash: https://docs.dosu.dev/seshi/ */
export function forAgents(siteUrl: string): string {
  return [
    "For coding agents:",
    "",
    `- Every documentation page listed in ${siteUrl}index.md is available as plain Markdown at its path plus \`.md\` (for example, ${siteUrl}install.md).`,
    `- Follow ${siteUrl}agent-setup.md to guide a developer through setup. In Claude Code, run \`/plugin install seshi --marketplace dosu-ai/seshi\` followed by \`/seshi:setup\`.`,
    `- Add \`seshi mcp\` as an MCP server (\`claude mcp add --scope user seshi -- seshi mcp\`) to access four read-only tools: \`list_sessions\`, \`search\`, \`read_session\`, and \`sql\`. See ${siteUrl}agents.md for details.`,
    `- ${siteUrl}llms-small.txt bundles the core user guides into one file; ${siteUrl}llms-full.txt bundles every page.`,
  ].join("\n");
}

/** A page's description cut to its first sentence, for a list of pages. */
export function firstSentence(description: string): string {
  const sentence = description.match(/^.*?[.!?](?=\s+[A-Z`(]|$)/)?.[0] ?? description;
  return sentence.replace(/:$/, "");
}

/** The pages by sidebar group, each linked to its Markdown with its first sentence. */
export function pageList(groups: readonly PageGroup[], siteUrl: string): string {
  return groups
    .map((group) =>
      [
        `**${group.label}**`,
        "",
        ...group.pages.map(
          (page) =>
            `- [${page.title}](${siteUrl}${page.slug}.md)` +
            (page.description ? `: ${firstSentence(page.description)}` : ""),
        ),
      ].join("\n"),
    )
    .join("\n\n");
}
