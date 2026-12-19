/** grok's session log (`updates.jsonl`, one ACP session update a line) rewritten as Claude Code's,
 * whose Letta parser reads each line's time, author and content blocks. grok writes a streamed
 * reply as one line, so each line stands alone and a chunk normalizes as the whole log does. */

import type { Injected, RecordLabels } from "@seshi/formats";
import { isNote, isSynthetic } from "./notes";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const SYNTHETIC: RecordLabels = { synthetic: true };

export function isGrokUpdate(row: Json): boolean {
  return (
    (row.method === "session/update" || row.method === "_x.ai/session/update") &&
    isObject(row.params) &&
    isObject(row.params.update) &&
    typeof row.params.update.sessionUpdate === "string"
  );
}

/** An edit's change, as removed and added lines under the file's path. */
function diffText(item: Json): string | undefined {
  if (typeof item.newText !== "string") return undefined;
  const lines = (text: unknown, mark: string) =>
    typeof text === "string" && text !== "" ? text.split("\n").map((line) => mark + line) : [];
  const path = typeof item.path === "string" ? [item.path] : [];
  return [...path, ...lines(item.oldText, "-"), ...lines(item.newText, "+")].join("\n");
}

/** A block's text, or the text of a list of ACP content items. */
function textOf(content: unknown): string | undefined {
  if (isObject(content)) {
    if (content.type === "text" && typeof content.text === "string") return content.text;
    if (content.type === "content") return textOf(content.content);
    if (content.type === "diff") return diffText(content);
    return undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const parts = content.map(textOf).filter((text): text is string => text !== undefined);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/** A part of a prompt that is not text, named so the prompt keeps its place for it: an image, a
 * sound, or a file attached by name (`@`). */
function attached(content: unknown): string | undefined {
  if (!isObject(content)) return undefined;
  if (content.type === "image") return "[image]";
  if (content.type === "audio") return "[audio]";
  if (content.type === "resource_link") {
    const name = typeof content.name === "string" ? content.name : content.uri;
    return typeof name === "string" ? `@${name}` : undefined;
  }
  if (content.type === "resource" && isObject(content.resource)) {
    const uri = content.resource.uri;
    return typeof uri === "string" ? `@${uri}` : undefined;
  }
  return undefined;
}

/** Terminal escapes a command printed (colours, cursor moves), which a stored result has no use for. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the escape character
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** What a tool returned, from grok's own record of it when the update has no content to show
 * (a `list_dir`'s listing): its text for the model, else the text the tool's output holds. */
function outputText(output: unknown): string | undefined {
  if (!isObject(output)) return undefined;
  for (const key of ["output_for_prompt", "text", "content"]) {
    const value = output[key];
    if (typeof value === "string") return value;
  }
  for (const value of Object.values(output)) {
    if (!isObject(value)) continue;
    const inner = outputText(value);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

function timeOf(row: Json): string | undefined {
  const micros = row.timestamp_us;
  const seconds = row.timestamp;
  const ms =
    typeof micros === "number"
      ? micros / 1000
      : typeof seconds === "number"
        ? seconds * 1000
        : undefined;
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

/** The line's id, which its record is stored and labelled by: grok's event id with the line's
 * time, since each grok process (`grok -c` resuming a session) counts its events from 1 again. */
function lineId(row: Json): string | undefined {
  const meta = isObject(row.params) && isObject(row.params._meta) ? row.params._meta : {};
  if (typeof meta.eventId !== "string") return undefined;
  const at = row.timestamp_us ?? row.timestamp;
  return typeof at === "number" ? `${meta.eventId}@${at}` : meta.eventId;
}

export function grokAsClaude(transcript: string): Injected {
  const labels = new Map<string, RecordLabels>();
  const lines = transcript.split("\n").map((line, index) => claudeLine(line, labels, index));
  return { transcript: lines.join("\n"), labels };
}

/** One line as Claude Code's, padded to the line's own length; blank when it holds no part of the
 * conversation (a hook's run, a tool still running, a turn's end). */
function claudeLine(line: string, labels: Map<string, RecordLabels>, index: number): string {
  if (!line.includes('"sessionUpdate"')) return line;
  let row: unknown;
  try {
    row = JSON.parse(line.trimStart());
  } catch {
    return line;
  }
  if (!isObject(row) || !isGrokUpdate(row)) return line;
  const params = row.params as Json;
  const update = params.update as Json;
  const size = Buffer.byteLength(line, "utf8");
  const fit = (value: Json) => {
    const text = JSON.stringify(value);
    const used = Buffer.byteLength(text, "utf8");
    return used <= size ? text + " ".repeat(size - used) : text;
  };
  let uuid = lineId(row);
  const timestamp = timeOf(row);
  const message = (role: "user" | "assistant", content: unknown) => ({
    type: role,
    ...(uuid ? { uuid } : {}),
    ...(timestamp ? { timestamp } : {}),
    ...(typeof params.sessionId === "string" ? { sessionId: params.sessionId } : {}),
    message: { role, content },
  });
  switch (update.sessionUpdate) {
    case "user_message_chunk": {
      const text = textOf(update.content) ?? attached(update.content);
      if (text === undefined) break;
      // grok's own prompts and notes to the model (a subagent finished, a task's output) come as
      // the user's. A person's prompt it opens with a note is labelled too, so the server's
      // redact_tool_calls blanks it whole, as the laptop's pass does.
      if (isNote(text) || isSynthetic(update._meta)) {
        // The labels apply to this normalization batch. Some updates have
        // no event ID, but their generated text must still be labelled.
        if (!uuid) uuid = `grok-synthetic-${index}`;
        labels.set(uuid, SYNTHETIC);
      }
      return fit(message("user", text));
    }
    case "agent_message_chunk": {
      const text = textOf(update.content);
      if (text === undefined) break;
      return fit(message("assistant", [{ type: "text", text }]));
    }
    case "agent_thought_chunk": {
      const text = textOf(update.content);
      if (text === undefined) break;
      return fit(message("assistant", [{ type: "thinking", thinking: text }]));
    }
    case "tool_call": {
      if (typeof update.toolCallId !== "string") break;
      const tool = isObject(update._meta) ? update._meta["x.ai/tool"] : undefined;
      const name =
        isObject(tool) && typeof tool.name === "string"
          ? tool.name
          : typeof update.title === "string"
            ? update.title
            : "tool";
      const input = isObject(update.rawInput) ? update.rawInput : {};
      return fit(message("assistant", [{ type: "tool_use", id: update.toolCallId, name, input }]));
    }
    case "tool_call_update": {
      // A call's progress repeats its input; only its end holds the result.
      if (typeof update.toolCallId !== "string") break;
      if (update.status !== "completed" && update.status !== "failed") break;
      const text = (
        textOf(update.content) ??
        outputText(update.rawOutput) ??
        (update.rawOutput === undefined ? "" : JSON.stringify(update.rawOutput))
      ).replace(ESCAPES, "");
      // grok marks a command that exited non-zero completed: its output says how it ended.
      const output = isObject(update.rawOutput) ? update.rawOutput : {};
      const failed =
        update.status === "failed" ||
        (typeof output.exit_code === "number" && output.exit_code !== 0) ||
        output.timed_out === true;
      return fit(
        message("user", [
          {
            type: "tool_result",
            tool_use_id: update.toolCallId,
            content: text,
            ...(failed ? { is_error: true } : {}),
          },
        ]),
      );
    }
    default:
      break;
  }
  return " ".repeat(size);
}
