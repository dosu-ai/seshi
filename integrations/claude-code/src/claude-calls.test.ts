import { describe, expect, it } from "vitest";
import { claudeCodeCalls } from "./claude-calls";

const line = (requestId: string, usage: Record<string, unknown>) =>
  JSON.stringify({
    type: "assistant",
    requestId,
    timestamp: "2026-12-03T00:00:00.000Z",
    message: { id: `msg_${requestId}`, model: "claude-opus-5-5", stop_reason: "end_turn", usage },
  });

describe("claudeCodeCalls", () => {
  it("keeps a speed other than the standard one the API served a call at as parameters.speed", () => {
    const transcript = [
      line("req_fast", { input_tokens: 10, output_tokens: 5, speed: "fast" }),
      line("req_standard", { input_tokens: 10, output_tokens: 5, speed: "standard" }),
      line("req_none", { input_tokens: 10, output_tokens: 5 }),
    ].join("\n");
    const { calls } = claudeCodeCalls(transcript);
    expect(calls.map((c) => [c.id, c.parameters])).toEqual([
      ["req_fast", { speed: "fast" }],
      ["req_standard", undefined],
      ["req_none", undefined],
    ]);
    expect(calls[0]?.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
  });
});
