import { firstJsonlField, lettaAdapter } from "@seshi/formats";
import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import type { JsonObject } from "@seshi/model";
import { CLAUDE_CODE_CAPTURE } from "./capture";
import { claudeCodeCalls } from "./claude-calls";
import { markClaudeInputs, markedAsObservations } from "./claude-inputs";
import { compactionSummaries } from "./compaction";
import { claudeCodeAttributes } from "./otel";
import { claudeCodePullRequests } from "./pr-links";
import { claudeCodeToolSizes } from "./tool-sizes";

export { CLAUDE_CODE_CAPTURE } from "./capture";
export { claudeCodeCalls } from "./claude-calls";
export { markClaudeInputs, markedAsObservations } from "./claude-inputs";
export { compactionSummaries } from "./compaction";
export { claudeCodePullRequests } from "./pr-links";
export { claudeCodeToolSizes } from "./tool-sizes";

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const CLAUDE_CODE_FORMAT: FormatAdapter = lettaAdapter({
  source: "claude-code",
  // 2: the meta record names Claude Code's version (`agent_version`).
  // 3: a compaction's summary is labelled `compaction` and `synthetic`.
  // 4: a call carries the times of its first and last transcript lines (`started_at`, `ended_at`).
  revision: 4,
  // `{ type: "user" | "assistant", uuid, sessionId, message: { role, content } }`.
  detect: {
    record: (row) =>
      (row.type === "user" || row.type === "assistant") &&
      isObject(row.message) &&
      typeof row.uuid === "string",
  },
  prepare: markClaudeInputs,
  inject: compactionSummaries,
  finish: (records) => markedAsObservations(records),
  calls: (transcript) => claudeCodeCalls(transcript),
  toolSizes: (transcript) => claudeCodeToolSizes(transcript),
  // The `pr-link` rows Claude Code writes when the session opens a PR.
  pullRequests: (transcript) => claudeCodePullRequests(transcript),
  // Each line Claude Code writes carries the version that wrote it (`"version": "2.1.326"`).
  agentVersion: (transcript) => firstJsonlField(transcript, (row) => row.version),
});

export const claudeCode = defineIntegration({
  name: "claude-code",
  formats: [CLAUDE_CODE_FORMAT],
  capture: CLAUDE_CODE_CAPTURE,
  // Claude Code's own OpenTelemetry events and traces, through the OTLP receiver.
  spanMappers: [claudeCodeAttributes],
});
