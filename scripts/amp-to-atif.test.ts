import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import { expect, it } from "vitest";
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

it("writes the entire tool result to ATIF before Seshi applies its reader limits", () => {
  const result = `start${"x".repeat(9992)}end`;
  const { transcript } = ampUpload({
    id: "T-1",
    messages: [
      prompt,
      { ...calls, usage },
      {
        messageId: 3,
        role: "user",
        content: [{ ...success, run: { status: "done", result } }, failure],
      },
    ],
  });
  expect(JSON.parse(transcript).steps[1].observation.results[0].content).toBe(result);
});

it.each(["rejected-by-user", "cancelled"])(
  "keeps %s outcomes and replaces opaque blocks",
  (status) => {
    const image = { type: "image", data: "opaque" };
    const { transcript } = ampUpload({
      id: "T-1",
      messages: [
        { ...prompt, content: [image] },
        {
          ...calls,
          usage,
          content: [{ type: "redacted_thinking", data: "opaque" }, ...calls.content.slice(2)],
        },
        {
          messageId: 3,
          role: "user",
          content: [
            { ...failure, run: { status } },
            { ...success, run: { status: "done", result: { parts: [image] } } },
          ],
        },
      ],
    });
    expect(transcript).not.toContain("opaque");
    expect(JSON.parse(transcript).steps).toMatchObject([
      { message: "[image]" },
      {
        reasoning_content: "[redacted thinking]",
        observation: {
          results: [
            { content: JSON.stringify({ status }), extra: { is_error: true } },
            { content: '{"parts":["[image]"]}', extra: { is_error: false } },
          ],
        },
      },
    ]);
  },
);

it("keeps steps that share a timestamp, though Seshi can't link their usage", () => {
  const reply = { ...calls, usage, content: [{ type: "text", text: "OK" }] };
  const thread = { id: "T-1", messages: [prompt, reply, { ...reply, messageId: 3 }] };
  const upload = ampUpload(thread);
  expect(JSON.parse(upload.transcript).steps).toHaveLength(3);
  const trace = registry.normalize({ source: upload.format, transcript: upload.transcript });
  expect(trace.records.filter((r) => r.role === "assistant")).toHaveLength(2);
  expect(trace.empty ? undefined : (trace.llm_calls ?? [])).toEqual([]);
});

it("keeps what an interrupted turn said and drops calls that never ran", () => {
  const { transcript } = ampUpload({
    id: "T-1",
    messages: [
      prompt,
      {
        ...calls,
        state: { type: "cancelled" },
        content: [
          { type: "text", text: "Checking" },
          { type: "tool_use", id: "a", name: "read", input: { path: "one" } },
          { type: "tool_use", id: "b", name: "read", input: {}, complete: false },
        ],
      },
      {
        messageId: 3,
        role: "assistant",
        state: { type: "error" },
        content: [{ type: "text", text: "" }],
      },
      {
        messageId: 4,
        role: "assistant",
        state: { type: "cancelled" },
        content: [{ type: "thinking", thinking: "" }],
      },
      { ...prompt, messageId: 5, content: [{ type: "text", text: "Try again" }] },
    ],
  });
  const steps = JSON.parse(transcript).steps;
  expect(steps).toMatchObject([
    { source: "user" },
    { source: "agent", message: "Checking", tool_calls: [{ tool_call_id: "a" }] },
    { source: "agent", message: "" },
    { source: "agent", reasoning_content: "" },
    { source: "user", message: "Try again" },
  ]);
  expect(steps[1]).not.toHaveProperty("metrics");
  expect(() =>
    ampUpload({ id: "T-1", messages: [prompt, { ...calls, usage, state: { type: "streaming" } }] }),
  ).toThrow(/unfinished assistant message/);
});

it("leaves off metadata it can't read instead of failing", () => {
  const upload = ampUpload({
    id: "T-1",
    creatorUserID: null,
    env: {
      initial: {
        trees: [{ repository: { ref: "refs/heads/main" } }],
        platform: { clientVersion: null },
      },
    },
    messages: [prompt],
  });
  expect(upload).not.toHaveProperty("repo");
  expect(upload).not.toHaveProperty("branch");
  expect(upload).not.toHaveProperty("labels");
  expect(JSON.parse(upload.transcript).agent.version).toBe("unknown");
  const repository = { url: "https://github.com/org/repo", ref: null, sha: null };
  const withRepo = ampUpload(
    { id: "T-1", repositories: [repository] },
    { messages: [{ ...prompt, messageID: "1" }], nextCursor: null },
  );
  expect(withRepo).toMatchObject({ repo: "github.com/org/repo" });
  expect(withRepo).not.toHaveProperty("branch");
});

it("drops a result Amp records for a call the interrupted turn cut off", () => {
  const { transcript } = ampUpload({
    id: "T-1",
    messages: [
      prompt,
      {
        ...calls,
        state: { type: "cancelled" },
        content: [{ type: "tool_use", id: "a", name: "read", input: {}, complete: false }],
      },
      { messageId: 3, role: "user", content: [{ ...success, run: { status: "cancelled" } }] },
    ],
  });
  // The turn said nothing and ran nothing, so only the prompt remains.
  expect(JSON.parse(transcript).steps).toMatchObject([{ source: "user" }]);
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
