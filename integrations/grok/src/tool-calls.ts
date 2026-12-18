/** grok's pass for `capture.redact_tool_calls`. Tool inputs and results lose their strings, and
 * grok's own record of a result (`rawOutput`, whose command output is a list of bytes) is cut to
 * how it ended; what the person and the model said stays. Imports only `@seshi/kit` and
 * `./notes` (loaded with the capture agent). */

import {
  blankResult,
  blankStrings,
  blankUnknown,
  isJsonObject,
  type RecordShape,
  redactRecords,
  reshape,
  TOOL_CALL_MARKER,
} from "@seshi/kit";
import { isNote, isSynthetic, NOTE_OPEN, noteEnd } from "./notes";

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

/** A person's text without grok's notes to the model, which quote what tools returned. A note can
 * quote its own closing tag, so this fails closed: a text that opens with a note keeps only its
 * opening tag, which marks it grok's, and a note later on is blanked to where it ends (`noteEnd`),
 * or to the end, as is any note after that. */
function withoutNotes(text: string): string {
  if (isNote(text)) return `${NOTE_OPEN}\n${TOOL_CALL_MARKER}`;
  const start = text.indexOf(NOTE_OPEN);
  if (start < 0) return text;
  const blanked = `${text.slice(0, start)}${NOTE_OPEN}${TOOL_CALL_MARKER}`;
  const end = noteEnd(text, start);
  if (end < 0) return blanked;
  const rest = text.slice(end);
  const next = rest.indexOf(NOTE_OPEN);
  return next < 0
    ? `${blanked}${rest}`
    : `${blanked}${rest.slice(0, next)}${NOTE_OPEN}${TOOL_CALL_MARKER}`;
}

/** A prompt's text: a person's without grok's notes, all of one grok wrote itself. */
const spoken = (own: boolean) => (text: unknown) => {
  if (typeof text !== "string") return blankUnknown(text);
  return own && !isNote(text) ? blankUnknown(text) : withoutNotes(text);
};

/** A prompt's content less what was read for it: grok's notes to the model (all of a prompt grok
 * wrote itself), the contents of a file attached to it, which keeps only which file it was, and
 * any block but the person's text, images and links to files. */
const said = (content: unknown, own: boolean): unknown => {
  if (Array.isArray(content)) return content.map((block) => said(block, own));
  if (typeof content === "string") return spoken(own)(content);
  const type = isJsonObject(content) ? content.type : undefined;
  switch (type) {
    case "text":
      return reshape(content, { keep: ["type"], walk: { text: spoken(own) } });
    // A block wrapped as a tool call's content is.
    case "content":
      return reshape(content, { keep: ["type"], walk: { content: (block) => said(block, own) } });
    case "resource":
      return reshape(content, {
        keep: ["type"],
        walk: { resource: (resource) => reshape(resource, { keep: ["uri", "mimeType"] }) },
      });
    case "image":
      if (!own) return reshape(content, { keep: ["type", "mimeType", "data", "uri"] });
      break;
    case "resource_link":
      if (!own) return reshape(content, { keep: ["type", "uri", "name", "mimeType", "size"] });
      break;
  }
  return reshape(content, { keep: ["type"] });
};

/** What a message chunk says of itself: the model, which prompt, and whether grok wrote it. */
const chunkMeta = (meta: unknown) =>
  reshape(meta, { keep: ["modelId", "promptIndex", "syntheticPrompt", "hideFromScrollback"] });

const prompt = (value: Record<string, unknown>): RecordShape => {
  const own = isSynthetic(value._meta);
  return { keep: ["sessionUpdate"], walk: { content: (c) => said(c, own), _meta: chunkMeta } };
};

const UPDATES: Readonly<Record<string, RecordShape>> = {
  agent_message_chunk: { keep: ["sessionUpdate", "content"], walk: { _meta: chunkMeta } },
  agent_thought_chunk: { keep: ["sessionUpdate", "content"], walk: { _meta: chunkMeta } },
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
    kind === "user_message_chunk" && isJsonObject(value)
      ? prompt(value)
      : typeof kind === "string" && Object.hasOwn(UPDATES, kind)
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
