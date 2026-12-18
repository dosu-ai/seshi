/** grok's own notes to the model (a subagent finished, a task's output), which it gives as the
 * person's text in `<system-reminder>` tags. Read by the log's normalizer, which labels them, and
 * by the `redact_tool_calls` pass, which blanks them; imports nothing, so hooks can load it. */

export const NOTE_OPEN = "<system-reminder>";

/** Whether `text` is one of grok's notes: it opens with the tag, after any blank space. */
export function isNote(text: string): boolean {
  return text.trimStart().startsWith(NOTE_OPEN);
}

/** Where the last closing tag on a line of its own after `from` starts, as grok writes the one
 * that ends a note; -1 when there is none. A closing tag a note quotes need not stand alone. */
export function noteEnd(text: string, from: number): number {
  let end = -1;
  for (const match of text.matchAll(/^[ \t]*<\/system-reminder>[ \t]*\r?$/gm)) {
    const at = match.index + match[0].indexOf("<");
    if (at > from) end = at;
  }
  return end;
}
