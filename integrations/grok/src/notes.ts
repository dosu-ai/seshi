/** grok's own notes to the model (a subagent finished, a task's output), which it gives as the
 * person's text in `<system-reminder>` tags, and the prompts it writes itself, which it flags
 * `syntheticPrompt`. Read by the log's normalizer, which labels them, and by the
 * `redact_tool_calls` pass, which blanks them; imports nothing, so hooks can load it. */

export const NOTE_OPEN = "<system-reminder>";
const NOTE_CLOSE = "</system-reminder>";

/** Whether `text` opens with one of grok's notes, after any blank space. */
export function isNote(text: string): boolean {
  return text.trimStart().startsWith(NOTE_OPEN);
}

/** Where the note opened before `from` ends: the last closing tag after it, if that tag stands on
 * a line of its own, as grok writes it; -1 otherwise. A note can quote its closing tag (a grep
 * hit), so one that ends any other way is taken to run on. */
export function noteEnd(text: string, from: number): number {
  const at = text.lastIndexOf(NOTE_CLOSE);
  if (at <= from) return -1;
  const before = text.slice(text.lastIndexOf("\n", at) + 1, at);
  const after = text.slice(at + NOTE_CLOSE.length).split("\n", 1)[0] ?? "";
  return /^[ \t]*$/.test(before) && /^[ \t]*\r?$/.test(after) ? at : -1;
}

/** Whether a message chunk's `_meta` flags it as a prompt grok wrote itself. */
export function isSynthetic(meta: unknown): boolean {
  return (
    typeof meta === "object" &&
    meta !== null &&
    (meta as Record<string, unknown>).syntheticPrompt === true
  );
}
