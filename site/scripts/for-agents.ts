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
    `- Every documentation page listed in ${siteUrl}index.md is also plain Markdown at its path plus \`.md\`, such as ${siteUrl}install.md.`,
    `- To set seshi up with the person you work with, follow ${siteUrl}agent-setup.md. In Claude Code the plugin runs it: \`/plugin install seshi --marketplace dosu-ai/seshi\`, then \`/seshi:setup\`.`,
    `- To read your team's sessions, add \`seshi mcp\` as an MCP server (\`claude mcp add --scope user seshi -- seshi mcp\`). It has four read-only tools, \`list_sessions\`, \`search\`, \`read_session\` and \`sql\`; ${siteUrl}agents.md has the rest.`,
    `- ${siteUrl}llms-small.txt is the pages for using seshi in one file, and ${siteUrl}llms-full.txt is every page.`,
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
