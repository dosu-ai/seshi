import { defineIntegration } from "@seshi/kit";
import { anthropicAttributes } from "./anthropic";
import { CLAUDE_COMPLIANCE_FORMAT, claudeComplianceConnector } from "./compliance";

/** The `anthropic.*` span attributes of Claude Console destinations, for the `otlp-genai`
 * format. */
export { anthropicAttributes } from "./anthropic";
export * from "./compliance";

export const claudePlatform = defineIntegration({
  name: "claude-platform",
  formats: [CLAUDE_COMPLIANCE_FORMAT],
  connectors: [claudeComplianceConnector()],
  spanMappers: [anthropicAttributes],
});
