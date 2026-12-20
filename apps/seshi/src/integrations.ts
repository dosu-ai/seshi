import { BUILTIN_FORMATS, FormatRegistry, OTLP_GENAI, otlpGenAiFormat } from "@seshi/formats";
import { amp } from "@seshi/integration-amp";
import { antigravity } from "@seshi/integration-antigravity";
import { claudeCode } from "@seshi/integration-claude-code";
import { claudePlatform } from "@seshi/integration-claude-platform";
import { codex } from "@seshi/integration-codex";
import { copilotCli } from "@seshi/integration-copilot-cli";
import { cursor } from "@seshi/integration-cursor";
import { datadogTrajectory } from "@seshi/integration-datadog-trajectory";
import { devin } from "@seshi/integration-devin";
import { droid } from "@seshi/integration-droid";
import { geminiCli } from "@seshi/integration-gemini-cli";
import { grok } from "@seshi/integration-grok";
import { opencode } from "@seshi/integration-opencode";
import { omp, pi } from "@seshi/integration-pi";
import { formatsOf, type Integration, spanMappersOf } from "@seshi/kit";

export const INTEGRATIONS: readonly Integration[] = [
  claudeCode,
  cursor,
  codex,
  opencode,
  pi,
  omp,
  amp,
  copilotCli,
  antigravity,
  devin,
  droid,
  grok,
  geminiCli,
  datadogTrajectory,
  claudePlatform,
];

/** The format registry for `integrations`: their formats, the OTLP format with their span
 * mappers (F4: OpenTelemetry's GenAI conventions, plus Claude Console destinations'
 * `anthropic.*` attributes and Claude Code's own telemetry when those integrations are listed),
 * then the built-in ones. */
export function buildFormats(integrations: readonly Integration[] = INTEGRATIONS): FormatRegistry {
  const otlp = otlpGenAiFormat({ name: OTLP_GENAI, mappers: spanMappersOf(integrations) });
  return new FormatRegistry([...formatsOf(integrations), otlp, ...BUILTIN_FORMATS]);
}
