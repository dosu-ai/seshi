/** grok's pass for `capture.redact_tool_calls`. Tool inputs and results lose their strings, and
 * grok's own record of a result (`rawOutput`, whose command output is a list of bytes) is cut to
 * how it ended; what the person and the model said stays. Imports only `@seshi/kit` (loaded with
 * the capture agent). */

import {
  blankResult,
  blankStrings,
  blankUnknown,
  isJsonObject,
  type RecordShape,
  redactRecords,
  redactTagBodies,
  reshape,
} from "@seshi/kit";

/** grok's description of a tool, which names it and says nothing of its input. */
const TOOL_META: RecordShape = {
  keep: ["subagentBackground"],
  walk: {
    "x.ai/tool": (value) =>
      reshape(value, { keep: ["version", "name", "kind", "namespace", "label", "read_only"] }),
  },
};
const toolMeta = (value: unknown) => reshape(value, TOOL_META);

/** How a call ended, and nothing of what it returned. */
const ended = (value: unknown) =>
  reshape(value, { keep: ["type", "exit_code", "timed_out", "truncated", "signal"] });

/** A prompt's content less what was read for it: grok's own notes to the model, wherever they are
 * in the text, quote what tools returned (their tags stay, which mark them grok's), and a file
 * attached with its contents keeps only which file it was. */
const said = (content: unknown): unknown => {
  if (Array.isArray(content)) return content.map(said);
  if (!isJsonObject(content)) return content;
  if (content.type === "resource") {
    return reshape(content, {
      keep: ["type"],
      walk: { resource: (resource) => reshape(resource, { keep: ["uri", "mimeType"] }) },
    });
  }
  return typeof content.text === "string"
    ? { ...content, text: redactTagBodies(content.text, ["system-reminder"]) }
    : content;
};

const UPDATES: Readonly<Record<string, RecordShape>> = {
  user_message_chunk: { keep: ["sessionUpdate", "_meta"], walk: { content: said } },
  agent_message_chunk: { keep: ["sessionUpdate", "content", "_meta"] },
  agent_thought_chunk: { keep: ["sessionUpdate", "content", "_meta"] },
  // A call's title can say what it does to what (`Execute \`ls\``); its name is in `_meta`.
  tool_call: {
    keep: ["sessionUpdate", "toolCallId", "kind", "status"],
    walk: { rawInput: blankStrings, _meta: toolMeta },
  },
  tool_call_update: {
    keep: ["sessionUpdate", "toolCallId", "kind", "status"],
    walk: { rawInput: blankStrings, content: blankResult, rawOutput: ended, _meta: toolMeta },
  },
  turn_completed: { keep: ["sessionUpdate", "prompt_id", "stop_reason", "usage", "elapsed_ms"] },
  subagent_spawned: {
    keep: [
      "sessionUpdate",
      "subagent_id",
      "attempt_id",
      "parent_session_id",
      "parent_prompt_id",
      "child_session_id",
      "subagent_type",
      "effective_context_source",
      "model",
    ],
  },
  subagent_finished: {
    keep: [
      "sessionUpdate",
      "subagent_id",
      "attempt_id",
      "child_session_id",
      "status",
      "tool_calls",
      "turns",
      "duration_ms",
      "tokens_used",
    ],
  },
};

function update(value: unknown): unknown {
  const kind = isJsonObject(value) ? value.sessionUpdate : undefined;
  const shape =
    typeof kind === "string" && Object.hasOwn(UPDATES, kind)
      ? (UPDATES[kind] as RecordShape)
      : { keep: ["sessionUpdate"] };
  return reshape(value, shape);
}

const META_KEEP = [
  "eventId",
  "agentTimestampMs",
  "promptId",
  "totalTokens",
  "requestTrimmedTokens",
  "streamStartedMs",
];

const LINE: RecordShape = {
  keep: ["timestamp", "timestamp_us", "method"],
  walk: {
    params: (value) =>
      reshape(value, {
        keep: ["sessionId"],
        walk: { update, _meta: (meta) => reshape(meta, { keep: META_KEEP }) },
      }),
  },
};

export function redactGrokToolCalls(text: string): string {
  return redactRecords(text, "jsonl", (record) =>
    isJsonObject(record) ? reshape(record, LINE) : blankUnknown(record),
  );
}
