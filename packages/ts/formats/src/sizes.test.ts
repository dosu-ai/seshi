import { DEFAULT_NORMALIZATION_BOUNDS, normalizeTranscript } from "@letta-ai/trajectory";
import { codePoints, MIN_MAX_TOOL_CHARS, originalChars, toolBounds } from "@seshi/model";
import { describe, expect, it } from "vitest";

/** The cap the library's own cut is checked at here. */
const LIMIT = 2_500;

describe("toolBounds", () => {
  it("cuts results the way originalChars reads them", () => {
    expect(DEFAULT_NORMALIZATION_BOUNDS.toolResults.strategy).toBe("head-tail");
    expect(toolBounds(LIMIT).toolResults).toEqual({ maxCharacters: LIMIT, strategy: "head-tail" });
  });

  it("never cuts below the marker's room or the arguments' floor, and no cap means none", () => {
    expect(toolBounds(1)).toEqual({
      toolArguments: { maxCharacters: 20_000 },
      toolResults: { maxCharacters: MIN_MAX_TOOL_CHARS, strategy: "head-tail" },
    });
    expect(toolBounds(50_000).toolArguments.maxCharacters).toBe(50_000);
    expect(toolBounds(null)).toEqual({
      toolArguments: { maxCharacters: null },
      toolResults: { maxCharacters: null, strategy: "head-tail" },
    });
  });
});

describe("originalChars against the library's own cut", () => {
  const cut = (text: string): string => {
    const line = (row: unknown) => `${JSON.stringify(row)}\n`;
    const base = { sessionId: "s", version: "1" };
    const log =
      line({
        ...base,
        type: "user",
        uuid: "u1",
        timestamp: "2026-01-01T00:00:00Z",
        message: { role: "user", content: "go" },
      }) +
      line({
        ...base,
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-01-01T00:00:01Z",
        message: {
          role: "assistant",
          model: "m",
          content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }],
        },
      }) +
      line({
        ...base,
        type: "user",
        uuid: "u2",
        timestamp: "2026-01-01T00:00:02Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t", content: text }],
        },
      }) +
      line({
        ...base,
        type: "assistant",
        uuid: "a2",
        timestamp: "2026-01-01T00:00:03Z",
        message: { role: "assistant", model: "m", content: [{ type: "text", text: "ok" }] },
      });
    const records = normalizeTranscript({
      source: "claude-code",
      transcript: log,
      bounds: toolBounds(LIMIT),
    }).records;
    return (records.find((r) => r.role === "tool") as { content: string }).content;
  };

  it.each([2_499, 2_500, 2_501, 2_540, 9_999, 10_000, 10_001, 12_345, 99_999, 100_000, 1_000_123])(
    "gives back a %i-character result's length",
    (n) => {
      const text = "x".repeat(n);
      expect(originalChars(cut(text), LIMIT)).toBe(n);
      if (n > LIMIT) expect(codePoints(cut(text))).toBeGreaterThanOrEqual(LIMIT - 1);
    },
  );
});
