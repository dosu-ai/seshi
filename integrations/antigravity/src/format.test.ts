import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { NormalizedRecord, NormalizedTranscript } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_FORMAT, antigravityChunk, normalizeAntigravity } from "./index";

const LOG = readFileSync(
  join(import.meta.dirname, "../testdata/transcripts/agy-session.antigravity.jsonl"),
  "utf8",
);
const LINES = LOG.trimEnd().split("\n");
/** The id of the fixture's subagent call: its conversation, named by its start and its report. */
const CHILD = "subagent-7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";

const normalize = (transcript: string, chunk?: { offset: number; session_id: string }) =>
  ANTIGRAVITY_FORMAT.normalize(transcript, chunk) as NormalizedTranscript;
const text = (r: NormalizedRecord) => ("content" in r ? r.content : undefined);
const of = (role: string, records: NormalizedRecord[]) =>
  records.filter((r) => r.role === role).map(text);

describe("Antigravity's step log", () => {
  const { records, llm_calls } = normalize(LOG);

  it("reads the person's prompts from <USER_REQUEST>, without agy's own blocks", () => {
    expect(of("user", records)).toEqual([
      "Why does the leap-year test fail?",
      "Fix it, run the test, and have a subagent check the other helpers.",
    ]);
  });

  it("pairs each tool call with the step that answers it, parallel calls included", () => {
    const calls = records.flatMap((r) => ("tool_calls" in r ? r.tool_calls : []));
    expect(calls.map((c) => [c.id, c.name])).toEqual([
      ["step-2", "read_file"],
      ["step-7", "edit_file"],
      ["step-9", "run_command"],
      [CHILD, "invoke_subagent"],
    ]);
    const results = records.filter((r) => r.role === "tool");
    // The subagent's report comes back to the call that started it, after its start.
    expect(results.map((r) => ("tool_call_id" in r ? r.tool_call_id : ""))).toEqual([
      ...calls.map((c) => c.id),
      CHILD,
    ]);
  });

  it("decodes arguments written as JSON text, and drops the timing lines from results", () => {
    const [read] = records.flatMap((r) => ("tool_calls" in r ? r.tool_calls : []));
    expect(JSON.parse(read?.args ?? "")).toEqual({ Path: "/work/app/dates.py" });
    expect(text(records.find((r) => r.role === "tool") as NormalizedRecord)).toBe(
      "Showing lines 1-2 of 2\n1: def is_leap(year):\n2:     return year % 4 == 0",
    );
  });

  it("names each model turn's tokens as an LLM call, and keeps agy's messages as system", () => {
    expect(llm_calls?.[0]).toMatchObject({
      id: "call-1",
      model: "gemini-verify",
      usage: { input_tokens: 9800, output_tokens: 90, cache_read_input_tokens: 0 },
    });
    expect(records[0]).toMatchObject({
      role: "meta",
      source: "antigravity",
      model: "gemini-verify",
    });
    expect(of("system", records)).toHaveLength(1);
  });

  it("takes a subagent's report as what the call that started it came back with", () => {
    const report = records.find(
      (r) => r.role === "tool" && (text(r) as string).includes("years_between divides"),
    );
    // Step 10 said which subagent the call at step 8 started.
    expect(report).toMatchObject({ role: "tool", tool_call_id: CHILD });
    // Alone, in a piece without the start: the same call's, by the subagent's conversation.
    const alone = normalize(`${LINES.find((l) => l.includes("sender="))}\n`, {
      offset: 999,
      session_id: "s",
    }).records;
    expect(alone).toMatchObject([{ role: "tool", tool_call_id: CHILD }]);
  });

  it("marks a step failed only when it failed, not while it still runs", () => {
    const at = (status: string) =>
      normalizeAntigravity(
        JSON.stringify({ step_index: 4, source: "MODEL", type: "GENERIC", status, content: "x" }),
        { partial: true },
      ).records[0];
    expect(at("RUNNING")).not.toHaveProperty("ok");
    expect(at("DONE")).not.toHaveProperty("ok");
    expect(at("ERROR")).toMatchObject({ ok: false });
    expect(at("CANCELED")).toMatchObject({ ok: false });
  });

  it("takes a subagent's opening instruction, sent by its parent, as its synthetic user turn", () => {
    const instruction =
      "<SYSTEM_MESSAGE>\n[Message] timestamp=t0 sender=44a90ab8-1027-4e06-87ad-da49ff6d3da7 priority=MESSAGE_PRIORITY_HIGH content=List the helpers.\n</SYSTEM_MESSAGE>";
    const sub = [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "t0",
        content: instruction,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "t1",
        content: "Two helpers.",
      },
    ];
    const out = normalizeAntigravity(sub.map((s) => JSON.stringify(s)).join("\n"));
    expect(out.records[1]).toMatchObject({ role: "user", content: instruction, synthetic: true });
    // A notice from agy opening a log stays a system message.
    const notice = { ...sub[0], content: "[Message] sender=system content=Restarted." };
    const opened = normalizeAntigravity(JSON.stringify(notice), { partial: true });
    expect(opened.records[0]).toMatchObject({ role: "system" });
  });

  it("is cut for upload only where it normalizes chunk by chunk as it does whole", () => {
    const row = (step: number, type: string, more: object = {}) =>
      JSON.stringify({ step_index: step, source: "MODEL", type, status: "DONE", ...more });
    const request = row(0, "USER_INPUT", {
      source: "USER_EXPLICIT",
      content: "<USER_REQUEST>\nGo\n</USER_REQUEST>",
    });
    const call = (name: string) => ({ name, args: { Path: `"/${name}"` } });
    const notice = (step: number) =>
      row(step, "SYSTEM_MESSAGE", { source: "SYSTEM", content: "Allowed." });
    // A turn's calls answered past an approval; and past notices between the answers.
    const approved = [
      request,
      row(1, "PLANNER_RESPONSE", { tool_calls: [call("a"), call("b")] }),
      notice(2),
      row(3, "GENERIC", { content: "a" }),
      row(4, "GENERIC", { content: "b" }),
      row(5, "PLANNER_RESPONSE", { content: "Done." }),
    ];
    const between = [
      request,
      row(1, "PLANNER_RESPONSE", { tool_calls: [call("a"), call("b"), call("c")] }),
      row(2, "GENERIC", { content: "a" }),
      notice(3),
      row(4, "GENERIC", { content: "b" }),
      notice(5),
      row(6, "GENERIC", { content: "c" }),
      row(7, "PLANNER_RESPONSE", { tool_calls: [call("d")] }),
      notice(8),
      row(9, "GENERIC", { content: "d" }),
      row(10, "PLANNER_RESPONSE", { content: "Done." }),
    ];
    // And the recorded session: a subagent's report, many steps after the call that started it.
    // A turn cut short before all its calls were answered, then a subagent started later.
    const launch = `Created the following subagent: {"conversationId": "${CHILD.slice("subagent-".length)}"}`;
    const interrupted = [
      request,
      row(1, "PLANNER_RESPONSE", { tool_calls: [call("a"), call("b"), call("c"), call("d")] }),
      row(2, "GENERIC", { content: "a" }),
      row(3, "USER_INPUT", {
        source: "USER_EXPLICIT",
        content: "<USER_REQUEST>\nStop\n</USER_REQUEST>",
      }),
      row(4, "PLANNER_RESPONSE", { tool_calls: [call("invoke_subagent")] }),
      row(5, "GENERIC", { content: launch }),
      row(6, "PLANNER_RESPONSE", { content: "Done." }),
    ];
    const ids = normalize(`${interrupted.join("\n")}\n`, { offset: 0, session_id: "s" })
      .records.flatMap((r) => ("tool_calls" in r ? r.tool_calls : []))
      .map((c) => c.id);
    expect(ids).toEqual([
      "step-2",
      "step-1-unanswered-1",
      "step-1-unanswered-2",
      "step-1-unanswered-3",
      CHILD,
    ]);
    // Asked for the first place it may be cut: past the first batch's answers, not the last.
    const piece = between.slice(1);
    expect(antigravityChunk(`${piece.join("\n")}\n`, true)).toBe(
      `${piece.slice(0, 6).join("\n")}\n`,
    );
    for (const lines of [approved, between, interrupted, LINES]) {
      const log = `${lines.join("\n")}\n`;
      const whole = normalize(log, { offset: 0, session_id: "s" }).records;
      for (let k = 1; k < lines.length; k++) {
        // What an upload takes of the log when it is `k` lines long; then the rest of it.
        const first = antigravityChunk(`${lines.slice(0, k).join("\n")}\n`);
        const rest = log.slice(first.length);
        expect(
          [
            ...(first ? normalize(first, { offset: 0, session_id: "s" }).records : []),
            ...normalize(rest, { offset: first.length, session_id: "s" }).records,
          ],
          `${k} lines`,
        ).toEqual(whole);
      }
    }
  });

  it("pairs a call with its result past a step that comes between them", () => {
    const row = (step: number, type: string, more: object = {}) =>
      JSON.stringify({ step_index: step, source: "MODEL", type, status: "DONE", ...more });
    const log = [
      row(0, "USER_INPUT", {
        source: "USER_EXPLICIT",
        content: "<USER_REQUEST>\nGo\n</USER_REQUEST>",
      }),
      row(1, "PLANNER_RESPONSE", {
        tool_calls: [
          { name: "read_file", args: { Path: '"/a"' } },
          { name: "run_command", args: { CommandLine: '"ls"' } },
        ],
      }),
      row(2, "SYSTEM_MESSAGE", { source: "SYSTEM", content: "Mode changed." }),
      row(3, "GENERIC", { content: "contents of a" }),
      row(4, "GENERIC", { content: "listing" }),
      row(5, "PLANNER_RESPONSE", { content: "Done." }),
    ].join("\n");
    const out = normalizeAntigravity(log).records;
    const calls = out.flatMap((r) => ("tool_calls" in r ? r.tool_calls : []));
    expect(calls.map((c) => [c.name, c.id])).toEqual([
      ["read_file", "step-3"],
      ["run_command", "step-4"],
    ]);
    expect(out.filter((r) => r.role === "tool").map((r) => [r.tool_call_id, text(r)])).toEqual([
      ["step-3", "contents of a"],
      ["step-4", "listing"],
    ]);
  });

  it("marks a step that did not finish as failed, and refuses a log with no turn yet", () => {
    const failed = {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "ERROR",
      created_at: "t",
      content: "boom",
    };
    expect(normalizeAntigravity(JSON.stringify(failed), { partial: true }).records).toEqual([
      { role: "tool", tool_call_id: "step-2", content: "boom", ok: false, timestamp: "t" },
    ]);
    expect(() => normalizeAntigravity(LINES[0] as string)).toThrow("no answer yet");
  });
});
