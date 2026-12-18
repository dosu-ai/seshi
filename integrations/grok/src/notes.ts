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

/** Where the last closing tag after `from` that ends its line starts, as grok ends a note; -1 when
 * there is none. A note can quote its closing tag, on a line of its own too, so it runs to the
 * last one; one with text after it on its line is quoted. */
export function noteEnd(text: string, from: number): number {
  let end = -1;
  for (const match of text.matchAll(/<\/system-reminder>[ \t]*\r?$/gm)) {
    if (match.index > from) end = match.index;
  }
  return end;
}

/** Whether a message chunk's `_meta` flags it as a prompt grok wrote itself. */
export function isSynthetic(meta: unknown): boolean {
  return (
    typeof meta === "object" &&
    meta !== null &&
    (meta as Record<string, unknown>).syntheticPrompt === true
  );
}

/** Whether a prompt is grok's own: flagged so, or a note with nothing after it. A person's prompt
 * that grok opens with a note stays the person's. */
export function isGrokPrompt(text: string, meta: unknown): boolean {
  if (isSynthetic(meta)) return true;
  if (!isNote(text)) return false;
  const end = noteEnd(text, text.indexOf(NOTE_OPEN));
  return end < 0 || text.slice(end + NOTE_CLOSE.length).trim() === "";
}
