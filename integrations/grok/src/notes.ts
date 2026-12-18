/** grok's own notes to the model (a subagent finished, a task's output), which it gives as the
 * person's text in `<system-reminder>` tags, and the prompts it writes itself, which it flags
 * `syntheticPrompt`. Read by the log's normalizer, which labels them, and by the
 * `redact_tool_calls` pass, which blanks them. */
import { GROK_NOTE_OPEN } from "@seshi/kit";

/** Whether `text` opens with one of grok's notes, after any blank space. */
export function isNote(text: string): boolean {
  return text.trimStart().startsWith(GROK_NOTE_OPEN);
}

/** Whether a message chunk's `_meta` flags it as a prompt grok wrote itself. */
export function isSynthetic(meta: unknown): boolean {
  return (
    typeof meta === "object" &&
    meta !== null &&
    (meta as Record<string, unknown>).syntheticPrompt === true
  );
}
