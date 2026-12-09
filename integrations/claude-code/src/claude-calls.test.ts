import type { NormalizedRecord } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { claudeCodeCalls } from "./claude-calls";
import { CLAUDE_CODE_FORMAT } from "./index";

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

  it("marks only user rows with isCompactSummary: true and a uuid as compaction summaries", () => {
    const at = (sec: number) => new Date(Date.UTC(2026, 10, 1, 10, 0, sec)).toISOString();
    const base = { sessionId: "s1", cwd: "/repo", version: "2.1.0" };
    const rows = [
      {
        ...base,
        type: "user",
        uuid: "u1",
        timestamp: at(0),
        message: { role: "user", content: "hi" },
      },
      {
        ...base,
        type: "assistant",
        uuid: "a1",
        timestamp: at(1),
        requestId: "req_a1",
        message: {
          id: "msg_a1",
          role: "assistant",
          model: "claude-test",
          content: [{ type: "text", text: "ok" }],
        },
      },
      {
        ...base,
        type: "user",
        uuid: "f1",
        timestamp: at(2),
        isCompactSummary: false,
        message: { role: "user", content: "flag false" },
      },
      {
        ...base,
        type: "assistant",
        uuid: "f2",
        timestamp: at(3),
        requestId: "req_f2",
        isCompactSummary: true,
        message: {
          id: "msg_f2",
          role: "assistant",
          model: "claude-test",
          content: [{ type: "text", text: "assistant flag" }],
        },
      },
      {
        ...base,
        type: "user",
        timestamp: at(4),
        isCompactSummary: true,
        message: { role: "user", content: "no uuid" },
      },
      {
        ...base,
        type: "user",
        uuid: "c1",
        timestamp: at(5),
        isCompactSummary: true,
        message: { role: "user", content: "the summary" },
      },
      {
        ...base,
        type: "assistant",
        uuid: "a2",
        timestamp: at(6),
        requestId: "req_a2",
        message: {
          id: "msg_a2",
          role: "assistant",
          model: "claude-test",
          content: [{ type: "text", text: "go on" }],
        },
      },
    ];
    const out = CLAUDE_CODE_FORMAT.normalize(rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
    const records: NormalizedRecord[] = Array.isArray(out) ? out : out.records;
    const marked = records.filter((r) => (r as { compaction?: true }).compaction === true);
    expect(marked).toHaveLength(1);
    expect((marked[0] as { content: string }).content).toBe("the summary");
  });
});

describe("claudeCodeCalls times", () => {
  const at = (requestId: string, timestamp: unknown) =>
    JSON.stringify({
      type: "assistant",
      requestId,
      timestamp,
      message: { id: `msg_${requestId}`, model: "claude-opus-5-5", usage: { output_tokens: 1 } },
    });

  const user = (timestamp: string) =>
    JSON.stringify({ type: "user", timestamp, message: { role: "user", content: "go on" } });

  it("starts a call at the line it answers and ends it at its own last line", () => {
    const transcript = [
      user("2026-12-03T00:00:00.000Z"),
      at("req_1", "2026-12-03T00:00:05.000Z"),
      at("req_1", "2026-12-03T00:00:09.000Z"),
      user("2026-12-03T00:00:20.000Z"),
      at("req_2", "2026-12-03T00:01:00.000Z"),
    ].join("\n");
    const { calls } = claudeCodeCalls(transcript);
    expect(calls.map((c) => [c.id, c.started_at, c.ended_at])).toEqual([
      ["req_1", "2026-12-03T00:00:00.000Z", "2026-12-03T00:00:09.000Z"],
      ["req_2", "2026-12-03T00:00:20.000Z", "2026-12-03T00:01:00.000Z"],
    ]);
  });

  it("starts a call at its own first line when nothing comes before it", () => {
    const { calls } = claudeCodeCalls(at("req_1", "2026-12-03T00:00:05.000Z"));
    expect([calls[0]?.started_at, calls[0]?.ended_at]).toEqual([
      "2026-12-03T00:00:05.000Z",
      "2026-12-03T00:00:05.000Z",
    ]);
  });

  it("leaves a call untimed when its lines carry no readable time", () => {
    const { calls } = claudeCodeCalls([at("req_1", undefined), at("req_1", "soon")].join("\n"));
    expect(calls[0]?.started_at).toBeUndefined();
    expect(calls[0]?.ended_at).toBeUndefined();
  });

  it("keeps the times on the calls the normalized transcript carries", () => {
    const user = JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "s1",
      timestamp: "2026-12-03T00:00:00.000Z",
      message: { role: "user", content: "hi" },
    });
    const reply = JSON.stringify({
      type: "assistant",
      uuid: "a1",
      sessionId: "s1",
      requestId: "req_1",
      timestamp: "2026-12-03T00:00:04.000Z",
      message: {
        id: "msg_1",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "hello" }],
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    });
    const out = CLAUDE_CODE_FORMAT.normalize([user, reply].join("\n"));
    const calls = Array.isArray(out) ? [] : (out.llm_calls ?? []);
    expect(calls.map((c) => [c.id, c.started_at, c.ended_at])).toEqual([
      ["req_1", "2026-12-03T00:00:00.000Z", "2026-12-03T00:00:04.000Z"],
    ]);
  });
});
