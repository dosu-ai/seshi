import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ATIF, atifSource, MAX_SUBAGENTS, splitAtif } from "./atif";
import { BUILTIN_FORMATS } from "./index";
import { FormatRegistry, NormalizeError } from "./registry";

const FIXTURE = readFileSync(
  join(import.meta.dirname, "..", "testdata", "transcripts", "atif-claude-session.atif.json"),
  "utf8",
);

const registry = new FormatRegistry(BUILTIN_FORMATS);

/** The fixture with its top-level fields changed. */
function document(change: (doc: Record<string, unknown>) => void): string {
  const doc = JSON.parse(FIXTURE) as Record<string, unknown>;
  change(doc);
  return JSON.stringify(doc);
}

const withAgentName = (name: unknown) =>
  document((doc) => {
    doc.agent = { ...(doc.agent as object), name };
  });

const normalize = (transcript: string) => registry.normalize({ source: ATIF, transcript });

describe("ATIF documents", () => {
  it("take the harness from agent.name as the meta record's source", () => {
    const { records } = normalize(FIXTURE);
    expect(records[0]).toEqual({ role: "meta", source: "claude-code", model: "claude-sonnet-4-5" });
    expect(normalize(withAgentName("codex")).records[0]).toMatchObject({ source: "codex" });
  });

  it("fall back to atif when agent.name is not a usable source", () => {
    for (const name of ["", "   ", "claude\ncode", "claude\u0000code", "a\u2028b"]) {
      expect(normalize(withAgentName(name)).records[0]).toMatchObject({ source: "atif" });
    }
    // The adapter refuses a document with no agent.name before the fixup sees it; the fixup
    // still falls back for one.
    expect(() => normalize(withAgentName(undefined))).toThrow(NormalizeError);
    expect(atifSource({ agent: {} })).toBe("atif");
    expect(atifSource({})).toBe("atif");
    expect(atifSource(null)).toBe("atif");
  });

  it("set ok on a tool record from extra.is_error, and only when the document has it", () => {
    const tools = normalize(FIXTURE).records.flatMap((r) => (r.role === "tool" ? [r] : []));
    expect(tools.map((r) => [r.tool_call_id, r.ok])).toEqual([
      ["toolu_01AtifReadAuthModule", true],
      ["toolu_01AtifRunAuthTests", false],
      ["toolu_01AtifSubagentTask", undefined],
    ]);
    expect(tools[2]).not.toHaveProperty("ok");
  });

  /** A session of agent steps, each `[calls, results]`: a call is an id (or null for none), a
   * result is `[source_call_id, is_error]`. */
  const session = (...steps: [(string | null)[], [string, boolean | null][]][]) =>
    JSON.stringify({
      schema_version: "ATIF-v1.7",
      session_id: "s",
      agent: { name: "claude-code", version: "1" },
      steps: [
        { step_id: 1, source: "user", message: "go" },
        ...steps.map(([calls, results], index) => ({
          step_id: index + 2,
          source: "agent",
          message: "",
          tool_calls: calls.map((id) => ({
            ...(id === null ? {} : { tool_call_id: id }),
            function_name: "Bash",
            arguments: {},
          })),
          observation: {
            results: results.map(([id, isError]) => ({
              source_call_id: id,
              content: `${id} ${isError}`,
              ...(isError === null ? {} : { extra: { is_error: isError } }),
            })),
          },
        })),
      ],
    });
  /** What the normalizer made of each result: its record's id, content and ok. */
  const results = (transcript: string) =>
    normalize(transcript).records.flatMap((r) =>
      r.role === "tool" ? [[r.tool_call_id, r.content, r.ok]] : [],
    );

  it("keep a long tool result whole, and cut it only past the cap", () => {
    const long = "r".repeat(10_000);
    const doc = JSON.parse(session([["c"], [["c", false]]]));
    doc.steps[1].observation.results[0].content = long;
    const tool = (hints?: { max_tool_chars: number }) =>
      registry
        .normalize({ source: ATIF, transcript: JSON.stringify(doc), ...(hints ? { hints } : {}) })
        .records.find((r) => r.role === "tool") as { content: string; size?: { chars: number } };
    expect(tool()).toMatchObject({ content: long, size: { chars: 10_000 } });
    const cut = tool({ max_tool_chars: 2_500 });
    expect(cut.content.length).toBeLessThanOrEqual(2_500);
    expect(cut.size).toEqual({ chars: 10_000 });
  });

  it("follow the adapter's renaming of repeated call ids", () => {
    // The adapter renames the second `c` to `c__2`, so the document's own `c__2` becomes
    // `c__2__2`; each result answers the first of its id's calls not yet answered.
    expect(
      results(
        session([["c"], [["c", false]]], [["c"], [["c", true]]], [["c__2"], [["c__2", false]]]),
      ),
    ).toEqual([
      ["c", "c false", true],
      ["c__2", "c true", false],
      ["c__2__2", "c__2 false", true],
    ]);
  });

  it("take no flag from a result the adapter drops, and link a result to a later call", () => {
    expect(
      results(
        session(
          // A duplicate result for `a`, dropped by the adapter, flagged as failed.
          [
            ["a"],
            [
              ["a", false],
              ["a", true],
            ],
          ],
          // `b`'s result arrives a step before its call; the adapter still links it.
          [[], [["b", true]]],
          [["b", null], []],
          // A call without an id, named after its event by the adapter, answered by name.
          [[null], [["call_10", true]]],
        ),
      ),
    ).toEqual([
      ["a", "a false", true],
      ["b", "b true", false],
      ["call_10", "call_10 true", false],
    ]);
  });

  it("leave ok off a result without a boolean is_error", () => {
    const transcript = session([
      ["x", "y"],
      [
        ["x", null],
        ["y", false],
      ],
    ]).replace('"content":"x null"', '"content":"x null","extra":{"is_error":"yes"}');
    expect(results(transcript)).toEqual([
      ["x", "x null", undefined],
      ["y", "y false", true],
    ]);
  });

  it("leave embedded subagent trajectories unnormalized", () => {
    const { records } = normalize(FIXTURE);
    // The subagent's own steps (09:00:20, 09:00:24) are not in the parent's records.
    const times = records.flatMap((r) => ("timestamp" in r ? [r.timestamp] : []));
    expect(times.filter((t) => t >= "2026-11-01T09:00:20" && t < "2026-11-01T09:00:30")).toEqual(
      [],
    );
    expect(JSON.stringify(records)).not.toContain("The token is checked in src/auth.ts");
    // The parent keeps the reference, as the Task tool's result.
    expect(records.find((r) => r.role === "tool" && r.ok === undefined)).toMatchObject({
      content: JSON.stringify({
        subagent_trajectory_ref: [{ session_id: "atif-sess1:agent-7f3a" }],
      }),
    });
  });

  it("read ATIF-v1.8, with an audio part as [audio] the way the adapter writes [image]", () => {
    const audio = { type: "audio", source: { media_type: "audio/wav", path: "audio/a.wav" } };
    const transcript = JSON.stringify({
      schema_version: "ATIF-v1.8",
      session_id: "s18",
      agent: { name: "claude-code", version: "1" },
      steps: [
        {
          step_id: 1,
          source: "user",
          timestamp: "2026-11-01T09:00:00Z",
          message: [{ type: "text", text: "what does this say?" }, audio],
        },
        {
          step_id: 2,
          source: "agent",
          timestamp: "2026-11-01T09:00:01Z",
          message: "Let me listen.",
          tool_calls: [{ tool_call_id: "t1", function_name: "Listen", arguments: {} }],
          observation: {
            results: [
              {
                source_call_id: "t1",
                content: [audio, { type: "text", text: "hello" }],
                extra: { is_error: false },
              },
            ],
          },
        },
      ],
    });
    const { records } = normalize(transcript);
    expect(records[0]).toEqual({ role: "meta", source: "claude-code" });
    expect(records.find((r) => r.role === "user")).toMatchObject({
      content: "what does this say?\n[audio]",
    });
    expect(records.find((r) => r.role === "tool")).toMatchObject({
      tool_call_id: "t1",
      content: "[audio]\nhello",
      ok: true,
    });
  });

  it("refuse versions past ATIF-v1.8, naming the version", () => {
    for (const version of ["ATIF-v1.9", "ATIF-v2.0"]) {
      const transcript = document((doc) => {
        doc.schema_version = version;
      });
      expect(() => normalize(transcript)).toThrow(
        expect.objectContaining({
          code: "invalid_input",
          message: `${version} is not supported: this normalizer reads ATIF-v1.0 through ATIF-v1.8`,
        }),
      );
    }
  });

  it("leave other unreadable documents to the adapter's refusal", () => {
    expect(() => normalize('{"schema_version":"ATIF-v1.7","steps":[]}')).toThrow(
      expect.objectContaining({ code: "invalid_input", message: expect.stringContaining("ATIF") }),
    );
    expect(() => normalize("not json")).toThrow(expect.objectContaining({ code: "invalid_input" }));
  });

  it("keep each agent step's metrics as an LLM call its records name", () => {
    const transcript = JSON.stringify({
      schema_version: "ATIF-v1.7",
      session_id: "s",
      agent: { name: "codex", version: "1", model_name: "gpt-5" },
      steps: [
        { step_id: 1, source: "user", message: "go", timestamp: "2026-11-01T09:00:00Z" },
        {
          step_id: 2,
          source: "agent",
          message: "one",
          timestamp: "2026-11-01T09:00:01Z",
          metrics: {
            prompt_tokens: 100,
            completion_tokens: 10,
            cached_tokens: 60,
            cost_usd: 0.002,
            prompt_token_ids: [1, 2],
            logprobs: [-0.1],
          },
        },
        {
          step_id: 3,
          source: "agent",
          model_name: "gpt-5-mini",
          message: "two",
          timestamp: "2026-11-01T09:00:02Z",
          metrics: { cost_usd: 0.001, prompt_tokens: -1, completion_tokens: 1.5 },
        },
        {
          step_id: 4,
          source: "agent",
          message: "three",
          timestamp: "2026-11-01T09:00:03Z",
          metrics: { cost_usd: -1 },
        },
        // Two agent steps at one time: neither names a call, the one with metrics included.
        {
          step_id: 5,
          source: "agent",
          message: "four",
          timestamp: "2026-11-01T09:00:04Z",
          metrics: { prompt_tokens: 5 },
        },
        { step_id: 6, source: "agent", message: "five", timestamp: "2026-11-01T09:00:04Z" },
      ],
    });
    const outcome = normalize(transcript);
    expect(outcome.empty ? undefined : outcome.llm_calls).toEqual([
      {
        id: "step-2",
        model: "gpt-5",
        usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 60 },
        cost_usd: 0.002,
      },
      // Counts that are not whole numbers ≥ 0 are left out; the cost is kept.
      { id: "step-3", model: "gpt-5-mini", cost_usd: 0.001 },
    ]);
    const assistants = outcome.records.filter((r) => r.role === "assistant");
    expect(assistants.map((r) => (r as { llm_call?: string }).llm_call)).toEqual([
      "step-2",
      "step-3",
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("splitAtif", () => {
  const sub = (fields: Record<string, unknown>, message = "sub") => ({
    ...fields,
    steps: [
      { step_id: 1, source: "user", message: "find it" },
      { step_id: 2, source: "agent", message },
    ],
  });

  it("leave a document with no embedded subagents whole", () => {
    expect(
      splitAtif(JSON.stringify({ schema_version: "ATIF-v1.7", steps: [] }), "x"),
    ).toBeUndefined();
    expect(splitAtif(JSON.stringify({ subagent_trajectories: [] }), "x")).toBeUndefined();
    expect(splitAtif("not json", "x")).toBeUndefined();
  });

  it("take embedded subagents out as sessions of their own, under their own session ids", () => {
    const split = splitAtif(FIXTURE, "atif-sess1");
    expect(split?.sessions.map((s) => [s.session_key, s.parent_session_id])).toEqual([
      ["atif-sess1:agent-7f3a", "atif-sess1"],
    ]);
    const parent = JSON.parse(split?.transcript ?? "{}");
    expect(parent).not.toHaveProperty("subagent_trajectories");
    expect(parent.steps).toEqual(JSON.parse(FIXTURE).steps);
    // The parent's records are what they were: the adapter never read the subagents.
    expect(normalize(split?.transcript ?? "").records).toEqual(normalize(FIXTURE).records);
    const child = normalize(split?.sessions[0]?.transcript ?? "");
    expect(child.records.map((r) => r.role)).toEqual(["meta", "user", "assistant"]);
    expect(child.records[0]).toMatchObject({ source: "claude-code", model: "claude-haiku-4-5" });
  });

  it("file one with no usable session id under its trajectory id, and point the refs there", () => {
    const doc = {
      schema_version: "ATIF-v1.7",
      session_id: "p",
      agent: { name: "claude-code", version: "1" },
      steps: [
        { step_id: 1, source: "user", message: "go" },
        {
          step_id: 2,
          source: "agent",
          message: "",
          tool_calls: [{ tool_call_id: "t", function_name: "Task", arguments: {} }],
          observation: {
            results: [
              {
                source_call_id: "t",
                subagent_trajectory_ref: [{ trajectory_id: "a" }, { trajectory_id: "b" }],
              },
            ],
          },
        },
      ],
      subagent_trajectories: [
        sub({ trajectory_id: "a" }),
        // Its session id is its parent's: taken.
        sub({ trajectory_id: "b", session_id: "p" }),
        // Neither: by its place.
        { ...sub({}), subagent_trajectories: [sub({ trajectory_id: "deep", session_id: "d" })] },
      ],
    };
    const split = splitAtif(JSON.stringify(doc), "p");
    expect(split?.sessions.map((s) => [s.session_key, s.parent_session_id])).toEqual([
      ["p/a", "p"],
      ["p/b", "p"],
      ["p/subagent-3", "p"],
      ["d", "p/subagent-3"],
    ]);
    const parent = JSON.parse(split?.transcript ?? "{}");
    expect(parent.steps[1].observation.results[0].subagent_trajectory_ref).toEqual([
      { trajectory_id: "a", session_id: "p/a" },
      { trajectory_id: "b", session_id: "p/b" },
    ]);
    // A subagent without them takes its parent's version and agent.
    const third = JSON.parse(split?.sessions[2]?.transcript ?? "{}");
    expect(third).toMatchObject({ schema_version: "ATIF-v1.7", agent: doc.agent });
    expect(third).not.toHaveProperty("subagent_trajectories");
    for (const s of split?.sessions ?? []) expect(normalize(s.transcript).records.length).toBe(3);
  });

  it(`refuse a document that embeds more than ${MAX_SUBAGENTS} subagents`, () => {
    const many = (n: number) =>
      JSON.stringify({
        schema_version: "ATIF-v1.7",
        agent: { name: "x", version: "1" },
        steps: [],
        subagent_trajectories: Array.from({ length: n }, (_, i) => sub({ session_id: `s${i}` })),
      });
    expect(splitAtif(many(MAX_SUBAGENTS), "p")?.sessions).toHaveLength(MAX_SUBAGENTS);
    expect(() => splitAtif(many(MAX_SUBAGENTS + 1), "p")).toThrow(
      expect.objectContaining({ code: "invalid_input" }),
    );
    expect(() => registry.split(ATIF, many(MAX_SUBAGENTS + 1), "p")).toThrow(NormalizeError);
  });
});
