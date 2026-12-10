import { OTLP_GENAI } from "@seshi/formats";
import { claudeCode } from "@seshi/integration-claude-code";
import type { ReceivedSpan } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { buildFormats } from "./integrations";

const SESSION = "3f6c2a1e-8b4d-4c2f-9a7e-5d1b0c9e8f7a";
const prompt: ReceivedSpan = {
  traceId: "ab".repeat(16),
  spanId: "cd".repeat(8),
  name: "claude_code.user_prompt",
  startTimeUnixNano: "1793527200000000000",
  attributes: [
    { key: "session.id", value: { stringValue: SESSION } },
    { key: "prompt", value: { stringValue: "Run the auth tests." } },
  ],
};

describe("buildFormats", () => {
  it("reads OTLP spans with the span mappers of the integrations it is given", () => {
    const withClaudeCode = buildFormats([claudeCode]).get(OTLP_GENAI)?.spans;
    expect(withClaudeCode?.sessionKey(prompt, [])).toBe(SESSION);
    expect(withClaudeCode?.content(prompt, [])).toBe("present");
    const without = buildFormats([]).get(OTLP_GENAI)?.spans;
    expect(without?.sessionKey(prompt, [])).toBe(prompt.traceId);
    expect(without?.content(prompt, [])).toBe("absent");
  });
});
