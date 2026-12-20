import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OTLP_GENAI, otlpGenAiFormat, readLogsExportRequest, type SpanGroup } from "@seshi/formats";
import { describe, expect, it } from "vitest";
import { devinAttributes } from "./otel";

const FIXTURES = join(import.meta.dirname, "..", "testdata", "otel");
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(FIXTURES, `${name}.otlp-logs.json`), "utf8"));
const raw = () => fixture("events");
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
      content: "List the files here, then say in one sentence what greet.ts exports.",
    });
    expect(records[2]).toMatchObject({
      content: "List the folder, then open greet.ts.",
    });
    expect(records[3]).toMatchObject({ tool_calls: [{ name: "exec", args: '{"command":"ls"}' }] });
    expect(records[4]).toMatchObject({
      content: "Output from command in shell a1b2c3:\ngreet.ts\n\n\nExit code: 0",
      duration_ms: 120,
    });
    expect(records[5]).toMatchObject({
      tool_calls: [{ name: "read", args: '{"file_path":"/Users/dev/code/app/greet.ts"}' }],
    });
    expect(String((records[6] as { content?: unknown }).content)).toContain(
      "export function greet",
    );
    expect(records[7]).toMatchObject({
      content: "`greet.ts` exports a `greet` function that takes a name and returns a greeting.",
    });
  });

  it("join each request to its reply and the tool calls it made, cached input counted inside", () => {
    const { records, llm_calls } = assemble(groupsOf(raw()));
    // The second request went straight to a tool call: listed by it.
    expect(
      llm_calls.map((c) => [
        c.model,
        c.request_id,
        c.usage?.input_tokens,
        c.usage?.cache_read_input_tokens,
      ]),
    ).toEqual([
      ["swe-2-flash-medium", "00000000-0000-4000-8000-000000000003", 649 + 12288, 12288],
      ["swe-2-flash-medium", "00000000-0000-4000-8000-000000000006", 1213 + 11776, 11776],
      ["swe-2-flash-medium", "00000000-0000-4000-8000-000000000008", 171 + 12928, 12928],
    ]);
    const ref = (i: number) => (records[i] as { llm_call?: string }).llm_call;
    const [first, second, third] = llm_calls.map((c) => c.id);
    expect([ref(2), ref(3), ref(5), ref(7)]).toEqual([first, first, second, third]);
  });

  it("keeps a tool result with the prior request when the next request ends at the same time", () => {
    const req = raw();
    const events = req.resourceLogs.flatMap((r: (typeof req.resourceLogs)[number]) =>
      r.scopeLogs.flatMap((s: (typeof r.scopeLogs)[number]) => s.logRecords),
    );
    const next = events[9];
    next.timeUnixNano = next.observedTimeUnixNano = events[8].timeUnixNano;
    next.attributes.find((a: { key: string }) => a.key === "duration_ms").value.intValue = "0";
    const { records, llm_calls } = assemble(groupsOf(req));
    expect(llm_calls).toHaveLength(3);
    expect(llm_calls[1]?.request_id).toMatch(/006$/);
    expect(
      records.find(
        (r) => r.role === "assistant" && "tool_calls" in r && r.tool_calls?.[0]?.name === "read",
      ),
    ).toMatchObject({ llm_call: llm_calls[1]?.id });
  });

  it("list no request whose only answer is a tool call Devin logged without its input", () => {
    // disable_tool_logging alone: the tool call leaves no record for the request to stand by.
    const request = raw();
    for (const logs of request.resourceLogs)
      for (const scope of logs.scopeLogs)
        for (const record of scope.logRecords)
          record.attributes = record.attributes.filter(
            (a: { key: string }) => a.key !== "tool_input" && a.key !== "tool_output",
          );
    const { llm_calls } = assemble(groupsOf(request));
    expect(llm_calls.map((c) => c.request_id)).toEqual([
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000008",
    ]);
  });

  it("list no request whose only answer is text Devin logged without it", () => {
    // disable_user_prompt_logging alone: the last reply leaves no record for its request.
    const request = raw();
    for (const logs of request.resourceLogs)
      for (const scope of logs.scopeLogs)
        for (const record of scope.logRecords)
          record.attributes = record.attributes.filter(
            (a: { key: string }) => !["prompt", "response", "reasoning"].includes(a.key),
          );
    const { llm_calls } = assemble(groupsOf(request));
    expect(llm_calls.map((c) => c.request_id)).toEqual([
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000006",
    ]);
  });

  it("join a request to its reply though a background subagent's event is logged between", () => {
    // event.sequence counts the whole session: the reply is no longer the request's next one.
    type Logged = {
      timeUnixNano: string;
      attributes: { key: string; value: { stringValue?: string; intValue?: string } }[];
    };
    const request = raw();
    const logged: Logged[] = request.resourceLogs.flatMap(
      (l: { scopeLogs: { logRecords: Logged[] }[] }) => l.scopeLogs.flatMap((s) => s.logRecords),
    );
    const value = (r: Logged, key: string) => r.attributes.find((a) => a.key === key)?.value;
    const sequence = (r: Logged) => Number(value(r, "event.sequence")?.intValue);
    const ask = logged.find((r) => sequence(r) === 9);
    const tool = logged.find((r) => sequence(r) === 8);
    if (!ask || !tool) throw new Error("no request or tool result");
    for (const r of logged) {
      const seq = value(r, "event.sequence");
      if (seq && sequence(r) >= 10) seq.intValue = String(sequence(r) + 1);
    }
    const background: Logged = {
      timeUnixNano: String(BigInt(ask.timeUnixNano) + 10_000n),
      attributes: [
        ...tool.attributes.map((a) =>
          a.key === "event.sequence"
            ? { key: a.key, value: { intValue: "10" } }
            : a.key === "tool_use_id"
              ? { key: a.key, value: { stringValue: "read:0#background" } }
              : a,
        ),
        { key: "devin.agent_id", value: { stringValue: "5c6d7e8f" } },
      ],
    };
    request.resourceLogs[1].scopeLogs[0].logRecords.push(background);
    const { records, llm_calls } = assemble(groupsOf(request));
    expect(llm_calls.map((c) => c.request_id)).toEqual([
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000006",
      "00000000-0000-4000-8000-000000000008",
    ]);
    const reply = records.find(
      (r) => r.role === "assistant" && String(r.content).includes("greet"),
    );
    expect(reply).toMatchObject({ llm_call: llm_calls[2]?.id });
  });

  it("pair no reply with an earlier turn's request when Devin names no prompt.id", () => {
    type Logged = {
      timeUnixNano: string;
      observedTimeUnixNano: string;
      attributes: { key: string; value: { stringValue?: string; intValue?: string } }[];
    };
    const request = raw();
    const batch = (i: number): Logged[] => request.resourceLogs[i].scopeLogs[0].logRecords;
    for (const i of [0, 1])
      for (const r of batch(i)) r.attributes = r.attributes.filter((a) => a.key !== "prompt.id");
    const value = (r: Logged, key: string) => r.attributes.find((a) => a.key === key)?.value;
    const at = (sequence: number) =>
      [...batch(0), ...batch(1)].find(
        (r) => value(r, "event.sequence")?.intValue === String(sequence),
      ) as Logged;
    // The first turn's last reply is lost; the next turn's reply comes without its request.
    const lost = at(10);
    batch(1).splice(batch(1).indexOf(lost), 1);
    const later = (r: Logged, sequence: number, key: string, text: string) => {
      const copy = structuredClone(r);
      copy.timeUnixNano = String(BigInt(r.timeUnixNano) + 60_000_000_000n);
      copy.observedTimeUnixNano = copy.timeUnixNano;
      for (const a of copy.attributes) {
        if (a.key === "event.sequence") a.value = { intValue: String(sequence) };
        if (a.key === key) a.value = { stringValue: text };
      }
      return copy;
    };
    batch(1).push(later(at(1), 12, "prompt", "And now?"), later(lost, 13, "response", "Done."));
    const { records, llm_calls } = assemble(groupsOf(request));
    expect(llm_calls.map((c) => c.request_id)).toEqual([
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000006",
    ]);
    const reply = records.find((r) => r.role === "assistant" && r.content === "Done.");
    expect(reply).toBeDefined();
    expect(reply).not.toHaveProperty("llm_call");
  });

  it("mark a typed prompt as a new message, so the same words typed again are kept", () => {
    const parts = each(groupsOf(raw())).map(([s, g]) => adapter.normalize(s, g.resource));
    const marked = parts.filter((p) => p.input_event !== undefined);
    expect(marked.map((p) => [p.input_event, p.input?.map((r) => r.role)])).toEqual([
      ["user_prompt", ["user"]],
    ]);
  });

  it("record Devin's user id as a claim", () => {
    const [span, group] = each(groupsOf(raw()))[0] ?? [];
    if (!span || !group) throw new Error("no span");
    expect(adapter.claims?.(span, group.resource)).toEqual({
      account_ids: { devin: "user-0a1b2c3d4e5f60718293a4b5c6d7e8f9" },
    });
  });

  it("say nothing either way of what Devin's config leaves out, though it keeps the lengths", () => {
    // disable_user_prompt_logging and disable_tool_logging: the texts gone, their lengths kept.
    const contents = each(groupsOf(fixture("content-off"))).map(([s, g]) =>
      adapter.content(s, g.resource),
    );
    expect(new Set(contents)).toEqual(new Set(["unknown"]));
    // With content, the prompt, the replies and the tool results carry it.
    const present = each(groupsOf(raw()))
      .filter(([s, g]) => adapter.content(s, g.resource) === "present")
      .map(([s]) => s.name);
    expect(new Set(present)).toEqual(new Set(["user_prompt", "assistant_response", "tool_result"]));
  });
  it("take an event named like an Object property for one that says nothing of its content", () => {
    for (const name of ["constructor", "__proto__", "toString"]) {
      const request = raw();
      const record = request.resourceLogs[0].scopeLogs[0].logRecords[0];
      const event = record.attributes.find((a: { key: string }) => a.key === "event.name");
      event.value = { stringValue: name };
      const [span, group] = each(groupsOf(request))[0] ?? [];
      if (!span || !group) throw new Error("no span");
      expect(adapter.content(span, group.resource)).toBe("unknown");
    }
  });
});

