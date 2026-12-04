import { describe, expect, it } from "vitest";
import {
  CONTENT_UNAVAILABLE,
  type ComplianceMessage,
  messageLine,
  normalizeCompliance,
} from "./format";

const log = (messages: ComplianceMessage[]) =>
  messages.map((m) => messageLine("cse_1", m)).join("");

const SESSION: ComplianceMessage[] = [
  {
    id: "m0",
    role: "user",
    created_at: "2026-12-03T10:00:00Z",
    content: [{ type: "text", text: "[system prompt content not shown]", truncated: true }],
  },
  {
    id: "m1",
    role: "user",
    created_at: "2026-12-03T10:00:01Z",
    content: [
      { type: "text", text: "Read the test", truncated: false },
      { type: "text", text: "[image content not shown]", truncated: true },
    ],
  },
  {
    id: "m2",
    role: "assistant",
    created_at: "2026-12-03T10:00:02Z",
    content: [
      { type: "text", text: "Reading it.", truncated: false },
      {
        type: "tool_use",
        id: "toolu_1",
        name: "Read",
        input: '{"file_path":"a.py"}',
        truncated: false,
      },
    ],
  },
  {
    id: "m3",
    role: "user",
    // Commit times can invert: records keep the API's order and never go back in time.
    created_at: "2026-12-03T10:00:00Z",
    content: [
      {
        type: "tool_result",
        tool_use_id: "toolu_1",
        name: "Read",
        is_error: true,
        content: [{ type: "text", text: "no such file" }],
        truncated: false,
      },
    ],
  },
  {
    id: "m4",
    role: "assistant",
    created_at: "2026-12-03T10:00:04Z",
    content: [],
    content_unavailable: true,
  },
  {
    id: "m5",
    role: "assistant",
    created_at: "2026-12-03T10:00:05Z",
    content: [{ type: "text", text: "It is missing.", truncated: false }],
  },
];

describe("claude-compliance-api", () => {
  it("normalizes messages into text, tool calls and results, keeping placeholders as observations", () => {
    const records = normalizeCompliance(log(SESSION));
    expect(records).toEqual([
      { role: "meta", source: "claude-compliance-api" },
      {
        role: "observation",
        content: "[system prompt content not shown]",
        timestamp: "2026-12-03T10:00:00Z",
      },
      { role: "user", content: "Read the test", timestamp: "2026-12-03T10:00:01Z" },
      {
        role: "observation",
        content: "[image content not shown]",
        timestamp: "2026-12-03T10:00:01Z",
      },
      { role: "assistant", content: "Reading it.", timestamp: "2026-12-03T10:00:02Z" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "toolu_1", name: "Read", args: '{"file_path":"a.py"}' }],
        timestamp: "2026-12-03T10:00:02Z",
      },
      {
        role: "tool",
        tool_call_id: "toolu_1",
        content: "no such file",
        ok: false,
        timestamp: "2026-12-03T10:00:02Z",
      },
      { role: "observation", content: CONTENT_UNAVAILABLE, timestamp: "2026-12-03T10:00:04Z" },
      { role: "assistant", content: "It is missing.", timestamp: "2026-12-03T10:00:05Z" },
    ]);
  });

  it("normalizes chunks on their own, the same as the whole log", () => {
    const whole = normalizeCompliance(log(SESSION)).slice(1);
    const parts = [
      ...normalizeCompliance(log(SESSION.slice(0, 3)), { partial: true }),
      ...normalizeCompliance(log(SESSION.slice(3)), { partial: true }),
    ];
    expect(parts.map((r) => r.role)).toEqual(whole.map((r) => r.role));
  });

  it("keeps a placeholder as an observation even without truncated", () => {
    const records = normalizeCompliance(
      log([
        {
          id: "m1",
          role: "user",
          created_at: "2026-12-03T10:00:00Z",
          content: [{ type: "text", text: "[image content not shown]" }],
        },
      ]),
      { partial: true },
    );
    expect(records).toEqual([
      {
        role: "observation",
        content: "[image content not shown]",
        timestamp: "2026-12-03T10:00:00Z",
      },
    ]);
  });

  it("dates an untimed message at a chunk's start by the chunk's first time, never 1970", () => {
    const records = normalizeCompliance(
      log([
        { id: "m1", role: "user", content: [{ type: "text", text: "a" }] },
        {
          id: "m2",
          role: "assistant",
          created_at: "2026-12-03T10:00:05Z",
          content: [{ type: "text", text: "b" }],
        },
      ]),
      { partial: true },
    );
    expect(records.map((r) => (r as { timestamp?: string }).timestamp)).toEqual([
      "2026-12-03T10:00:05Z",
      "2026-12-03T10:00:05Z",
    ]);
  });

  it("refuses a line that is not a message, and a log with no reply yet", () => {
    expect(() => normalizeCompliance('{"type":"other"}\n')).toThrow(/not a Compliance API message/);
    expect(() => normalizeCompliance(log(SESSION.slice(1, 2)))).toThrow(/no reply/);
  });
});
