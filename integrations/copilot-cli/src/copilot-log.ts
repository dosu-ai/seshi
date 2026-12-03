/** Copilot CLI's session log (`session-state/<id>/events.jsonl`) as Letta's parser reads it. */

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The log with each prompt where Letta's parser looks for it. The parser reads a prompt only from
 * the `userPromptSubmitted` hook's event and skips `user.message` as its copy, so a session that
 * ran with no such hook (seshi installs none; a backfill finds such sessions) has no user turn.
 * Each `user.message` the person sent becomes that hook event and the hook's own events are
 * blanked, so a prompt is read once, as typed. One Copilot wrote stays, and the parser skips it:
 * a subagent's instruction (it carries an `agentId`), or one with a `source` (`skill-<name>` for a
 * skill's hidden text, `agent-<id>` from another agent), `agentAuthored` or
 * `isAutopilotContinuation`. Lines keep their byte length, so a chunk normalizes as it does
 * inside the whole log. */
export function promptsFromUserMessages(transcript: string): string {
  if (!transcript.includes('"user.message"') && !transcript.includes('"userPromptSubmitted"')) {
    return transcript;
  }
  return transcript.split("\n").map(promptLine).join("\n");
}

function promptLine(line: string): string {
  if (!line.includes('"user.message"') && !line.includes('"userPromptSubmitted"')) return line;
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return line;
  }
  if (!isObject(row) || !isObject(row.data)) return line;
  const size = Buffer.byteLength(line, "utf8");
  if (row.type === "hook.start" && row.data.hookType === "userPromptSubmitted") {
    return " ".repeat(size);
  }
  if (row.type !== "user.message" || row.agentId !== undefined || written(row.data)) return line;
  const prompt = JSON.stringify({
    type: "hook.start",
    data: {
      hookType: "userPromptSubmitted",
      input: { prompt: typeof row.data.content === "string" ? row.data.content : "" },
    },
    id: row.id,
    timestamp: row.timestamp,
    parentId: row.parentId,
  });
  const used = Buffer.byteLength(prompt, "utf8");
  return used <= size ? prompt + " ".repeat(size - used) : prompt;
}

/** A `user.message` Copilot wrote, not the person. */
function written(data: Record<string, unknown>): boolean {
  const source = data.source;
  return (
    (typeof source === "string" && source !== "" && source !== "user") ||
    data.agentAuthored === true ||
    data.isAutopilotContinuation === true
  );
}
