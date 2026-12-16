/** The most code points normalization keeps of one tool result or one tool call's arguments,
 * by default (`[limits] max_tool_chars`): a safety cap, not an analysis budget, so a session keeps
 * tool output whole up to here. Search cuts what it indexes; model review reads it all, in
 * windows. 0 in config means no cap. (`@letta-ai/trajectory`'s own default, 2,500 for results, is never used.) */
export const DEFAULT_MAX_TOOL_CHARS = 1_048_576;

/** The least cap normalization takes: room for the library's `… [truncated, N more chars]`
 * marker, which `originalChars` reads the original length from (a smaller cut leaves a bare
 * `…`), and for some of the result beside it. */
export const MIN_MAX_TOOL_CHARS = 1_024;

/** The least a tool call's arguments are cut to, whatever the cap: the library's own default.
 * Redaction reads a call's arguments to tell which results to withhold (a sensitive file, a
 * secret-printing command), so a low cap on output must not cut them. */
const MIN_ARGUMENT_CHARS = 20_000;

/** The bounds `@letta-ai/trajectory` takes for a cap of `max` code points (`null` for none):
 * results cut head and tail at no less than `MIN_MAX_TOOL_CHARS`, arguments at no less than
 * `MIN_ARGUMENT_CHARS`. */
export interface ToolBounds {
  toolArguments: { maxCharacters: number | null };
  toolResults: { maxCharacters: number | null; strategy: "head-tail" };
}

export function toolBounds(max: number | null = DEFAULT_MAX_TOOL_CHARS): ToolBounds {
  return {
    toolArguments: { maxCharacters: max === null ? null : Math.max(MIN_ARGUMENT_CHARS, max) },
    toolResults: {
      maxCharacters: max === null ? null : Math.max(MIN_MAX_TOOL_CHARS, max),
      strategy: "head-tail",
    },
  };
}

/** The marker `@letta-ai/trajectory` puts where it cut a tool result: `N` is the code points it
 * left out. With its default strategy (`head-tail`) the marker sits between the kept head and
 * tail, the head being the larger half; with `head`, at the end. */
const CUT_MARKER = /\n… \[truncated, (\d+) more chars\]/gu;

/** `text`'s length in code points: its UTF-16 length less one for each surrogate pair, counted
 * without the string iterator (tool results run to a million characters). */
export function codePoints(text: string): number {
  let n = text.length;
  for (let i = 0; i < text.length - 1; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n -= 1;
        i += 1;
      }
    }
  }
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
  // Where each match starts, in code points, counted on from the last one's start, so a result
  // full of marker-shaped text is still read once.
  let at = 0;
  let from = 0;
  for (const match of content.matchAll(CUT_MARKER)) {
    at += codePoints(content.slice(from, match.index));
    from = match.index;
    const kept = length - codePoints(match[0]);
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
