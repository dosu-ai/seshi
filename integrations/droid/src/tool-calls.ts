/** Droid's pass for `capture.redact_tool_calls`. Tool inputs and results lose their strings;
 * what the person and the model said stays. Droid's own text (`visibility`, `systemNotice`), a
 * hook's run and any other role are blanked like a tool's output. Unknown records keep only their
 * type, ids and time. Imports only `@seshi/kit` (loaded with the capture agent). */

import {
  blankResult,
  blankStrings,
  blankUnknown,
  byType,
  isJsonObject,
  type RecordShape,
  redactRecords,
  reshape,
} from "@seshi/kit";

const LINE_IDS = ["type", "id", "parentId", "timestamp", "seq"];

const BLOCKS: Readonly<Record<string, RecordShape>> = {
  text: { keep: ["type", "text"] },
  thinking: { keep: ["type", "thinking", "signature"] },
  redacted_thinking: { keep: ["type", "data"] },
  image: { keep: ["type", "source"] },
  tool_use: { keep: ["type", "id", "name"], walk: { input: blankStrings } },
  tool_result: { keep: ["type", "tool_use_id", "is_error"], walk: { content: blankResult } },
};

const block = byType(BLOCKS, { keep: ["type"] });

const said = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map(block)
      : blankUnknown(content);

const MESSAGE_KEEP = [
  "role",
  "modelId",
  "reasoningEffort",
  "interactionMode",
  "visibility",
  "systemNotice",
  "hookEventName",
  "hookMatcher",
  "hookStatus",
  "hookOrder",
  "hookStartTime",
  "hookEndTime",
  "hookParentId",
];

function message(value: unknown): unknown {
  if (!isJsonObject(value)) return blankUnknown(value);
  // Droid's own text quotes what commands and tools returned; so may a role this pass does not know.
  const spoken =
    (value.role === "user" || value.role === "assistant") &&
    typeof value.visibility !== "string" &&
    value.systemNotice !== true;
  return reshape(value, { keep: MESSAGE_KEEP, walk: { content: spoken ? said : blankResult } });
}

const SESSION_START: RecordShape = {
  keep: [
    "type",
    "id",
    "title",
    "sessionTitle",
    "isSessionTitleManuallySet",
    "owner",
    "organizationId",
    "callingSessionId",
    "callingToolUseId",
    "version",
    "cwd",
    "hostId",
  ],
};

const LINES: Readonly<Record<string, RecordShape>> = {
  session_start: SESSION_START,
  message: { keep: LINE_IDS, walk: { message } },
  agent_turn_outcome: { keep: [...LINE_IDS, "turnId", "reason", "resultKind"] },
};

export function redactDroidToolCalls(text: string): string {
  return redactRecords(text, "jsonl", byType(LINES, { keep: LINE_IDS }));
}
