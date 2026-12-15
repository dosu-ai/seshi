import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asTranscript } from "@seshi/formats";
import type { NormalizedRecord } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { GROK_FORMAT } from "./index";

const SESSION = "01a00000-0000-7000-8000-000000000001";
const read = (name: string) =>
  readFileSync(join(import.meta.dirname, `../testdata/transcripts/${name}.grok.jsonl`), "utf8");
// Recorded from grok 1.0.112 against a stand-in model: a shell command, a read, a failing
// command and a background subagent, then a second turn.
const LOG = read("grok-session");
const LINES = LOG.trimEnd().split("\n");

const records = (transcript: string, chunk?: { offset: number; session_id: string }) =>
  asTranscript(GROK_FORMAT.normalize(transcript, chunk)).records;
const text = (r: NormalizedRecord) => ("content" in r ? r.content : undefined);

describe("grok's log", () => {
  const all = records(LOG);

  it("is the conversation: prompts, tool calls with their results, reasoning and replies", () => {
    expect(all[0]).toMatchObject({ role: "meta", source: "grok" });
    expect(all.slice(1).map((r) => r.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "reasoning",
      "assistant",
      "user",
      "reasoning",
      "assistant",
      "user",
      "reasoning",
      "assistant",
    ]);
    const prompts = all.filter((r) => r.role === "user" && !("synthetic" in r)).map(text);
    expect(prompts).toEqual([
      "RUNCMD READ FAILCMD SPAWN THINK Where is the login handler? AKIAIOSFODNN7EXAMPLE is in my env",
      "Thanks. THINK Anything else?",
    ]);
  });

  it("names each call's tool and input, and marks a command that exited non-zero failed", () => {
    const calls = all.flatMap((r) => ("tool_calls" in r ? (r.tool_calls ?? []) : []));
    expect(calls.map((c) => c.name)).toEqual([
      "run_terminal_command",
      "run_terminal_command",
      "read_file",
      "spawn_subagent",
    ]);
    expect(JSON.parse(calls[2]?.args ?? "{}")).toEqual({ target_file: "login.ts" });
    const results = all.filter((r) => r.role === "tool");
    expect(results.map((r) => ("ok" in r ? r.ok : undefined))).toEqual([
      false,
      undefined,
      undefined,
      undefined,
    ]);
    expect(text(results[0] as NormalizedRecord)).toBe(
      "cat: missing.txt: No such file or directory\n",
    );
  });

  it("labels grok's own notes to the model, given as the user's", () => {
    const added = all.filter((r) => r.role === "user" && "synthetic" in r);
    expect(added.map((r) => String(text(r)).split("\n")[0])).toEqual(["<system-reminder>"]);
  });

  it("reads nothing from a hook's run, a tool still running or a turn's end", () => {
    const kinds = LINES.map((line) => JSON.parse(line).params.update.sessionUpdate);
    expect(kinds).toContain("turn_completed");
    expect(kinds).toContain("subagent_spawned");
    const quiet = LINES.filter((line) =>
      /"sessionUpdate":"(turn_completed|subagent_spawned|subagent_finished|background_tasks)"/.test(
        line.replace(/\s/g, ""),
      ),
    ).join("\n");
    expect(records(quiet, { offset: 1, session_id: SESSION })).toEqual([]);
  });

  it("normalizes a chunk as it does inside the whole log", () => {
    for (let at = 1; at < LINES.length; at++) {
      const rest = `${LINES.slice(at).join("\n")}\n`;
      const offset = Buffer.byteLength(`${LINES.slice(0, at).join("\n")}\n`);
      const chunk = records(rest, { offset, session_id: SESSION });
      expect(chunk, LINES[at]?.slice(0, 80)).toEqual(all.slice(all.length - chunk.length));
    }
  });

  it("reads an edit's change and a result grok keeps only in its own record", () => {
    // In the shapes grok 1.0.112 logs for search_replace and list_dir with a real model.
    const update = (sessionUpdate: string, rest: Record<string, unknown>, at: number) =>
      JSON.stringify({
        timestamp: 1797294300 + at,
        timestamp_us: (1797294300 + at) * 1_000_000,
        method: "session/update",
        params: { sessionId: SESSION, update: { sessionUpdate, ...rest } },
      });
    const log = [
      update(
        "user_message_chunk",
        { content: { type: "text", text: "Add logout, then list the folder." } },
        0,
      ),
      update(
        "tool_call",
        { toolCallId: "c-edit", title: "search_replace", rawInput: { file_path: "login.ts" } },
        1,
      ),
      update(
        "tool_call_update",
        {
          toolCallId: "c-edit",
          status: "completed",
          content: [
            {
              type: "diff",
              path: "/Users/dev/code/app/login.ts",
              oldText: "a\nb",
              newText: "a\nb\nc",
            },
          ],
        },
        2,
      ),
      update(
        "tool_call",
        { toolCallId: "c-ls", title: "list_dir", rawInput: { target_directory: "." } },
        3,
      ),
      update(
        "tool_call_update",
        {
          toolCallId: "c-ls",
          status: "completed",
          rawOutput: {
            type: "ListDir",
            Content: { content: "- app/\n  - login.ts", absolute_root_path: "/Users/dev/code/app" },
          },
        },
        4,
      ),
      update("agent_message_chunk", { content: { type: "text", text: "Done." } }, 5),
    ].join("\n");
    const results = records(`${log}\n`)
      .filter((r) => r.role === "tool")
      .map(text);
    expect(results).toEqual([
      "/Users/dev/code/app/login.ts\n-a\n-b\n+a\n+b\n+c",
      "- app/\n  - login.ts",
    ]);
  });

  it("is detected by its lines", () => {
    const row = JSON.parse(LINES[0] ?? "{}");
    expect(GROK_FORMAT.detect?.record?.(row)).toBe(true);
    expect(GROK_FORMAT.detect?.record?.({ type: "user", message: {} })).toBe(false);
  });
});
