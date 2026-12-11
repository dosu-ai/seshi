import type { Style } from "../cli/style";

/** The prompt setup suggests trying once seshi's MCP server is added: it names seshi, so the
 * agent reaches for its tools rather than the files in front of it. */
export const MCP_PROMPT =
  "Use seshi MCP to identify repetitive human feedback and agent friction in my sessions";

/** Where other agents' MCP settings are explained. */
export const AGENTS_DOC = "https://github.com/dosu-ai/seshi/blob/main/docs/agents.md";

/** The command that adds `seshi mcp` to an agent that has one, at the scope that reaches every
 * project (Claude Code's own default is the current folder only). */
const MCP_ADD: Record<string, string> = {
  "claude-code": "claude mcp add --scope user seshi -- seshi mcp",
  codex: "codex mcp add seshi -- seshi mcp",
};

export interface NextSteps {
  /** The agents capture is wired into, by seshi's names for them. */
  agents: readonly string[];
  /** Whether the store holds sessions yet (past ones were sent, or it was there before). */
  hasSessions: boolean;
}

/** The block `seshi local capture` ends with: what to do now, in order, each with its command.
 * Printed last, after any backfill, so it is what is on screen when setup finishes. */
export function whatsNextLines(next: NextSteps, style: Style): string[] {
  const adds = next.agents.flatMap((a) => (MCP_ADD[a] ? [MCP_ADD[a]] : []));
  const others = next.agents.some((a) => !MCP_ADD[a]);
  const explore = next.hasSessions
    ? "Browse your sessions and their insights:  seshi explore"
    : "After your first session, browse it:  seshi explore";
  const session = next.hasSessions
    ? "Keep working: new sessions show `Session Capture ◉` and are captured as you go."
    : "Start a new session in your agent: it shows `Session Capture ◉` and is captured as you go.";
  return [
    "",
    style.bold("What's next"),
    `  1. ${explore}`,
    "  2. Ask your agent about your sessions. Add seshi's MCP server once:",
    ...adds.map((cmd) => `       ${cmd}`),
    ...(others || adds.length === 0
      ? [
          `       ${adds.length > 0 ? "other agents" : "in your agent"}: the command \`seshi mcp\` in its MCP settings (${AGENTS_DOC})`,
        ]
      : []),
    "     then, in a new session, ask:",
    `       "${MCP_PROMPT}"`,
    `  3. ${session}`,
    "     Check capture anytime:  seshi doctor",
  ];
}
