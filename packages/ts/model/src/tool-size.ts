/** The most code points normalization keeps of one tool result or one tool call's arguments,
 * by default (`[limits] max_tool_chars`): a safety cap, not an analysis budget. Search and model
 * review cut what they read themselves, so a session keeps tool output whole up to here. 0 in
 * config means no cap. (`@letta-ai/trajectory`'s own default, 2,500 for results, is never used.) */
export const DEFAULT_MAX_TOOL_CHARS = 1_048_576;

/** The bounds `@letta-ai/trajectory` takes for a cap of `max` code points (`null` for none):
 * results cut head and tail, arguments at no less than the 2 an object needs. */
export function toolBounds(max: number | null = DEFAULT_MAX_TOOL_CHARS): {
  toolArguments: { maxCharacters: number | null };
  toolResults: { maxCharacters: number | null; strategy: "head-tail" };
} {
  return {
    toolArguments: { maxCharacters: max === null ? null : Math.max(2, max) },
    toolResults: { maxCharacters: max, strategy: "head-tail" },
  };
}

/** The marker `@letta-ai/trajectory` puts where it cut a tool result: `N` is the code points it
 * left out. With its default strategy (`head-tail`) the marker sits between the kept head and
 * tail, the head being the larger half; with `head`, at the end. */
const CUT_MARKER = /\n… \[truncated, (\d+) more chars\]/gu;

export function codePoints(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

/** A tool result's length before normalization cut it, in code points: what was kept plus the
 * `N more chars` its marker names when it was cut, else its own length. A marker counts only
 * where the library puts one (after the larger half of what it kept, or at the end) in a result
 * the library filled to its limit (it keeps as much as fits, so a cut result is the limit long,
 * or one less where the marker's number lost a digit), so the same words in a tool's own,
 * shorter output are not read as a cut. With no limit (`null`) nothing was cut. */
export function originalChars(
  content: string,
  limit: number | null = DEFAULT_MAX_TOOL_CHARS,
): number {
  const length = codePoints(content);
  if (limit === null || length > limit || length < limit - 1) return length;
  for (const match of content.matchAll(CUT_MARKER)) {
    const kept = length - codePoints(match[0]);
    const at = codePoints(content.slice(0, match.index));
    if (at === Math.ceil(kept / 2) || at === kept) return kept + Number(match[1]);
  }
  return length;
}

/** A tool result `after` redaction changed it from `before`, its `size` made to say no more than
 * its content does: none when the result was withheld (its size would tell how much was hidden),
 * and, when redaction changed its text, `chars` moved by the same number of code points as the
 * text, so the size is that of the redacted result (what was cut before stays counted) and a
 * redacted secret's length cannot be read from it. Anything else is returned as it is. */
export function resizedToolResult<T>(before: T, after: T): T {
  const was = before as { content?: unknown; size?: { chars: number } };
  const now = after as { role?: unknown; content?: unknown; size?: unknown; withheld?: unknown };
  if (now.role !== "tool" || now.size === undefined) return after;
  if (now.withheld !== undefined) {
    const { size: _size, ...rest } = now;
    return rest as T;
  }
  if (now.content === was.content || typeof now.content !== "string") return after;
  if (typeof was.content !== "string" || was.size === undefined) return after;
  const chars = Math.max(
    codePoints(now.content),
    was.size.chars - codePoints(was.content) + codePoints(now.content),
  );
  return { ...now, size: { ...(now.size as object), chars } } as T;
}
