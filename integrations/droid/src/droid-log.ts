/** Droid's session log rewritten as Claude Code's, whose Letta parser reads each line's time,
 * model and author (Letta's Droid parser reads none of them). Both hold Anthropic content blocks. */

import { createHash } from "node:crypto";
import type { Injected, RecordLabels } from "@seshi/formats";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const SYNTHETIC: RecordLabels = { synthetic: true };

/** A subagent's task from its parent, as Droid writes it. */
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

/** The log as Claude Code's, labelling Droid's own text `synthetic` and blanking a hook's run (a
 * message with no content). Lines keep their byte length, so a chunk normalizes as it does in the
 * whole log. */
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
  const model = role === "assistant" ? message.modelId : undefined;
  const claude = (uuid: string | undefined) => ({
    type: role,
    ...(uuid ? { uuid } : {}),
    ...(typeof row.timestamp === "string" ? { timestamp: row.timestamp } : {}),
    message: { role, content, ...(typeof model === "string" ? { model } : {}) },
  });
  const label: RecordLabels = role === "user" ? SYNTHETIC : { assistantNotice: true };
  const own = typeof row.id === "string" && row.id ? row.id : undefined;
  if (own || !synthetic) {
    if (own && synthetic) labels.set(own, label);
    return fit(claude(own));
  }
  // A label needs an id. One hashed from the line is the same in a chunk and in the whole log,
  // and is cut short so a short notice's line does not grow.
  const hash = createHash("sha256").update(line).digest("base64url");
  const over = Buffer.byteLength(JSON.stringify(claude(`notice-${hash.slice(0, 16)}`))) - size;
  const id = `notice-${hash.slice(0, Math.max(6, 16 - Math.max(0, over)))}`;
  labels.set(id, label);
  return fit(claude(id));
}
