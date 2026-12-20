import type { LlmCall, NormalizedRecord, SpanPart } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { assembleSpanParts, newInput } from "./assemble";

const at = (sec: number) => new Date(Date.UTC(2026, 10, 1, 10, 0, sec)).toISOString();
const nanos = (sec: number) => (BigInt(Date.UTC(2026, 10, 1, 10, 0, sec)) * 1_000_000n).toString();
const user = (content: string, sec = 0): NormalizedRecord => ({
  role: "user",
  content,
  timestamp: at(sec),
});
const said = (content: string, sec = 0): NormalizedRecord => ({
  role: "assistant",
  content,
  timestamp: at(sec),
});
const system = (content: string, sec = 0): NormalizedRecord => ({
  role: "system",
  content,
  timestamp: at(sec),
});
const call = (id: string, name = "bash", sec = 0): NormalizedRecord => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, name, args: "{}" }],
  timestamp: at(sec),
});
const result = (id: string, content: string, sec = 0): NormalizedRecord => ({
  role: "tool",
  tool_call_id: id,
  content,
  timestamp: at(sec),
});

function part(id: string, start: number, end: number, extra: Partial<SpanPart> = {}): SpanPart {
  return {
    trace_id: extra.trace_id ?? "t1",
    span_id: id,
    name: id,
    started_at: at(start),
    ended_at: at(end),
    start_unix_nano: nanos(start),
    end_unix_nano: nanos(end),
    content: true,
    ...extra,
  };
}
const usage = (input: number): LlmCall => ({ id: "x", usage: { input_tokens: input } });
const assemble = (parts: SpanPart[]) => assembleSpanParts(parts, { source: "otlp-genai" });
const roles = (records: NormalizedRecord[]) =>
  records.map(
    (r) =>
      `${r.role}:${"content" in r && r.content !== null ? r.content : "tool_calls" in r ? r.tool_calls?.[0]?.id : ""}`,
  );

describe("newInput", () => {
  it("drops the history an input repeats, whole or with its start cut", () => {
    const history = [user("a"), said("b"), user("c"), said("d")];
    expect(newInput(history, [user("a"), said("b"), user("c"), said("d"), user("e")])).toEqual([
      user("e"),
    ]);
    expect(newInput(history, [user("c"), said("d"), user("e")])).toEqual([user("e")]);
    expect(newInput(history, [user("e")])).toEqual([user("e")]);
    expect(newInput([], [user("a")])).toEqual([user("a")]);
  });

  it("leaves reasoning out of the comparison", () => {
    const thinking: NormalizedRecord = { role: "reasoning", content: "hm", timestamp: at(0) };
    expect(newInput([user("a"), thinking, said("b")], [user("a"), said("b"), user("c")])).toEqual([
      user("c"),
    ]);
    expect(newInput([user("a"), said("b")], [user("a"), thinking, said("b"), user("c")])).toEqual([
      user("c"),
    ]);
  });
});

