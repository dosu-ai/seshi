import { describe, expect, it } from "vitest";
import type { CaptureHost, HookHandler } from "./capture";
import { claudeStyleHooks } from "./claude-hooks";

const host = (env: Record<string, string> = {}): CaptureHost => ({
  env,
  home: "/home/me",
  platform: "linux",
});

const handler = (handlers: HookHandler[], event: string): HookHandler => {
  const found = handlers.find((h) => h.event === event);
  if (!found) throw new Error(`no handler for ${event}`);
  return found;
};

const payload = {
  session_id: "s1",
  transcript_path: "/t/s1.jsonl",
  cwd: "/repo",
  hook_event_name: "Stop",
};

describe("claudeStyleHooks", () => {
  it("refuses a role it doesn't know when the handlers are made, not at a hook's first call", () => {
    const events = { Stop: "turn", Done: "finish" } as unknown as Record<string, "turn">;
    expect(() => claudeStyleHooks({ agent: "x", events })).toThrow(
      'x: Done has no hook role "finish" (start, turn, subagent or end)',
    );
  });

  const hooks = claudeStyleHooks({
    agent: "some-agent",
    events: { SessionStart: "start", Stop: "turn", SubagentStop: "subagent", SessionEnd: "end" },
    envFile: (h) => h.env.SOME_ENV_FILE,
    subagent: (object, parent) =>
      typeof object.child_id === "string"
        ? { session_id: object.child_id, parent_session_id: parent.session_id, final: true }
        : undefined,
  });

  it("handles each event the agent names, in its order", () => {
    expect(hooks.map((h) => h.event)).toEqual([
      "SessionStart",
      "Stop",
      "SubagentStop",
      "SessionEnd",
    ]);
  });

  it("reads Claude Code's field names unless told others", () => {
    expect(handler(hooks, "Stop").parse(payload, host())).toEqual({
      captures: [{ session_id: "s1", transcript_path: "/t/s1.jsonl", cwd: "/repo" }],
    });
    expect(handler(hooks, "SessionEnd").parse({ session_id: "s1" }, host())).toEqual({
      captures: [{ session_id: "s1", final: true }],
    });
  });

  it("exports the session at start only where the agent reads an env file", () => {
    expect(handler(hooks, "SessionStart").parse(payload, host())).toEqual({ captures: [] });
    expect(
      handler(hooks, "SessionStart").parse(payload, host({ SOME_ENV_FILE: "/tmp/env" })),
    ).toEqual({
      captures: [],
      exportEnv: { file: "/tmp/env", vars: { SESHI_SESSION_ID: "s1", SESHI_AGENT: "some-agent" } },
    });
  });

  it("adds a subagent's own session beside its parent's turn when the agent finds one", () => {
    const parent = { session_id: "s1", transcript_path: "/t/s1.jsonl", cwd: "/repo" };
    expect(handler(hooks, "SubagentStop").parse({ ...payload, child_id: "c1" }, host())).toEqual({
      captures: [parent, { session_id: "c1", parent_session_id: "s1", final: true }],
    });
    expect(handler(hooks, "SubagentStop").parse(payload, host())).toEqual({ captures: [parent] });
    const plain = claudeStyleHooks({ agent: "plain", events: { SubagentStop: "subagent" } });
    expect(handler(plain, "SubagentStop").parse({ ...payload, child_id: "c1" }, host())).toEqual({
      captures: [parent],
    });
  });

  it("ignores a call another agent made, saying whose", () => {
    const guarded = claudeStyleHooks({
      agent: "some-agent",
      events: { Stop: "turn" },
      otherAgent: (_, env) => (env.OTHER ? "Other (OTHER is set)" : undefined),
    });
    expect(handler(guarded, "Stop").parse(payload, host({ OTHER: "1" }))).toEqual({
      captures: [],
      ignored: "some-agent Stop: ignored a call from Other (OTHER is set)",
    });
    expect(handler(guarded, "Stop").parse(payload, host()).captures).toHaveLength(1);
  });

  it("refuses a payload that is not an object, or names no session", () => {
    expect(() => handler(hooks, "Stop").parse("nope", host())).toThrow(
      "some-agent: the hook payload is not a JSON object",
    );
    expect(() => handler(hooks, "Stop").parse({ cwd: "/repo" }, host())).toThrow(
      "some-agent: the hook payload has no session_id",
    );
  });

  it("reads an agent's own field and event names", () => {
    // Antigravity's shape: camelCase fields, its own events, no end of session.
    const camel = claudeStyleHooks({
      agent: "camel",
      events: { SessionStart: "start", PostInvocation: "turn", Stop: "turn" },
      fields: { session: "conversationId", transcript: "transcriptPath" },
    });
    const call = { conversationId: "c-1", transcriptPath: "/b/c-1/transcript.jsonl", cwd: "/w" };
    expect(handler(camel, "PostInvocation").parse(call, host())).toEqual({
      captures: [{ session_id: "c-1", transcript_path: "/b/c-1/transcript.jsonl", cwd: "/w" }],
    });
    expect(() => handler(camel, "Stop").parse(payload, host())).toThrow(
      "camel: the hook payload has no conversationId",
    );
  });
});
