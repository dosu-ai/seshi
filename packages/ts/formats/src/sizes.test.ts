import { DEFAULT_NORMALIZATION_BOUNDS } from "@letta-ai/trajectory";
import { TOOL_RESULT_LIMIT } from "@seshi/model";
import { describe, expect, it } from "vitest";

describe("TOOL_RESULT_LIMIT", () => {
  it("is the limit @letta-ai/trajectory cuts tool results to", () => {
    expect(TOOL_RESULT_LIMIT).toBe(DEFAULT_NORMALIZATION_BOUNDS.toolResults.maxCharacters);
    expect(DEFAULT_NORMALIZATION_BOUNDS.toolResults.strategy).toBe("head-tail");
  });
});
