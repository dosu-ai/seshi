import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import { expect, it } from "vitest";
import { transcript } from "../tests/tooling/testdata";
import { ampUpload } from "./amp-to-atif";

const registry = new FormatRegistry(BUILTIN_FORMATS);
const prompt = {
  messageId: 1,
  role: "user",
  createdAt: "2026-12-15T01:00:00Z",
  content: [{ type: "text", text: "Check both files" }],
};
const usage = {
  model: "first-model",
  inputTokens: 3,
  outputTokens: 11,
  cacheReadInputTokens: 17,
  cacheCreationInputTokens: 5,
};
const calls = {
  messageId: 2,
  role: "assistant",
  createdAt: "2026-12-15T01:00:01Z",
  content: [
    { type: "thinking", thinking: "read both" },
    { type: "text", text: "Checking" },
    { type: "tool_use", id: "a", name: "read", input: { path: "one" } },
    { type: "tool_use", id: "b", name: "read", input: { path: "two" } },
  ],
};
const failure = {
  type: "tool_result",
  toolUseID: "b",
  run: { status: "error", error: { message: "not found" } },
};
const success = { type: "tool_result", toolUseID: "a", run: { status: "done", result: [1, 2] } };

it("keeps models, cache-inclusive usage, mixed user text and reverse-order results through Seshi", () => {
  const repository = {
    url: "git@github.com:Org/App.git",
    ref: "refs/heads/fix",
    sha: "a".repeat(40),
  };
  const upload = ampUpload({
    id: "T-1",
    creatorUserID: "user_1",
    env: { initial: { trees: [{ repository }], platform: { clientVersion: "1.2" } } },
    messages: [
      prompt,
      { ...calls, usage },
      { messageId: 3, role: "user", content: [failure] },
      { messageId: 4, role: "user", content: [success, { type: "text", text: "And now?" }] },
      {
        messageId: 5,
        role: "assistant",
        createdAt: "2026-12-15T01:00:02Z",
        usage: { ...usage, model: "other-model", cacheReadInputTokens: 0 },
        content: [{ type: "text", text: "One file is missing" }],
      },
    ],
  });
  expect(upload).toMatchObject({
    format: "atif",
    encoding: "json",
    session_id: "T-1",
    repo: "github.com/org/app",
    project: "github.com/org/app",
    branch: "fix",
    commit: repository.sha,
    labels: { "amp.creator": "user_1" },
  });
  expect(JSON.parse(upload.transcript)).toMatchObject({
    schema_version: "ATIF-v1.8",
    session_id: "T-1",
    agent: { name: "amp", version: "1.2", model_name: "first-model" },
    steps: [
      { step_id: 1, source: "user", message: "Check both files" },
      {
        step_id: 2,
        source: "agent",
        message: "Checking",
        reasoning_content: "read both",
        tool_calls: [
          { tool_call_id: "a", function_name: "read", arguments: { path: "one" } },
          { tool_call_id: "b", function_name: "read", arguments: { path: "two" } },
        ],
      },
      { step_id: 3, source: "user", message: "And now?" },
      { step_id: 4, source: "agent", message: "One file is missing" },
    ],
  });
  const trace = registry.normalize({ source: upload.format, transcript: upload.transcript });
  expect(trace.records[0]).toMatchObject({ source: "amp" });
  expect(trace.records.filter((r) => r.role === "tool")).toMatchObject([
    { tool_call_id: "b", ok: false, content: '{"message":"not found"}' },
    { tool_call_id: "a", ok: true, content: "[1,2]" },
  ]);
  expect(trace.empty ? undefined : trace.llm_calls).toEqual([
    {
      id: "step-2",
      model: "first-model",
      usage: { input_tokens: 25, output_tokens: 11, cache_read_input_tokens: 17 },
    },
    {
      id: "step-4",
      model: "other-model",
      usage: { input_tokens: 8, output_tokens: 11, cache_read_input_tokens: 0 },
    },
  ]);
});

it("joins API pages across a tool call without inventing usage or treating the author as the creator", () => {
  const upload = ampUpload(
    { id: "T-2", parentThreadID: "T-1", repositories: [{ url: "https://github.com/org/repo" }] },
    [
      {
        messages: [
          { ...prompt, authorUserID: "author", messageID: "1" },
          { ...calls, messageID: "2" },
        ],
        nextCursor: "more",
      },
      {
        messages: [
          {
            messageID: "3",
            role: "user",
            content: [failure, { ...success, run: { status: "done", result: null } }],
          },
          {
            messageID: "4",
            role: "info",
            content: [{ type: "summary", summary: { type: "message", summary: "Recap" } }],
          },
        ],
      },
    ],
  );
  expect(upload).toMatchObject({ parent_session_id: "T-1", repo: "github.com/org/repo" });
  expect(upload.labels).toBeUndefined();
  const { steps, agent } = JSON.parse(upload.transcript);
  expect(agent).toEqual({ name: "amp", version: "unknown" });
  expect(steps[1]).not.toHaveProperty("metrics");
  expect(steps[1].observation.results[1]).toMatchObject({ content: "null", source_call_id: "a" });
  expect(steps[2]).toMatchObject({ source: "system", message: "Recap" });
});

it("refuses timestamp collisions that would lose usage on an ATIF round trip", () => {
  const thread = JSON.parse(transcript("amp-mixed.amp.json"));
  expect(() => ampUpload(thread)).toThrow(/repeated assistant timestamp/);
});

it("refuses partial or overlapping pages", () => {
  const messages = [{ ...prompt, messageID: "one" }];
  const first = { messages, nextCursor: "more" };
  expect(() => ampUpload({ id: "T-1" }, first)).toThrow(/nextCursor/);
  expect(() => ampUpload({ id: "T-1" }, [first, { messages }])).toThrow(/duplicate message id/);
});

it("refuses unknown content, malformed usage and unpaired calls instead of dropping data", () => {
  const convert = (...messages: unknown[]) =>
    ampUpload({ id: "T-1", messages: [prompt, ...messages] });
  expect(() => convert({ ...prompt, messageId: 2, content: [{ type: "new" }] })).toThrow(
    /message 2, block 1/,
  );
  expect(() => convert(calls)).toThrow(/missing assistant usage/);
  expect(() => convert({ ...calls, usage: { ...usage, outputTokens: -1 } })).toThrow(
    /outputTokens/,
  );
  expect(() => convert({ ...calls, usage: { ...usage, totalInputTokens: 24 } })).toThrow(
    /totalInputTokens/,
  );
  expect(() => convert({ ...calls, usage })).toThrow(/unanswered/);
  expect(() => convert({ messageId: 2, role: "user", content: [failure] })).toThrow(
    /no pending call/,
  );
  expect(() =>
    convert(
      { ...calls, usage },
      { messageId: 3, role: "user", content: [{ ...failure, run: { status: "new" } }] },
    ),
  ).toThrow(/tool status/);
});
