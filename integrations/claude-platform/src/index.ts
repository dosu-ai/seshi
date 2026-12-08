import { defineIntegration } from "@seshi/kit";
import { CLAUDE_COMPLIANCE_FORMAT, claudeComplianceConnector } from "./compliance";

/** The `anthropic.*` span attributes of Claude Console destinations: the app builds the
 * `otlp-genai` format from it and the other integrations' span mappers. */
export { anthropicAttributes } from "./anthropic";
export * from "./compliance";

export const claudePlatform = defineIntegration({
  name: "claude-platform",
  formats: [CLAUDE_COMPLIANCE_FORMAT],
  connectors: [claudeComplianceConnector()],
});
