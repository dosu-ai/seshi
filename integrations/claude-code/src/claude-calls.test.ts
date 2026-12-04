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

describe("claudeCodeCalls speed", () => {
  it("takes the speed of the request's last line that reports one", () => {
    const fast = line("req_1", { input_tokens: 10, output_tokens: 1, speed: "fast" });
    const standard = line("req_1", { input_tokens: 10, output_tokens: 5, speed: "standard" });
    expect(claudeCodeCalls([fast, standard].join("\n")).calls[0]?.parameters).toBeUndefined();
    expect(claudeCodeCalls([standard, fast].join("\n")).calls[0]?.parameters).toEqual({
      speed: "fast",
    });
  });
});

describe("claudeCodeCalls cache writes", () => {
  it("keeps the 1-hour part of the cache writes", () => {
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 700,
      cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 400 },
    };
    const { calls } = claudeCodeCalls(line("req_1", usage));
    expect(calls[0]?.usage).toEqual({
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 700,
      cache_creation_1h_input_tokens: 400,
    });
  });
});