describe("assembleSpanParts", () => {
  it("keeps each thing a chat conversation said once, and system instructions when they change", () => {
    const { records } = assemble([
      part("c1", 0, 2, { input: [system("S"), user("q1")], output: [said("a1", 2)] }),
      part("c2", 3, 5, {
        input: [system("S"), user("q1"), said("a1"), user("q2")],
        output: [said("a2", 5)],
      }),
      part("c3", 6, 8, {
        input: [system("S2"), user("q1"), said("a1"), user("q2"), said("a2"), user("q3")],
        output: [said("a3", 8)],
      }),
    ]);
    expect(roles(records)).toEqual([
      "meta:",
      "system:S",
      "user:q1",
      "assistant:a1",
      "user:q2",
      "assistant:a2",
      "system:S2",
      "user:q3",
      "assistant:a3",
    ]);
  });

  it("names the records each call was sent, after a compaction and a changed system prompt too", () => {
    const { records, llm_calls } = assemble([
      part("c1", 0, 2, {
        input: [system("S"), user("q1")],
        output: [said("a1", 2)],
        llm_call: { id: "c1" },
      }),
      part("c2", 3, 5, {
        input: [system("S"), user("q1"), said("a1"), user("q2")],
        output: [said("a2", 5)],
        llm_call: { id: "c2" },
      }),
      // The agent compacted: a summary in place of q1..a2, so the input no longer extends the
      // history and is published again as said.
      part("c3", 6, 8, {
        input: [system("S"), user("summary"), user("q3")],
        output: [said("a3", 8)],
        llm_call: { id: "c3" },
      }),
      part("c4", 9, 11, {
        input: [system("S2"), user("summary"), user("q3"), said("a3"), user("q4")],
        output: [said("a4", 11)],
        llm_call: { id: "c4" },
      }),
    ]);
    expect(roles(records)).toEqual([
      "meta:",
      "system:S",
      "user:q1",
      "assistant:a1",
      "user:q2",
      "assistant:a2",
      "user:summary",
      "user:q3",
      "assistant:a3",
      "system:S2",
      "user:q4",
      "assistant:a4",
    ]);
    const sent = (id: string) => {
      const runs = llm_calls.find((c) => c.id === id)?.input ?? [];
      return runs.flatMap(([from, to]) => roles(records.slice(from, to)));
    };
    expect(sent("c1")).toEqual(["system:S", "user:q1"]);
    expect(sent("c2")).toEqual(["system:S", "user:q1", "assistant:a1", "user:q2"]);
    expect(sent("c3")).toEqual(["system:S", "user:summary", "user:q3"]);
    expect(sent("c4")).toEqual(["system:S2", "user:summary", "user:q3", "assistant:a3", "user:q4"]);
    expect(llm_calls.find((c) => c.id === "c3")?.input).toEqual([
      [1, 2],
      [6, 8],
    ]);
  });

  it("names resent reasoning as the record it repeats", () => {
    const thinking = (content: string, sec = 0): NormalizedRecord => ({
      role: "reasoning",
      content,
      timestamp: at(sec),
    });
    const { records, llm_calls } = assemble([
      part("c1", 0, 2, {
        input: [user("q1")],
        output: [thinking("r1", 2), said("a1", 2)],
        llm_call: { id: "c1" },
      }),
      part("c2", 3, 5, {
        input: [user("q1"), thinking("r1"), said("a1"), user("q2")],
        output: [said("a2", 5)],
        llm_call: { id: "c2" },
      }),
    ]);
    expect(roles(records)).toEqual([
      "meta:",
      "user:q1",
      "reasoning:r1",
      "assistant:a1",
      "user:q2",
      "assistant:a2",
    ]);
    expect(llm_calls.find((c) => c.id === "c2")?.input).toEqual([[1, 5]]);
  });

  it("keeps naming known reasoning past reasoning the session does not hold", () => {
    const thinking = (content: string, sec = 0): NormalizedRecord => ({
      role: "reasoning",
      content,
      timestamp: at(sec),
    });
    const { records, llm_calls } = assemble([
      part("c1", 0, 2, {
        input: [user("q1")],
        output: [thinking("r1", 2), said("a1", 2)],
        llm_call: { id: "c1" },
      }),
      part("c2", 3, 5, {
        input: [user("q1"), thinking("r0"), thinking("r1"), said("a1"), user("q2")],
        output: [said("a2", 5)],
        llm_call: { id: "c2" },
      }),
    ]);
    expect(roles(records)).toEqual([
      "meta:",
      "user:q1",
      "reasoning:r1",
      "assistant:a1",
      "user:q2",
      "assistant:a2",
    ]);
    expect(llm_calls.find((c) => c.id === "c2")?.input).toEqual([[1, 5]]);
  });

  it("names reasoning a reply ended with as the record already held, not a new copy", () => {
    const thinking = (content: string, sec = 0): NormalizedRecord => ({
      role: "reasoning",
      content,
      timestamp: at(sec),
    });
    const { records, llm_calls } = assemble([
      part("c1", 0, 2, {
        input: [user("q1")],
        output: [said("a1", 2), thinking("r1", 2)],
        llm_call: { id: "c1" },
      }),
      part("c2", 3, 5, {
        input: [user("q1"), said("a1"), thinking("r1"), user("q2")],
        output: [said("a2", 5)],
        llm_call: { id: "c2" },
      }),
    ]);
    expect(roles(records)).toEqual([
      "meta:",
      "user:q1",
      "assistant:a1",
      "reasoning:r1",
      "user:q2",
      "assistant:a2",
    ]);
    expect(llm_calls.find((c) => c.id === "c2")?.input).toEqual([[1, 5]]);
  });

  it("names held trailing reasoning past new reasoning resent before it", () => {
    const thinking = (content: string, sec = 0): NormalizedRecord => ({
      role: "reasoning",
      content,
      timestamp: at(sec),
    });
    const { records, llm_calls } = assemble([
      part("c1", 0, 2, {
        input: [user("q1")],
        output: [said("a1", 2), thinking("r1", 2)],
        llm_call: { id: "c1" },
      }),
      part("c2", 3, 5, {
        input: [user("q1"), said("a1"), thinking("r0"), thinking("r1"), user("q2")],
        output: [said("a2", 5)],
        llm_call: { id: "c2" },
      }),
      // A third call resends them in the order sent, which is not the order they are held.
      part("c3", 6, 8, {
        input: [
          user("q1"),
          said("a1"),
          thinking("r0"),
          thinking("r1"),
          user("q2"),
          said("a2"),
          user("q3"),
        ],
        output: [said("a3", 8)],
        llm_call: { id: "c3" },
      }),
    ]);
    expect(roles(records)).toEqual([
      "meta:",
      "user:q1",
      "assistant:a1",
      "reasoning:r1",
      "reasoning:r0",
      "user:q2",
      "assistant:a2",
      "user:q3",
      "assistant:a3",
    ]);
    expect(llm_calls.find((c) => c.id === "c2")?.input).toEqual([
      [1, 3],
      [4, 5],
      [3, 4],
      [5, 6],
    ]);
    expect(llm_calls.find((c) => c.id === "c3")?.input).toEqual([
      [1, 3],
      [4, 5],
      [3, 4],
      [5, 8],
    ]);
  });

  it("names no input for calls merged into one", () => {
    const { llm_calls } = assemble([
      part("turn", 0, 10, { input: [user("q")], output: [said("a", 10)] }),
      part("c1", 1, 2, {
        parent_span_id: "turn",
        input: [user("q")],
        llm_call: { ...usage(1), id: "c1" },
      }),
      part("c2", 3, 4, {
        parent_span_id: "turn",
        input: [user("q"), user("more")],
        llm_call: { ...usage(2), id: "c2" },
      }),
    ]);
    expect(llm_calls).toHaveLength(1);
    expect(llm_calls[0]?.usage).toEqual({ input_tokens: 3 });
    expect(llm_calls[0]?.input).toBeUndefined();
  });

  it("names no input for a call whose span carried none", () => {
    const { llm_calls } = assemble([
      part("c1", 0, 2, { output: [said("a1", 2)], llm_call: { id: "c1" } }),
    ]);
    expect(llm_calls).toEqual([{ id: "c1" }]);
  });

  it("gives the same session whatever order the parts arrive in, and with repeats", () => {
    const parts = [
      part("c1", 0, 2, {
        input: [user("q1")],
        output: [said("a1", 2)],
        llm_call: { ...usage(1), id: "c1" },
      }),
      part("t1", 2.5, 3, { tool: { name: "x", call_id: "k", args: "{}", result: "r" } }),
      part("c2", 4, 6, {
        input: [user("q1"), said("a1"), user("q2")],
        output: [said("a2", 6)],
        llm_call: { ...usage(2), id: "c2" },
      }),
    ];
    const forward = assemble(parts);
    expect(assemble([parts[2], parts[0], parts[1], parts[0]] as SpanPart[])).toEqual(forward);
  });

  it("keeps the server's report of a response over the client's", () => {
    const shared = { input: [user("q")], output: [said("a", 2)], response_id: "msg_1" };
    const { records, llm_calls } = assemble([
      part("client", 0, 3, { ...shared, kind: 3, llm_call: { ...usage(10), id: "client" } }),
      part("server", 1, 2, {
        ...shared,
        kind: 2,
        parent_span_id: "client",
        llm_call: { ...usage(10), id: "server" },
      }),
    ]);
    expect(roles(records)).toEqual(["meta:", "user:q", "assistant:a"]);
    expect(llm_calls.map((c) => c.id)).toEqual(["server"]);
    expect((records[2] as { llm_call?: string }).llm_call).toBe("server");
  });

  it("joins a reply logged apart to the last request before it in its scope, whatever is between", () => {
    const main = { reply_scope: "main#turn1" };
    const tool = (id: string) => ({
      tool: { name: "bash", call_id: id, args: "{}", result: "ok" },
    });
    const { records, llm_calls } = assemble([
      // Answered by a tool call alone, so the next request leaves it without a reply.
      part("r1", 0, 1, { ...main, llm_call: { ...usage(1), id: "c1" } }),
      part("t1", 2, 3, tool("t1")),
      part("r2", 4, 5, { ...main, llm_call: { ...usage(2), id: "c2" } }),
      // Another agent's request and tool call, logged before r2's reply.
      part("sub", 5, 6, { reply_scope: "sub#turn1", llm_call: { ...usage(4), id: "c3" } }),
      part("t2", 6, 6, tool("t2")),
      part("a2", 7, 7, { ...main, output: [said("done", 7)] }),
      // A second reply to an answered request, and one in a turn with no request, join nothing.
      part("a2b", 8, 8, { ...main, output: [said("again", 8)] }),
      part("a3", 9, 9, { reply_scope: "main#turn2", output: [said("later", 9)] }),
      // Logged at the same instant, and received in the other order: the request came first.
      part("a4", 11, 11, { reply_scope: "main#turn3", output: [said("tied", 11)] }),
      part("r4", 10, 11, { reply_scope: "main#turn3", llm_call: { ...usage(8), id: "c4" } }),
    ]);
    expect(llm_calls.map((c) => [c.id, c.usage?.input_tokens])).toEqual([
      ["c2", 2],
      ["c4", 8],
    ]);
    const callOf = (content: string) =>
      (records.find((r) => "content" in r && r.content === content) as { llm_call?: string })
        ?.llm_call;
    expect(["done", "again", "later", "tied"].map(callOf)).toEqual([
      "c2",
      undefined,
      undefined,
      "c4",
    ]);
  });

  it("joins a tool call under a reply scope to the last request before it, answered or not", () => {
    const main = { reply_scope: "main#turn1" };
    const tool = (id: string, scope = main) => ({
      ...scope,
      tool: { name: "bash", call_id: id, args: "{}", result: "ok" },
    });
    const { records, llm_calls } = assemble([
      // Answered by two tool calls alone.
      part("r1", 0, 1, { ...main, llm_call: { ...usage(1), id: "c1" } }),
      part("t1", 2, 3, tool("t1")),
      part("t2", 2, 3, tool("t2")),
      // Answered by a reply, then a tool call.
      part("r2", 4, 5, { ...main, llm_call: { ...usage(2), id: "c2" } }),
      part("a2", 6, 6, { ...main, output: [said("on it", 6)] }),
      part("t3", 7, 8, tool("t3")),
      // Another scope's call, and one with no scope, are no request's here.
      part("t4", 9, 9, tool("t4", { reply_scope: "sub#turn1" })),
      part("t5", 10, 10, tool("t5", {} as typeof main)),
    ]);
    expect(llm_calls.map((c) => [c.id, c.usage?.input_tokens])).toEqual([
      ["c1", 1],
      ["c2", 2],
    ]);
    const madeBy = (id: string) =>
      (
        records.find((r) => "tool_calls" in r && r.tool_calls?.[0]?.id === id) as {
          llm_call?: string;
        }
      )?.llm_call;
    expect(["t1", "t2", "t3", "t4", "t5"].map(madeBy)).toEqual([
      "c1",
      "c1",
      "c2",
      undefined,
      undefined,
    ]);
  });

  it("closes a reply scope at a turn's start: no reply after it answers a request before it", () => {
    const scope = { reply_scope: "main#" };
    const { records, llm_calls } = assemble([
      part("r1", 0, 1, { ...scope, llm_call: { ...usage(1), id: "c1" } }),
      // The next turn's prompt, whose request was not logged.
      part("p2", 2, 2, { ...scope, input: [user("next", 2)] }),
      part("a2", 4, 4, { ...scope, output: [said("lost", 4)] }),
      // A prompt and its request logged at one instant: the prompt came first.
      part("r3", 5, 6, { ...scope, llm_call: { ...usage(3), id: "c3" } }),
      part("p3", 6, 6, { ...scope, input: [user("third", 6)] }),
      part("a3", 7, 7, { ...scope, output: [said("found", 7)] }),
    ]);
    expect(llm_calls.map((c) => c.id)).toEqual(["c3"]);
    const callOf = (content: string) =>
      (records.find((r) => "content" in r && r.content === content) as { llm_call?: string })
        ?.llm_call;
    expect(["lost", "found"].map(callOf)).toEqual([undefined, "c3"]);
  });

  it("keeps a history per thread", () => {
    const { records } = assemble([
      part("a", 0, 1, { thread: "one", input: [user("go")], output: [said("ok1", 1)] }),
      part("b", 2, 3, { thread: "two", input: [user("go")], output: [said("ok2", 3)] }),
    ]);
    expect(roles(records)).toEqual([
      "meta:",
      "user:go",
      "assistant:ok1",
      "user:go",
      "assistant:ok2",
    ]);
  });

  it("keeps each prompt an event logs, though one repeats the last one's words", () => {
    const { records } = assemble([
      part("p1", 0, 0, { input: [user("continue", 0)], input_event: "user_prompt" }),
      part("tool", 1, 2, { tool: { name: "bash", call_id: "c1", args: "{}", result: "ok" } }),
      part("p2", 3, 3, { input: [user("continue", 3)], input_event: "user_prompt" }),
      part("reply", 4, 4, { output: [said("done", 4)] }),
    ]);
    expect(roles(records.slice(1))).toEqual([
      "user:continue",
      "assistant:c1",
      "tool:ok",
      "user:continue",
      "assistant:done",
    ]);
  });

  it("still takes an event's prompt for the one another kind of report gave", () => {
    const { records } = assemble([
      part("interaction", 0, 5, { input: [user("run the tests", 0)], input_event: "interaction" }),
      part("event", 0, 0, { input: [user("run the tests", 0)], input_event: "user_prompt" }),
      part("chat", 1, 2, { input: [user("run the tests", 0)] }),
    ]);
    expect(roles(records.slice(1))).toEqual(["user:run the tests"]);
  });

  it("writes a tool span's call only when no message holds it", () => {
    const { records } = assemble([
      part("turn", 0, 10, { output: [call("held"), result("held", "from message")] }),
      part("held-span", 1, 3, {
        tool: { name: "bash", call_id: "held", args: "{}", result: "x", ok: false },
      }),
      part("client-tool", 4, 5, {
        tool: { name: "lookup", call_id: "own", args: '{"q":1}', result: "found" },
      }),
      part("empty-tool", 6, 7, { content: false, tool: { name: "bash" } }),
    ]);
    expect(records.slice(1)).toEqual([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "own", name: "lookup", args: '{"q":1}' }],
        timestamp: at(4),
      },
      { role: "tool", tool_call_id: "own", content: "found", duration_ms: 1000, timestamp: at(5) },
      call("held"),
      { ...result("held", "from message"), duration_ms: 2000, ok: false },
    ]);
  });

  it("keeps a cut call's mark when a turn's calls stand as one", () => {
    const { llm_calls } = assemble([
      part("turn", 0, 10, { input: [user("q")], output: [said("a", 10)] }),
      part("m1", 1, 2, { content: false, parent_span_id: "turn", llm_call: { id: "m1" } }),
      part("m2", 3, 4, {
        content: false,
        parent_span_id: "turn",
        llm_call: { id: "m2", truncated: true },
      }),
    ]);
    expect(llm_calls.map((c) => [c.id, c.truncated])).toEqual([["m1", true]]);
  });

  it("counts a request's usage once, and names a turn's records by its model requests", () => {
    const { records, llm_calls } = assemble([
      part("create", 0, 5, {
        input: [user("q")],
        output: [said("a", 5)],
        llm_call: { ...usage(100), id: "create" },
      }),
      part("inner", 1, 4, {
        content: false,
        parent_span_id: "create",
        llm_call: { ...usage(100), id: "inner" },
      }),
      part("turn", 10, 20, {
        trace_id: "t2",
        input: [user("next")],
        output: [
          said("one", 20),
          { role: "reasoning", content: "hm", timestamp: at(20) },
          said("two", 20),
        ],
      }),
      part("m1", 11, 12, {
        trace_id: "t2",
        content: false,
        parent_span_id: "turn",
        llm_call: { ...usage(1), id: "m1" },
      }),
      part("m2", 13, 14, {
        trace_id: "t2",
        content: false,
        parent_span_id: "turn",
        llm_call: { ...usage(2), id: "m2" },
      }),
      part("m3", 15, 16, {
        trace_id: "t2",
        content: false,
        parent_span_id: "turn",
        llm_call: { id: "m3", usage: { input_tokens: 3 }, ended_at: at(16) },
      }),
      // A turn on another thread, nested in the first: its model request is its own.
      part("sub", 17, 19, {
        trace_id: "t2",
        thread: "side",
        parent_span_id: "turn",
        input: [user("side q")],
        output: [said("side a", 19)],
      }),
      part("m4", 17.5, 18, {
        trace_id: "t2",
        content: false,
        parent_span_id: "sub",
        llm_call: { ...usage(4), id: "m4" },
      }),
    ]);
    const refs = records.map((r) => (r as { llm_call?: string }).llm_call ?? "-");
    expect(roles(records)).toEqual([
      "meta:",
      "user:q",
      "assistant:a",
      "user:next",
      "user:side q",
      "assistant:side a",
      "assistant:one",
      "reasoning:hm",
      "assistant:two",
    ]);
    expect(refs).toEqual(["-", "-", "create", "-", "-", "m4", "m1", "m2", "m2"]);
    // inner is the same request as create; m3 is counted into m2 (more requests than records).
    expect(llm_calls.map((c) => [c.id, c.usage?.input_tokens])).toEqual([
      ["create", 100],
      ["m4", 4],
      ["m1", 1],
      ["m2", 5],
    ]);
    expect(llm_calls.find((c) => c.id === "m2")?.ended_at).toBe(at(16));
  });

  it("survives parent chains that loop", () => {
    const { records, llm_calls } = assemble([
      part("a", 0, 5, { parent_span_id: "b", input: [user("q")], output: [said("x", 5)] }),
      part("b", 1, 4, { parent_span_id: "a", content: false, llm_call: { ...usage(1), id: "b" } }),
      part("c", 2, 3, { parent_span_id: "c", content: false, llm_call: { ...usage(2), id: "c" } }),
    ]);
    expect(records.map((r) => r.role)).toEqual(["meta", "user", "assistant"]);
    expect(llm_calls.map((c) => c.id)).toEqual(["b"]);
  });

  it("makes LLM call ids unique across traces", () => {
    const { llm_calls, records } = assemble([
      part("same", 0, 1, {
        trace_id: "a",
        input: [user("1")],
        output: [said("x", 1)],
        llm_call: { ...usage(1), id: "same" },
      }),
      part("same", 2, 3, {
        trace_id: "b",
        input: [user("2")],
        output: [said("y", 3)],
        llm_call: { ...usage(2), id: "same" },
      }),
    ]);
    expect(llm_calls.map((c) => c.id)).toEqual(["same", "b-same"]);
    expect(records.map((r) => (r as { llm_call?: string }).llm_call).filter(Boolean)).toEqual([
      "same",
      "b-same",
    ]);
  });

  it("starts with a meta record naming the format and what the parts say of the session", () => {
    const { records } = assemble([
      part("a", 0, 1, { meta: { model: "m1" } }),
      part("b", 2, 3, { meta: { model: "m2", cwd: "/repo", agent_version: "1.2" } }),
    ]);
    expect(records).toEqual([
      { role: "meta", source: "otlp-genai", model: "m1", cwd: "/repo", agent_version: "1.2" },
    ]);
  });

  it("writes a tool's result after the reply that named the call, even when the tool ended first", () => {
    const reply = part("r", 4, 6, {
      output: [
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "k", name: "bash", args: "{}" }],
          timestamp: at(6),
        },
      ],
    });
    const tool = part("x", 1, 5, {
      content: true,
      tool: { name: "bash", call_id: "k", result: "ok" },
    });
    const { records } = assemble([tool, reply]);
    expect(roles(records)).toEqual(["meta:", "assistant:k", "tool:ok"]);
    const late = part("y", 1, 9, {
      content: true,
      tool: { name: "bash", call_id: "k", result: "ok" },
    });
    expect(roles(assemble([late, reply]).records)).toEqual(["meta:", "assistant:k", "tool:ok"]);
  });

  it("does not merge tool reports that reuse a call id at different times", () => {
    const first = part("a", 1, 2, { tool: { name: "bash", call_id: "call_0", result: "one" } });
    const later = part("b", 5, 6, { tool: { name: "bash", call_id: "call_0", result: "three" } });
    const tools = assemble([first, later]).records.filter((r) => r.role === "tool");
    expect(tools[0]).toMatchObject({ content: "one" });
  });

  it("merges two reports of one tool call into the span others hang under", () => {
    const event = part("e", 1, 3, { tool: { name: "bash", call_id: "k", result: "ok" } });
    const span = part("s", 2, 3, { tool: { name: "bash", call_id: "k", args: '{"c":1}' } });
    const child = part("c", 2, 3, { parent_span_id: "s", content: false });
    const { records } = assemble([event, span, child]);
    expect(roles(records)).toEqual(["meta:", "assistant:k", "tool:ok"]);
    expect(records[1]).toMatchObject({ tool_calls: [{ id: "k", args: '{"c":1}' }] });
  });
});
