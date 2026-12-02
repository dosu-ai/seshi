/** The most code points `@letta-ai/trajectory` keeps of a tool result, marker included: its
 * `DEFAULT_NORMALIZATION_BOUNDS`, written out so this module loads without the library (the
 * hook loads the model at start-up). A test holds the two equal. */
export const TOOL_RESULT_LIMIT = 2_500;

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
 * shorter output are not read as a cut. */
export function originalChars(content: string, limit: number | null = TOOL_RESULT_LIMIT): number {
  const length = codePoints(content);
  if (limit !== null && (length > limit || length < limit - 1)) return length;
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
