import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OTLP_GENAI,
  otlpGenAiFormat,
  readExportRequest,
  readLogsExportRequest,
  type SpanGroup,
} from "@seshi/formats";
import { inputHoldsCache } from "@seshi/model/pricing";
import { describe, expect, it } from "vitest";
import { claudeCodeAttributes } from "./otel";

const FIXTURES = join(import.meta.dirname, "..", "testdata", "otel");
const json = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const logs = (name: string) => readLogsExportRequest(json(`${name}.otlp-logs.json`)).groups;
const traces = () => readExportRequest(json("traces.otlp.json")).groups;

const spans = otlpGenAiFormat({ name: OTLP_GENAI, mappers: [claudeCodeAttributes] }).spans;
if (!spans) throw new Error("otlp-genai takes spans");
const adapter = spans;

const SESSION = "3f6c2a1e-8b4d-4c2f-9a7e-5d1b0c9e8f7a";

function assemble(...groups: SpanGroup[][]) {
  const all = groups.flat();
  const parts = all.flatMap((g) => g.spans.map((s) => adapter.normalize(s, g.resource)));
  return adapter.assemble(parts, { source: OTLP_GENAI });
}

const spansOf = (groups: SpanGroup[]) => groups.flatMap((g) => g.spans.map((s) => [s, g] as const));

