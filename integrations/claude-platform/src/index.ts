import { OTLP_GENAI, otlpGenAiFormat } from "@seshi/formats";
import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import { anthropicAttributes } from "./anthropic";
import { CLAUDE_COMPLIANCE_FORMAT, claudeComplianceConnector } from "./compliance";

export { anthropicAttributes } from "./anthropic";
export * from "./compliance";

export const OTLP_GENAI_FORMAT: FormatAdapter = otlpGenAiFormat({
  name: OTLP_GENAI,
  mappers: [anthropicAttributes],
});

export const claudePlatform = defineIntegration({
  name: "claude-platform",
  formats: [OTLP_GENAI_FORMAT, CLAUDE_COMPLIANCE_FORMAT],
  connectors: [claudeComplianceConnector()],
});