describe("a Devin session with a subagent and a rejected tool call", () => {
  const { records, llm_calls } = assemble(groupsOf(fixture("subagent")));
  const calls = records.flatMap((r) => (r as { tool_calls?: { name: string }[] }).tool_calls ?? []);

  it("keeps the subagent's call and reply among the main agent's, in the order they ran", () => {
    expect(calls.map((c) => c.name)).toEqual(["run_subagent", "read", "exec"]);
    expect(records).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        content:
          "It exports one function, `greet(name: string)`, which returns a greeting for the name.",
      }),
    );
  });

  it("joins each request to its own agent's reply, though the two agents' events interleave", () => {
    // The subagent's first request and the main agent's request before the rejected call were
    // answered by tool calls alone, the rejected one too.
    expect(llm_calls.map((c) => [c.model, c.request_id])).toEqual([
      ["swe-2-flash-medium", "00000000-0000-4000-8000-000000000003"],
      ["subagent-free-default", "00000000-0000-4000-8000-000000000005"],
      ["subagent-free-default", "00000000-0000-4000-8000-000000000006"],
      ["swe-2-flash-medium", "00000000-0000-4000-8000-000000000009"],
      ["swe-2-flash-medium", "00000000-0000-4000-8000-000000000011"],
    ]);
    const madeBy = (name: string) =>
      (
        records.find((r) =>
          ((r as { tool_calls?: { name: string }[] }).tool_calls ?? []).some(
            (c) => c.name === name,
          ),
        ) as { llm_call?: string }
      )?.llm_call;
    expect(["run_subagent", "read", "exec"].map(madeBy)).toEqual(
      [0, 1, 3].map((i) => llm_calls[i]?.id),
    );
  });

  it("records a rejected tool call as a failed call, from its decision alone", () => {
    expect(calls[2]).toMatchObject({
      name: "exec",
      args: '{"command":"touch notes.txt","workdir":"/Users/dev/code/app"}',
    });
    const tool = records.find(
      (r) => (r as { content?: unknown }).content === "Rejected (user_reject)",
    );
    expect(tool).toMatchObject({ role: "tool", ok: false });
    // It never ran: no duration, not a zero one.
    expect(tool).not.toHaveProperty("duration_ms");
  });

  it("takes any other wording of a decision for a call that ran", () => {
    const request = fixture("subagent");
    for (const logs of request.resourceLogs)
      for (const scope of logs.scopeLogs)
        for (const record of scope.logRecords)
          for (const a of record.attributes)
            if (a.key === "decision" && a.value.stringValue === "accept")
              a.value.stringValue = "accept_always";
    const { records: worded } = assemble(groupsOf(request));
    const failed = worded.filter((r) => (r as { ok?: boolean }).ok === false);
    expect(failed.map((r) => (r as { content?: unknown }).content)).toEqual([
      "Rejected (user_reject)",
    ]);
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