describe("Claude Code's events", () => {
  it("are one session, by Claude Code's session.id", () => {
    const keys = new Set(
      spansOf(logs("events")).map(([s, g]) => adapter.sessionKey(s, g.resource)),
    );
    expect([...keys]).toEqual([SESSION]);
  });

  it("assemble into the conversation, with each reply's request", () => {
    const { records, llm_calls } = assemble(logs("events"));
    expect(records.map((r) => r.role)).toEqual([
      "meta",
      "user",
      "assistant",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(records[0]).toMatchObject({ model: "claude-sonnet-5", agent_version: "2.1.340" });
    expect(records[1]).toMatchObject({ content: "Run the auth tests and fix whatever fails." });
    expect(records[3]).toMatchObject({
      tool_calls: [
        {
          id: "toolu_01Bash",
          name: "Bash",
          args: '{"command":"bun test auth","description":"Run the auth tests"}',
        },
      ],
    });
    expect(records[4]).toMatchObject({ tool_call_id: "toolu_01Bash", duration_ms: 4400 });
    // Input as the GenAI conventions count it, cache reads and writes inside: 1200 + 9000 + 400.
    expect(llm_calls.map((c) => [c.request_id, c.usage?.input_tokens, c.cost_usd])).toEqual([
      ["req_011A", 10600, 0.0123],
      ["req_011B", 10600, 0.0101],
    ]);
    expect(llm_calls[0]).toMatchObject({
      model: "claude-sonnet-5",
      duration_ms: 2300,
      usage: { cache_read_input_tokens: 9000, cache_creation_input_tokens: 400 },
      parameters: { speed: "normal", effort: "high", query_source: "repl_main_thread" },
    });
    expect((records[2] as { llm_call?: string }).llm_call).toBe(llm_calls[0]?.id);
    expect((records[5] as { llm_call?: string }).llm_call).toBe(llm_calls[1]?.id);
  });

  it("count input with the cache inside, so a request with little cached input is priced right", () => {
    const groups = logs("events");
    const request = groups[0]?.spans.find((sp) => sp.name === "claude_code.api_request");
    if (!request || !groups[0]) throw new Error("no api_request");
    request.attributes = [
      ...(request.attributes ?? []).filter(
        (a) => !a.key.startsWith("cache_") && a.key !== "input_tokens",
      ),
      { key: "input_tokens", value: { intValue: 12000 } },
      { key: "cache_read_tokens", value: { intValue: 400 } },
    ];
    const usage = adapter.normalize(request, groups[0].resource).llm_call?.usage;
    expect(usage).toMatchObject({ input_tokens: 12400, cache_read_input_tokens: 400 });
    expect(inputHoldsCache(usage ?? {}, OTLP_GENAI)).toBe(true);
  });

  it("record the account and organization as claims", () => {
    const [span, group] = spansOf(logs("events"))[0] ?? [];
    if (!span || !group) throw new Error("no events");
    expect(adapter.claims?.(span, group.resource)).toEqual({
      email: "dev@example.com",
      account_ids: {
        anthropic: "a1b2c3d4-0000-4000-8000-000000000002",
        "anthropic-org": "b1c2d3e4-0000-4000-8000-000000000001",
      },
    });
  });

  it("with prompts redacted say so, and carry no content (F4.5)", () => {
    const redacted = spansOf(logs("events-redacted"));
    expect(redacted.some(([s, g]) => adapter.hasContent(s, g.resource))).toBe(false);
    expect(redacted.some(([s, g]) => adapter.withheld?.(s, g.resource))).toBe(true);
    expect(spansOf(logs("events")).some(([s, g]) => adapter.hasContent(s, g.resource))).toBe(true);
  });

  it("with only the prompt redacted are not taken as withheld: replies may still be exported", () => {
    const prompts = spansOf(logs("events-redacted")).filter(
      ([s]) => s.name === "claude_code.user_prompt",
    );
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.some(([s, g]) => adapter.withheld?.(s, g.resource))).toBe(false);
  });

  it("with a response body cut at the content limit carry no content", () => {
    const [[span, group]] = spansOf(logs("response-bodies")).filter(
      ([s]) => s.name === "claude_code.api_response_body",
    );
    expect(adapter.hasContent(span, group.resource)).toBe(true);
    const cut = {
      ...span,
      attributes: (span.attributes ?? []).map((a) =>
        a.key === "body" && a.value && "stringValue" in a.value
          ? { ...a, value: { stringValue: a.value.stringValue.slice(0, 40) } }
          : a,
      ),
    };
    expect(adapter.hasContent(cut, group.resource)).toBe(false);
  });

  it("without content in one batch are not taken for a metadata-only sender", () => {
    const requests = spansOf(logs("events")).filter(([s]) => s.name === "claude_code.api_request");
    expect(requests.length).toBe(2);
    expect(requests.some(([s, g]) => adapter.hasContent(s, g.resource))).toBe(false);
    expect(requests.some(([s, g]) => adapter.withheld?.(s, g.resource))).toBe(false);
    expect(requests.every(([s, g]) => adapter.sparse?.(s, g.resource))).toBe(true);
  });

  it("with the raw response body hold the tool call in Claude's reply", () => {
    const { records } = assemble(logs("events"), logs("response-bodies"));
    expect(records.map((r) => r.role)).toEqual(["meta", "user", "assistant", "tool", "assistant"]);
    expect(records[2]).toMatchObject({
      content: "I'll run the auth tests first.",
      tool_calls: [{ id: "toolu_01Bash", name: "Bash" }],
    });
    expect(records[3]).toMatchObject({ tool_call_id: "toolu_01Bash", duration_ms: 4400 });
  });
});

describe("Claude Code's traces", () => {
  it("are the same session as its events", () => {
    const keys = new Set(spansOf(traces()).map(([s, g]) => adapter.sessionKey(s, g.resource)));
    expect([...keys]).toEqual([SESSION]);
  });

  it("alone give the prompt and the tool's call and output", () => {
    const { records } = assemble(traces());
    expect(records.map((r) => r.role)).toEqual(["meta", "user", "assistant", "tool"]);
    expect(records[2]).toMatchObject({
      tool_calls: [{ id: "toolu_01Bash", name: "Bash", args: '{"command":"bun test auth"}' }],
    });
    expect(records[3]).toMatchObject({
      tool_call_id: "toolu_01Bash",
      content: expect.stringContaining("12 pass"),
    });
  });

  it("and events together say each thing once, each from the fuller report", () => {
    const { records, llm_calls } = assemble(logs("events"), traces(), logs("response-bodies"));
    expect(records.map((r) => r.role)).toEqual(["meta", "user", "assistant", "tool", "assistant"]);
    expect(records[2]).toMatchObject({
      tool_calls: [
        {
          id: "toolu_01Bash",
          args: '{"command":"bun test auth","description":"Run the auth tests"}',
        },
      ],
    });
    expect(records[3]).toMatchObject({ content: expect.stringContaining("12 pass") });
    expect(llm_calls.map((c) => [c.request_id, c.stop_reason, c.cost_usd])).toEqual([
      ["req_011A", "tool_use", 0.0123],
      ["req_011B", "end_turn", 0.0101],
    ]);
  });

  it("read a failed tool execution as a failed call", () => {
    const groups = traces();
    for (const span of groups[0]?.spans ?? []) {
      if (span.name === "claude_code.tool.execution") {
        span.status = { code: 2 };
        span.attributes = [
          ...(span.attributes ?? []).filter((a) => a.key !== "success"),
          { key: "success", value: { boolValue: false } },
        ];
      }
    }
    const { records } = assemble(groups);
    expect(records[3]).toMatchObject({ role: "tool", ok: false });
  });
});

describe("a record named by the bare event", () => {
  it("is read as Claude Code's under its scope", () => {
    const span = {
      traceId: "ab".repeat(16),
      spanId: "cd".repeat(8),
      name: "user_prompt",
      startTimeUnixNano: "1793527200000000000",
      scope: { name: "com.anthropic.claude_code.events" },
      attributes: [
        { key: "session.id", value: { stringValue: SESSION } },
        { key: "prompt", value: { stringValue: "Run the auth tests." } },
      ],
    };
    expect(adapter.sessionKey(span, [])).toBe(SESSION);
    expect(adapter.hasContent(span, [])).toBe(true);
    expect(adapter.normalize(span, []).input).toMatchObject([
      { role: "user", content: "Run the auth tests." },
    ]);
    expect(adapter.sessionKey({ ...span, scope: { name: "other" } }, [])).toBe("ab".repeat(16));
  });
});

describe("a request span without gen_ai.response.id", () => {
  it("is joined to the request's events by its request_id", () => {
    const groups = traces();
    for (const span of groups[0]?.spans ?? []) {
      span.attributes = span.attributes?.filter((a) => a.key !== "gen_ai.response.id");
    }
    const { llm_calls } = assemble(logs("events"), groups);
    expect(llm_calls.map((c) => [c.request_id, c.stop_reason])).toEqual([
      ["req_011A", "tool_use"],
      ["req_011B", "end_turn"],
    ]);
  });
});

describe("other spans", () => {
  it("are left to the other mappers", () => {
    const span = {
      traceId: "ab".repeat(16),
      spanId: "cd".repeat(8),
      name: "chat claude-x",
      startTimeUnixNano: "1793527200000000000",
      attributes: [{ key: "session.id", value: { stringValue: "not-claude-code" } }],
    };
    expect(adapter.sessionKey(span, [])).toBe("ab".repeat(16));
    expect(adapter.sparse?.(span, [])).toBe(false);
    expect(adapter.claims?.(span, [])).toBeUndefined();
  });
});
