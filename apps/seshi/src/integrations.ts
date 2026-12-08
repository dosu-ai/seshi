import { BUILTIN_FORMATS, FormatRegistry, OTLP_GENAI, otlpGenAiFormat } from "@seshi/formats";
import { antigravity } from "@seshi/integration-antigravity";
import { claudeCode } from "@seshi/integration-claude-code";
import { claudeCodeAttributes } from "@seshi/integration-claude-code/otel";
import { anthropicAttributes, claudePlatform } from "@seshi/integration-claude-platform";
import { codex } from "@seshi/integration-codex";
import { copilotCli } from "@seshi/integration-copilot-cli";
import { cursor } from "@seshi/integration-cursor";
import { datadogTrajectory } from "@seshi/integration-datadog-trajectory";
import { geminiCli } from "@seshi/integration-gemini-cli";
import { opencode } from "@seshi/integration-opencode";
import { pi } from "@seshi/integration-pi";
import { formatsOf, type Integration } from "@seshi/kit";

export const INTEGRATIONS: readonly Integration[] = [
  claudeCode,
  cursor,
  codex,
  opencode,
  pi,
  copilotCli,
  antigravity,
  geminiCli,
  datadogTrajectory,
  claudePlatform,
];

/** What the OTLP receiver reads spans and events with (F4): OpenTelemetry's GenAI conventions,
 * Claude Console destinations' `anthropic.*` attributes, and Claude Code's own telemetry. */
export const OTLP_GENAI_FORMAT = otlpGenAiFormat({
  name: OTLP_GENAI,
  mappers: [anthropicAttributes, claudeCodeAttributes],
});

/** The format registry for `integrations`: their formats, the OTLP format, then the built-in
 * ones. */
export function buildFormats(integrations: readonly Integration[] = INTEGRATIONS): FormatRegistry {
  return new FormatRegistry([...formatsOf(integrations), OTLP_GENAI_FORMAT, ...BUILTIN_FORMATS]);
}
