/** Droid's session log (`~/.factory/sessions/<folder>/<id>.jsonl`) as Letta's parser reads it.
 *
 * A message line is `{ type: "message", id, parentId, timestamp, seq, message: { role, content,
 * … } }`, with Anthropic content blocks, as Claude Code's lines hold them. Letta's own Droid parser
 * reads neither the time nor the model of a line, and takes Droid's own text for the person's,
 * so each line is rewritten as Claude Code's, whose parser reads all three. */

import { createHash } from "node:crypto";
import type { Injected, RecordLabels } from "@seshi/formats";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const SYNTHETIC: RecordLabels = { synthetic: true };

/** A Task subagent's assignment from its parent, its first user message, as Droid writes it:
 * under its heading, the task between its delimiters. A person quoting a delimiter is not one. */
const handoff = (content: unknown) =>
  Array.isArray(content) &&
  content.some(
    (block) =>
      isObject(block) &&
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.startsWith("# Task Tool Invocation\n") &&
      block.text.includes("---BEGIN TASK FROM PARENT AGENT---") &&
      block.text.includes("---END TASK FROM PARENT AGENT---"),
  );

/** The log as Claude Code's, with a `synthetic` label on what Droid added to the conversation.
 *
 * - `session_start` names the session and its folder.
 * - A user message with a `visibility` is Droid's, not the person's: the reminders it sends the
 *   model (`llm_only`: tools, skills, the folder's state, a background task's report) and the
 *   notices it shows the person (`user_only`), which are `systemNotice`s with or without one. So is a subagent's task from the agent that started
 *   it, which has none: Droid writes it under a heading of its own. A hook's run, which has no
 *   content, is blanked.
 * - An assistant message names its model (`modelId`).
 *
 * Other lines (`agent_turn_outcome`, …) are left; the parser skips them. Lines keep their byte
 * length, so a chunk normalizes as it does inside the whole log. */
export function droidAsClaude(transcript: string): Injected {
  const labels = new Map<string, RecordLabels>();
  const lines = transcript.split("\n").map((line) => claudeLine(line, labels));
  return { transcript: lines.join("\n"), labels };
}

function claudeLine(line: string, labels: Map<string, RecordLabels>): string {
  if (!line.includes('"session_start"') && !line.includes('"message"')) return line;
  let row: unknown;
  try {
    row = JSON.parse(line.trimStart());
  } catch {
    return line;
  }
  if (!isObject(row)) return line;
  const size = Buffer.byteLength(line, "utf8");
  const fit = (value: Json) => {
    const text = JSON.stringify(value);
    const used = Buffer.byteLength(text, "utf8");
    return used <= size ? text + " ".repeat(size - used) : text;
  };
  if (row.type === "session_start") {
    return fit({
      type: "session_start",
      ...(typeof row.id === "string" ? { sessionId: row.id } : {}),
      ...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}),
    });
  }
  if (row.type !== "message" || !isObject(row.message)) return line;
  const message = row.message;
  const role = message.role;
  if (role !== "user" && role !== "assistant") return line;
  const content = message.content;
  if (Array.isArray(content) && content.length === 0) return " ".repeat(size);
  const notice = typeof message.visibility === "string" || message.systemNotice === true;
  const synthetic = notice || (role === "user" && handoff(content));
  let id = typeof row.id === "string" && row.id ? row.id : undefined;
  if (synthetic) {
    // Letta needs a source ID to attach a label. Make one stable across full and partial logs.
    id ??= `notice-${createHash("sha256").update(line).digest("base64url").slice(0, 16)}`;
    labels.set(id, role === "user" ? SYNTHETIC : { assistantNotice: true });
  }
  const model = role === "assistant" ? message.modelId : undefined;
  return fit({
    type: role,
    ...(id ? { uuid: id } : {}),
    ...(typeof row.timestamp === "string" ? { timestamp: row.timestamp } : {}),
    message: { role, content, ...(typeof model === "string" ? { model } : {}) },
  });
}
