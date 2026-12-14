import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OTLP_GENAI, otlpGenAiFormat, readLogsExportRequest, type SpanGroup } from "@seshi/formats";
import { describe, expect, it } from "vitest";
import { devinAttributes } from "./otel";

const FIXTURE = join(import.meta.dirname, "..", "testdata", "otel", "events.otlp-logs.json");
const raw = () => JSON.parse(readFileSync(FIXTURE, "utf8"));
const groupsOf = (request: unknown) => readLogsExportRequest(request).groups;

const spans = otlpGenAiFormat({ name: OTLP_GENAI, mappers: [devinAttributes] }).spans;
if (!spans) throw new Error("otlp-genai takes spans");
const adapter = spans;

const SESSION = "user-0a1b2c3d4e5f60718293a4b5c6d7e8f9:quiet-harbor";

function assemble(groups: SpanGroup[]) {
  const parts = groups.flatMap((g) => g.spans.map((s) => adapter.normalize(s, g.resource)));
  return adapter.assemble(parts, { source: OTLP_GENAI });
}

const each = (groups: SpanGroup[]) => groups.flatMap((g) => g.spans.map((s) => [s, g] as const));

/** The fixture with Devin's content switches off: the texts gone, their lengths kept. */
function withoutContent() {
  const request = raw();
  for (const logs of request.resourceLogs)
    for (const scope of logs.scopeLogs)
      for (const record of scope.logRecords)
        record.attributes = record.attributes.filter(
          (a: { key: string }) =>
            !["prompt", "response", "reasoning", "tool_input", "tool_output"].includes(a.key),
        );
  return request;
}

describe("Devin CLI's events", () => {
  it("are one session, by Devin's session.id", () => {
    const keys = new Set(each(groupsOf(raw())).map(([s, g]) => adapter.sessionKey(s, g.resource)));
    expect([...keys]).toEqual([SESSION]);
  });

  it("assemble into the conversation, with the reasoning and each tool's output", () => {
    const { records } = assemble(groupsOf(raw()));
    expect(records.map((r) => r.role)).toEqual([
      "meta",
      "user",
      "reasoning",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(records[0]).toMatchObject({ model: "swe-2-flash-medium", agent_version: "3000.17.16" });
    expect(records[1]).toMatchObject({
      content: "Run ls in this folder, then tell me in one sentence what login.ts exports.",
    });
    expect(records[2]).toMatchObject({
      content: "Need run ls then inspect login.ts. No skill needed.",
    });
    expect(records[3]).toMatchObject({ tool_calls: [{ name: "exec", args: '{"command":"ls"}' }] });
    expect(records[4]).toMatchObject({
      content: "Output from command in shell db233e:\nlogin.ts\n\n\nExit code: 0",
      duration_ms: 120,
    });
    expect(records[5]).toMatchObject({
      tool_calls: [{ name: "read", args: '{"file_path":"/Users/dev/code/app/login.ts"}' }],
    });
    expect(String((records[6] as { content?: unknown }).content)).toContain(
      "export function login",
    );
    expect(records[7]).toMatchObject({
      content: "`login.ts` exports a `login` function that takes a `user` string and returns it.",
    });
  });

  it("join each request to the reply logged right after it, cached input counted inside", () => {
    const { records, llm_calls } = assemble(groupsOf(raw()));
    // The second request went straight to a tool call, with no reply to join: not listed.
    expect(
      llm_calls.map((c) => [
        c.model,
        c.request_id,
        c.usage?.input_tokens,
        c.usage?.cache_read_input_tokens,
      ]),
    ).toEqual([
      ["swe-2-flash-medium", "00000000-0000-4000-8000-000000000003", 649 + 12288, 12288],
      ["swe-2-flash-medium", "00000000-0000-4000-8000-000000000008", 171 + 12928, 12928],
    ]);
    const ref = (i: number) => (records[i] as { llm_call?: string }).llm_call;
    expect([ref(2), ref(7)]).toEqual([llm_calls[0]?.id, llm_calls[1]?.id]);
  });

  it("record Devin's user id as a claim", () => {
    const [span, group] = each(groupsOf(raw()))[0] ?? [];
    if (!span || !group) throw new Error("no span");
    expect(adapter.claims?.(span, group.resource)).toEqual({
      account_ids: { devin: "user-0a1b2c3d4e5f60718293a4b5c6d7e8f9" },
    });
  });

  it("say their content is withheld when Devin's switches are off", () => {
    const contents = each(groupsOf(withoutContent())).map(([s, g]) => [
      s.name,
      adapter.content(s, g.resource),
    ]);
    expect(contents).toContainEqual(["user_prompt", "withheld"]);
    expect(contents).toContainEqual(["assistant_response", "withheld"]);
    expect(contents.some(([, c]) => c === "present")).toBe(false);
  });
});

describe("other records", () => {
  it("are left to the other mappers, even with Devin's event names", () => {
    const request = raw();
    for (const logs of request.resourceLogs)
      for (const scope of logs.scopeLogs) scope.scope = { name: "some.other.agent" };
    for (const [span, group] of each(groupsOf(request))) {
      const view = { span, resource: group.resource } as never;
      expect(devinAttributes.sessionKey?.(view)).toBeUndefined();
    }
  });
});
