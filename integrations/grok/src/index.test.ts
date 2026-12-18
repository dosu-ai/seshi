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

  it("names a prompt's image or attached file, and drops a command's terminal colours", () => {
    const update = (sessionUpdate: string, rest: Record<string, unknown>, at: number) =>
      JSON.stringify({
        timestamp: 1797294400 + at,
        timestamp_us: (1797294400 + at) * 1_000_000,
        method: "session/update",
        params: { sessionId: SESSION, update: { sessionUpdate, ...rest } },
      });
    const log = [
      update("user_message_chunk", { content: { type: "text", text: "What is in these?" } }, 0),
      update(
        "user_message_chunk",
        { content: { type: "image", mimeType: "image/png", data: "iVBORw0K" } },
        1,
      ),
      update(
        "user_message_chunk",
        { content: { type: "resource_link", uri: "file:///app/login.ts", name: "login.ts" } },
        2,
      ),
      update(
        "tool_call",
        { toolCallId: "c-ls", title: "run_terminal_command", rawInput: { command: "ls" } },
        3,
      ),
      update(
        "tool_call_update",
        {
          toolCallId: "c-ls",
          status: "completed",
          content: [
            {
              type: "content",
              content: { type: "text", text: "\u001b[34mapp\u001b[39;49m\u001b[0m\nlogin.ts" },
            },
          ],
        },
        4,
      ),
      update("agent_message_chunk", { content: { type: "text", text: "A folder and a file." } }, 5),
    ].join("\n");
    const all = records(`${log}\n`);
    expect(all.filter((r) => r.role === "user").map(text)).toEqual([
      "What is in these?",
      "[image]",
      "@login.ts",
    ]);
    expect(all.filter((r) => r.role === "tool").map(text)).toEqual(["app\nlogin.ts"]);
  });

  it("tells apart events two grok processes numbered alike", () => {
    // `grok -c` resumes a session in a new process, which counts its events from 1 again.
    const update = (sessionUpdate: string, text: string, at: number) =>
      JSON.stringify({
        timestamp: 1797294500 + at,
        timestamp_us: (1797294500 + at) * 1_000_000,
        method: "session/update",
        params: {
          sessionId: SESSION,
          update: { sessionUpdate, content: { type: "text", text } },
          _meta: { eventId: `${SESSION}-${at < 2 ? 4 : 5}` },
        },
      });
    const note = "<system-reminder>\nA background task finished.\n</system-reminder>";
    for (const texts of [
      [note, "Fix the build."],
      ["Fix the build.", note],
    ]) {
      const log = [
        ...texts.map((t, at) => update("user_message_chunk", t, at)),
        update("agent_message_chunk", "Fixed.", 2),
      ].join("\n");
      const users = records(`${log}\n`).filter((r) => r.role === "user");
      expect(users.map((r) => [text(r), "synthetic" in r])).toEqual(
        texts.map((t) => [t, t === note]),
      );
    }
  });

  it("labels grok's note to the model after blank space too", () => {
    const update = (sessionUpdate: string, text: string, at: number) =>
      JSON.stringify({
        timestamp_us: (1797294600 + at) * 1_000_000,
        method: "session/update",
        params: {
          sessionId: SESSION,
          update: { sessionUpdate, content: { type: "text", text } },
          _meta: { eventId: `${SESSION}-${at}` },
        },
      });
    const note = "\n<system-reminder>\nA background task finished.\n</system-reminder>";
    const log = [update("user_message_chunk", note, 0), update("agent_message_chunk", "Ok.", 1)];
    const users = records(`${log.join("\n")}\n`).filter((r) => r.role === "user");
    expect(users.map((r) => "synthetic" in r)).toEqual([true]);
  });

  it("labels a prompt grok flags as its own, and one it opens with a note", () => {
    const chunk = (sessionUpdate: string, text: string, at: number, meta = {}) =>
      JSON.stringify({
        timestamp_us: (1797294700 + at) * 1_000_000,
        method: "session/update",
        params: {
          sessionId: SESSION,
          update: { sessionUpdate, content: { type: "text", text }, _meta: meta },
          _meta: { eventId: `${SESSION}-${at}` },
        },
      });
    const prompt = (text: string, at: number, meta = {}) =>
      chunk("user_message_chunk", text, at, { modelId: "m", promptIndex: at, ...meta });
    const note = "<system-reminder>\nA background task finished.\n</system-reminder>";
    const log = [
      prompt("Background command finished.", 0, { syntheticPrompt: true }),
      prompt(`${note}\nFix the build.`, 1),
      prompt(note, 2),
      chunk("agent_message_chunk", "Ok.", 3),
    ];
    const users = records(`${log.join("\n")}\n`).filter((r) => r.role === "user");
    expect(users.map((r) => "synthetic" in r)).toEqual([true, true, true]);
  });

  it("labels synthetic prompts without an event id on full and incremental reads", () => {
    const log =
      [true, false, false]
        .map((syntheticPrompt, i) =>
          JSON.stringify({
            timestamp_us: 1797294700000000 + i,
            method: "session/update",
            params: {
              sessionId: SESSION,
              update: {
                sessionUpdate: i === 2 ? "agent_message_chunk" : "user_message_chunk",
                content: {
                  type: "text",
                  text: syntheticPrompt ? "Background task output" : "My prompt",
                },
                _meta: { syntheticPrompt },
              },
            },
          }),
        )
        .join("\n") + "\n";
    for (const result of [records(log), records(log, { offset: 100, session_id: SESSION })]) {
      const users = result.filter((r) => r.role === "user");
      expect(users.map((r) => "synthetic" in r)).toEqual([true, false]);
      expect(users.map(text)).toEqual(["Background task output", "My prompt"]);
    }
  });

  it("is detected by its lines", () => {
    const row = JSON.parse(LINES[0] ?? "{}");
    expect(GROK_FORMAT.detect?.record?.(row)).toBe(true);
    expect(GROK_FORMAT.detect?.record?.({ type: "user", message: {} })).toBe(false);
  });
});
