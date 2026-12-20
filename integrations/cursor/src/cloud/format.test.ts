import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CURSOR_CLOUD_FORMAT } from ".";
import {
  CUT_BY_CURSOR,
  type CursorRunLine,
  eventTime,
  MISSING_PROMPT,
  normalizeCursorCloud,
  normalizeCursorCloudTranscript,
  resultText,
  runCall,
} from "./format";

const FIXTURES = join(import.meta.dirname, "..", "..", "testdata", "cloud");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

describe("cursor-cloud-api", () => {
  it("reads a run and its follow-up into one session", () => {
    const records = normalizeCursorCloud(fixture("followup.jsonl"));
    expect(records[0]).toEqual({
      role: "meta",
      source: "cursor-cloud-api",
      git_branch: "cursor/demo-ok-1a2b",
    });
    const roles = records.slice(1).map((r) => r.role);
    expect(roles).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    const [, user, call, result, reply, followup] = records;
    expect(user).toMatchObject({ role: "user", timestamp: "2026-11-18T02:17:30.040Z" });
    expect((user as { content: string }).content).toContain("echo hello-demo");
    expect(call).toMatchObject({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "toolu_demo_00b1", name: "run_terminal_cmd" }],
    });
    const args = JSON.parse((call as { tool_calls: { args: string }[] }).tool_calls[0]?.args ?? "");
    expect(args).toMatchObject({ command: "echo hello-demo", timeout: 600000 });
    for (const noise of ["toolCallId", "conversationId", "requestId", "parsingResult"]) {
      expect(args).not.toHaveProperty(noise);
    }
    expect(result).toMatchObject({
      role: "tool",
      tool_call_id: "toolu_demo_00b1",
      content: "hello-demo\n",
      ok: true,
    });
    expect(reply).toMatchObject({ role: "assistant", content: "done." });
    expect((followup as { content: string }).content).toMatch(/^This is a follow-up\./);
    expect(records.at(-1)).toMatchObject({ role: "assistant", content: "followup done." });
  });

  it("normalizes chunk by chunk to the whole log's records", () => {
    const log = fixture("followup.jsonl");
    const [first, second] = log.split("\n");
    const whole = normalizeCursorCloud(log).slice(1);
    const chunks = [
      ...normalizeCursorCloud(`${first}\n`, { partial: true }),
      ...normalizeCursorCloud(`${second}\n`, { partial: true }),
    ];
    expect(chunks).toEqual(whole);
    const offset = Buffer.byteLength(`${first}\n`);
    expect(CURSOR_CLOUD_FORMAT.normalize(`${second}\n`, { offset, session_id: "x" })).toEqual(
      normalizeCursorCloudTranscript(`${second}\n`, { partial: true }),
    );
    const calls = (text: string) =>
      normalizeCursorCloudTranscript(text, { partial: true }).llm_calls ?? [];
    expect([...calls(`${first}\n`), ...calls(`${second}\n`)]).toEqual(
      normalizeCursorCloudTranscript(log).llm_calls,
    );
  });

  it("makes a run's usage an LLM call, with Cursor's cost, that the run's records name", () => {
    const { records, llm_calls } = normalizeCursorCloudTranscript(fixture("followup.jsonl"));
    const run = "run-00000000-0000-4000-8000-0000000000b1";
    expect(llm_calls).toEqual([
      {
        id: run,
        started_at: "2026-11-18T02:17:30.000Z",
        duration_ms: 13000,
        usage: {
          input_tokens: 6,
          output_tokens: 87,
          cache_read_input_tokens: 66587,
          cache_creation_input_tokens: 66739,
          total_tokens: 133419,
        },
        cost_usd: 0.3487764,
      },
    ]);
    const named = records.map((r) => (r as { llm_call?: string }).llm_call);
    // The first run's assistant records (its tool call and its reply) name it; its user message
    // and tool result do not, and the follow-up run, which has no usage, names nothing.
    expect(named.slice(1)).toEqual([undefined, run, undefined, run, ...Array(4).fill(undefined)]);
  });

  it("makes no call for a run Cursor recorded no usage for", () => {
    const line: CursorRunLine = {
      type: "cursor_cloud_run",
      agent_id: "bc-1",
      run_id: "run-1",
      run: { createdAt: "2026-11-18T02:17:30.000Z" },
      events: [],
    };
    expect(runCall(line)).toBeUndefined();
    const zeros = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(runCall({ ...line, usage: { id: "run-1", usage: zeros } })).toBeUndefined();
    // Tokens without a cost are still a call, priced (or not) from its tokens.
    expect(
      runCall({ ...line, usage: { id: "run-1", usage: { inputTokens: 10, outputTokens: 20 } } }),
    ).toEqual({
      id: "run-1",
      started_at: "2026-11-18T02:17:30.000Z",
      usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
    });
  });

  it("marks a call that failed, as a cancelled run's shell call does", () => {
    const records = normalizeCursorCloud(fixture("cancelled.jsonl"));
    const result = records.find((r) => r.role === "tool");
    expect(result).toMatchObject({ ok: false });
    expect((result as { content: string }).content).toContain("spawnError");
  });

  it("keeps every tool's result, in the shapes Cursor sends them", () => {
    const records = normalizeCursorCloud(fixture("tools.jsonl"));
    const results = new Map(
      records
        .filter((r) => r.role === "tool")
        .map((r) => [
          (r as { tool_call_id: string }).tool_call_id,
          r as { content: string; ok: boolean },
        ]),
    );
    expect(records.find((r) => r.role === "reasoning")).toMatchObject({
      content: "I'll read the README first.",
    });
    expect(JSON.parse(results.get("toolu_read")?.content ?? "")).toMatchObject({
      contentBlobId: "blob-1",
    });
    expect(results.get("toolu_grep")?.content).toContain("./app/main.py");
    expect(results.get("toolu_edit")?.content).toContain("diffString");
    expect(results.get("toolu_seq")?.content).toMatch(/^\[\.\.\. earlier output omitted/);
    expect(results.get("toolu_seq")?.content).toMatch(/8000\n$/);
    expect(results.get("toolu_fail")).toMatchObject({ ok: false });
    expect(results.get("toolu_fail")?.content).toContain("boom");
    expect(results.get("toolu_task")?.content).toMatch(/\[truncated by Cursor\]$/);
    const seq = records.find(
      (r) =>
        r.role === "assistant" &&
        (r as { tool_calls?: { id: string }[] }).tool_calls?.[0]?.id === "toolu_seq",
    ) as { tool_calls: { args: string }[] };
    expect(JSON.parse(seq.tool_calls[0]?.args ?? "")).toEqual({
      command: "seq 1 8000",
      timeout: 600000,
    });
    expect(records.at(-1)).toMatchObject({ role: "assistant", content: "All done." });
  });

  it("gives a run without a user message a placeholder turn", () => {
    const line = JSON.parse(fixture("cancelled.jsonl").split("\n")[0] as string);
    line.events = line.events.filter(
      (e: { data: { type?: string } }) => e.data.type !== "user-message-appended",
    );
    const records = normalizeCursorCloud(`${JSON.stringify(line)}\n`);
    expect(records[1]).toEqual({
      role: "user",
      content: MISSING_PROMPT,
      timestamp: "2026-11-18T02:18:50.000Z",
      synthetic: true,
    });
  });

  it("dates records from their events' ids", () => {
    expect(eventTime({ id: "1795000000000-0", event: "x", data: {} })).toBe(
      "2026-11-18T11:06:40.000Z",
    );
    expect(eventTime({ event: "x", data: {} })).toBeUndefined();
  });

  it("reads a result's text", () => {
    expect(resultText({ success: { stdout: "a", stderr: "b" } }, false)).toEqual({
      content: "a\nb",
      ok: true,
    });
    expect(resultText({ success: { interleavedOutput: "x", stdout: "y" } }, false)).toEqual({
      content: "x",
      ok: true,
    });
    expect(resultText({ error: "no" }, false)).toEqual({ content: '{"error":"no"}', ok: false });
  });

  it("marks the arguments or result Cursor cut, as its truncated object names them", () => {
    const t = 1795000000000;
    const line = {
      type: "cursor_cloud_run",
      agent_id: "bc-1",
      run_id: "run-1",
      run: { id: "run-1", status: "FINISHED", createdAt: new Date(t).toISOString() },
      events: [
        {
          id: `${t}-0`,
          event: "interaction_update",
          data: { type: "user-message-appended", userMessage: { text: "go" } },
        },
        ...[
          // Cursor leaves out the field it cut.
          {
            callId: "big-out",
            name: "shell",
            args: { command: "cat log" },
            truncated: { result: true },
          },
          {
            callId: "big-in",
            name: "edit_file",
            result: { success: {} },
            truncated: { args: true },
          },
          {
            callId: "kept",
            name: "shell",
            args: { command: "ls" },
            result: { success: { stdout: "a\n" } },
            truncated: {},
          },
        ].flatMap((call, i) => [
          { id: `${t + 1 + i}-0`, event: "tool_call", data: { ...call, status: "running" } },
          { id: `${t + 1 + i}-1`, event: "tool_call", data: { ...call, status: "completed" } },
        ]),
        { id: `${t + 9}-0`, event: "result", data: { runId: "run-1", status: "FINISHED" } },
      ],
    };
    const records = normalizeCursorCloud(`${JSON.stringify(line)}\n`);
    const args = new Map<string, string>();
    const results = new Map<string, { content: string; ok: boolean }>();
    for (const r of records as unknown as Record<string, unknown>[]) {
      for (const call of (r.tool_calls as { id: string; args: string }[] | undefined) ?? []) {
        args.set(call.id, call.args);
      }
      if (r.role === "tool") results.set(r.tool_call_id as string, r as never);
    }
    expect(args.get("big-out")).toBe('{"command":"cat log"}');
    expect(results.get("big-out")?.content).toBe(CUT_BY_CURSOR);
    expect(args.get("big-in")).toBe(CUT_BY_CURSOR);
    expect(results.get("big-in")?.content).toBe("{}");
    expect(args.get("kept")).toBe('{"command":"ls"}');
    expect(results.get("kept")?.content).toBe("a\n");
  });

  it("reads a cut result's marker after what Cursor kept of it", () => {
    expect(resultText({ success: { stdout: "tail" } }, { result: true }).content).toBe(
      `tail\n${CUT_BY_CURSOR}`,
    );
    expect(resultText(undefined, { args: true })).toEqual({ content: "", ok: true });
    expect(resultText({ success: "x" }, true).content).toBe(`x\n${CUT_BY_CURSOR}`);
  });

  it("refuses a line that is not a run, and an empty conversation", () => {
    expect(() => normalizeCursorCloud('{"role":"user"}\n')).toThrow(
      expect.objectContaining({ code: "invalid_input" }),
    );
    const empty = JSON.stringify({
      type: "cursor_cloud_run",
      agent_id: "bc-1",
      run_id: "run-1",
      run: {},
      events: [],
    });
    expect(() => normalizeCursorCloud(`${empty}\n`)).toThrow(
      expect.objectContaining({ code: "missing_user_records" }),
    );
    expect(normalizeCursorCloud(`${empty}\n`, { partial: true })).toEqual([]);
  });

  it("is detected from a run line", () => {
    const row = JSON.parse(fixture("cancelled.jsonl").split("\n")[0] as string);
    expect(CURSOR_CLOUD_FORMAT.detect?.record?.(row)).toBe(true);
    expect(CURSOR_CLOUD_FORMAT.detect?.record?.({ role: "user", message: {} })).toBe(false);
  });
});
