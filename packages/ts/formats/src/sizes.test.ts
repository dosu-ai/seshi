import { DEFAULT_NORMALIZATION_BOUNDS, normalizeTranscript } from "@letta-ai/trajectory";
import { codePoints, originalChars, TOOL_RESULT_LIMIT } from "@seshi/model";
import { describe, expect, it } from "vitest";

describe("TOOL_RESULT_LIMIT", () => {
  it("is the limit @letta-ai/trajectory cuts tool results to", () => {
    expect(TOOL_RESULT_LIMIT).toBe(DEFAULT_NORMALIZATION_BOUNDS.toolResults.maxCharacters);
    expect(DEFAULT_NORMALIZATION_BOUNDS.toolResults.strategy).toBe("head-tail");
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
    const records = normalizeTranscript({ source: "claude-code", transcript: log }).records;
    return (records.find((r) => r.role === "tool") as { content: string }).content;
  };

  it.each([2_499, 2_500, 2_501, 2_540, 9_999, 10_000, 10_001, 12_345, 99_999, 100_000, 1_000_123])(
    "gives back a %i-character result's length",
    (n) => {
      const text = "x".repeat(n);
      expect(originalChars(cut(text))).toBe(n);
      if (n > TOOL_RESULT_LIMIT)
        expect(codePoints(cut(text))).toBeGreaterThanOrEqual(TOOL_RESULT_LIMIT - 1);
    },
  );
});
