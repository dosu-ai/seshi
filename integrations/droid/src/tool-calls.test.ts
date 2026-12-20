import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalized, onlyMarkers, toolDetail, withoutToolDetail } from "@seshi/formats/testing";
import { TOOL_CALL_MARKER } from "@seshi/kit";
import { describe, expect, it } from "vitest";
import { DROID_CAPTURE } from "./capture";
import { DROID_FORMAT } from "./index";
import { redactDroidToolCalls } from "./tool-calls";

const recorded = readFileSync(
  join(import.meta.dirname, "..", "testdata", "transcripts", "droid-session.droid.jsonl"),
  "utf8",
);

const line = (n: number, message: Record<string, unknown>) => ({
  type: "message",
  id: `m${n}`,
  parentId: n > 1 ? `m${n - 1}` : undefined,
  timestamp: `2026-12-08T20:00:${String(n).padStart(2, "0")}.000Z`,
  message,
  seq: n,
});

/** A session with tool content (`LEAK`) wherever Droid keeps it, and what was said (`KEPT`). */
const rows: Record<string, unknown>[] = [
  { type: "session_start", id: "s1", title: "KEPT why is auth slow?", version: 2, cwd: "/repo" },
  line(1, {
    role: "user",
    content: [],
    visibility: "user_only",
    hookEventName: "SessionStart",
    hookCommands: [{ command: "LEAK hook", timeout: 30 }],
    hookResults: [{ exitCode: 0, stdout: "LEAK context", stderr: "" }],
  }),
  line(2, {
    role: "user",
    content: [
      { type: "text", text: "<system-reminder>\n% git status\nLEAK main\n</system-reminder>" },
    ],
    visibility: "llm_only",
  }),
  line(3, {
    role: "user",
    content: [{ type: "text", text: "KEPT why is auth slow?" }],
    interactionMode: "auto",
  }),
  line(4, {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "KEPT check the db", signature: "sig" },
      { type: "text", text: "KEPT looking" },
      {
        type: "tool_use",
        id: "call_1",
        name: "Execute",
        input: { command: "LEAK psql", timeout: 30 },
      },
    ],
    modelId: "claude-opus-5-5",
  }),
  line(5, {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "call_1", is_error: true, content: "LEAK timeout" },
    ],
  }),
  line(7, { role: "tool", content: [{ type: "text", text: "LEAK tool output" }] }),
  line(9, {
    role: "user",
    content: [{ type: "text", text: "LEAK hook error" }],
    systemNotice: true,
  }),
  line(8, { role: "system", content: "LEAK system text" }),
  { type: "agent_turn_outcome", turnId: "t1", reason: "completed", resultKind: "text" },
  { type: "todo_state", todos: [{ content: "LEAK todo" }] },
  line(6, {
    role: "assistant",
    content: [{ type: "text", text: "KEPT done" }],
    modelId: "claude-opus-5-5",
  }),
];
const log = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;

describe("Droid's tool-call redaction (capture.redact_tool_calls)", () => {
  const out = redactDroidToolCalls(log);
  const parsed = out
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

  it("is the capture agent's pass", () => {
    expect(DROID_CAPTURE.redactToolCalls).toBe(redactDroidToolCalls);
  });

  it("replaces every string of every tool call and result, and of Droid's own text", () => {
    expect(out).not.toContain("LEAK");
    for (const kept of log.match(/KEPT[^"\\]*/g) ?? []) expect(out).toContain(kept);
    expect(parsed[0]).toEqual(rows[0]);
    expect(parsed[3]).toEqual(rows[3]);
  });

  it("keeps each call's name and id, their order, and whether each failed", () => {
    expect(parsed[4].message.content[2]).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "Execute",
      input: { command: TOOL_CALL_MARKER, timeout: 30 },
    });
    expect(parsed[5].message.content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "call_1",
      is_error: true,
      content: TOOL_CALL_MARKER,
    });
    // A hook's run keeps which hook ran, not what it printed.
    expect(parsed[1].message).toMatchObject({
      hookEventName: "SessionStart",
      hookResults: TOOL_CALL_MARKER,
    });
  });

  it("keeps one line per line, so a log redacts as its chunks do", () => {
    const lines = log.split("\n");
    const chunks = [lines.slice(0, 4), lines.slice(4)].map((l) => l.join("\n"));
    expect(chunks.map(redactDroidToolCalls).join("\n")).toBe(out);
    expect(redactDroidToolCalls(out)).toBe(out);
  });

  it("normalizes to the same conversation, with only the tools' detail gone", () => {
    const before = normalized(DROID_FORMAT, recorded);
    const after = normalized(DROID_FORMAT, redactDroidToolCalls(recorded));
    const said = (records: typeof before) =>
      withoutToolDetail(records).filter((r) => !("synthetic" in r));
    expect(said(after)).toEqual(said(before));
    expect(toolDetail(before).length).toBeGreaterThan(0);
    expect(onlyMarkers(toolDetail(after))).toBe(true);
    expect(JSON.stringify(normalized(DROID_FORMAT, out))).not.toContain("LEAK");
  });
});
