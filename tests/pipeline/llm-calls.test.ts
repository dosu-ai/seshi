/** Log adapters keep what each model call cost (X6.2): raw is not stored (X6.3), so the
 * token usage and the model of every turn must reach the stored trace from a Claude Code, Codex
 * or pi log, whether it arrives whole or in chunks. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmCall } from "@seshi/model";
import { callCost } from "@seshi/model/pricing";
import { getSession, getTrace, storeSession } from "@seshi/pipeline";
import { archiveId, FsStore } from "@seshi/store";
import { buildFormats } from "seshi/integrations";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { golden, transcript } from "../tooling/testdata";

const formats = buildFormats();
const owner = "acme";
// The fixtures are short: the session filter (X4.10) is not what these tests are about.
const filter = { enabled: false, min_chars: 0, require_user: false, require_reply: false };

let dir: string;
let store: FsStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-llm-calls-"));
  store = new FsStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Every stored trace of a session, head first. */
async function tracesOf(format: string, sessionId: string) {
  const session = await getSession(store, owner, format, sessionId);
  const archive = archiveId(owner, format, sessionId);
  const refs = session?.traces ?? [];
  return Promise.all(refs.map((ref) => getTrace(store, owner, archive, ref.content_hash)));
}

/** The calls each assistant or reasoning record names, in order. */
function namedCalls(traces: Awaited<ReturnType<typeof tracesOf>>) {
  const calls = new Map<string, LlmCall>();
  for (const trace of traces) for (const call of trace?.llm_calls ?? []) calls.set(call.id, call);
  return traces
    .flatMap((trace) => trace?.records ?? [])
    .filter((r) => r.role === "assistant" || r.role === "reasoning")
    .map((r) => {
      const id = (r as { llm_call?: string }).llm_call;
      return id === undefined
        ? null
        : { id, model: calls.get(id)?.model, usage: calls.get(id)?.usage };
    });
}

describe("LLM calls from a log", () => {
  it("stores a Claude Code session's usage and the model of each turn", async () => {
    const result = await storeSession(
      {
        owner,
        format: "claude-code",
        session_id: "usage-whole",
        transcript: transcript("claude-usage.claude-code.jsonl"),
        encoding: "jsonl",
      },
      { store, formats, filter },
    );
    expect(result.status).toBe("stored");
    const [head] = await tracesOf("claude-code", "usage-whole");
    expect(head?.llm_calls).toEqual(golden("claude-usage.llm_calls.json"));
    expect(head?.llm_calls?.map((c) => c.model)).toEqual(["claude-opus-9", "claude-haiku-9"]);
    expect(head?.llm_calls?.[0]?.usage).toEqual({
      input_tokens: 1234,
      output_tokens: 56,
      cache_read_input_tokens: 789,
      cache_creation_input_tokens: 10,
    });
    // The error Claude Code shows as a reply was no model call.
    expect(namedCalls([head]).at(-1)).toBeNull();
  });

  it("keeps them when the log arrives in chunks", async () => {
    const log = transcript("claude-usage.claude-code.jsonl");
    const lines = log.split("\n");
    // Cut inside the first request: its text line in the head, its tool call in the chunk.
    const head = `${lines.slice(0, 2).join("\n")}\n`;
    const tail = lines.slice(2).join("\n");
    const first = await storeSession(
      {
        owner,
        format: "claude-code",
        session_id: "usage-chunks",
        transcript: head,
        encoding: "jsonl",
      },
      { store, formats, filter },
    );
    await storeSession(
      {
        owner,
        format: "claude-code",
        session_id: "usage-chunks",
        transcript: tail,
        encoding: "jsonl",
        offset: first.bytes_total,
      },
      { store, formats, filter },
    );
    const traces = await tracesOf("claude-code", "usage-chunks");
    expect(traces).toHaveLength(2);
    const whole = await storeSession(
      { owner, format: "claude-code", session_id: "usage-one", transcript: log, encoding: "jsonl" },
      { store, formats, filter },
    );
    expect(whole.status).toBe("stored");
    const ids = namedCalls(traces).map((c) => c?.id ?? null);
    expect(ids).toEqual(
      namedCalls(await tracesOf("claude-code", "usage-one")).map((c) => c?.id ?? null),
    );
    expect(ids).toEqual(["req_011CUsage0001", "req_011CUsage0001", "req_011CUsage0002", null]);
    expect(namedCalls(traces)[2]).toMatchObject({ model: "claude-haiku-9" });
  });

  it("stores a Codex rollout's token counts against the turns they count", async () => {
    await storeSession(
      {
        owner,
        format: "codex",
        session_id: "01a0ff74-0000-7ad0-83ee-000000000001",
        transcript: transcript("codex-usage.codex.jsonl"),
        encoding: "jsonl",
      },
      { store, formats, filter },
    );
    const [head] = await tracesOf("codex", "01a0ff74-0000-7ad0-83ee-000000000001");
    expect(head?.llm_calls).toEqual(golden("codex-usage.llm_calls.json"));
    expect(namedCalls([head]).map((c) => c?.model)).toEqual([
      "gpt-9-codex",
      "gpt-9-codex",
      "gpt-9-codex",
      "gpt-9-codex-mini",
    ]);
  });

  it("stores each pi response's model and usage, as pi counts them", async () => {
    const session = "01a1ea8c-0000-7000-8000-000000000004";
    const log = transcript("pi-usage.pi.jsonl");
    await storeSession(
      { owner, format: "pi", session_id: session, transcript: log, encoding: "jsonl" },
      { store, formats, filter },
    );
    const [head] = await tracesOf("pi", session);
    expect(head?.llm_calls).toEqual([
      {
        id: "d2000004",
        model: "claude-opus-9",
        provider: "anthropic",
        usage: {
          input_tokens: 12,
          output_tokens: 180,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 5200,
          cache_creation_1h_input_tokens: 5200,
          total_tokens: 5392,
        },
        stop_reason: "toolUse",
        request_id: "msg_01Usage0001",
      },
      {
        id: "d2000006",
        model: "claude-opus-9",
        provider: "anthropic",
        usage: {
          input_tokens: 40,
          output_tokens: 25,
          cache_read_input_tokens: 5200,
          cache_creation_input_tokens: 0,
          total_tokens: 5265,
        },
        stop_reason: "stop",
        request_id: "msg_01Usage0002",
      },
      {
        // The model the provider says answered, not the alias pi asked for.
        id: "d2000009",
        model: "gpt-9-2026-11-20",
        provider: "openai",
        usage: {
          input_tokens: 900,
          output_tokens: 60,
          cache_read_input_tokens: 4800,
          cache_creation_input_tokens: 0,
          reasoning_tokens: 32,
          total_tokens: 5760,
        },
        stop_reason: "toolUse",
        request_id: "resp_Usage0003",
      },
      {
        id: "d2000012",
        model: "gpt-9",
        provider: "openai",
        usage: {
          input_tokens: 150,
          output_tokens: 14,
          cache_read_input_tokens: 5632,
          cache_creation_input_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 5796,
        },
        stop_reason: "stop",
      },
    ]);
    // Thinking, text and tool call of one response name the same call; the failed request,
    // which wrote nothing, has no record and so no call.
    expect(namedCalls([head]).map((c) => c?.id)).toEqual([
      ...["d2000004", "d2000004", "d2000004"],
      "d2000006",
      ...["d2000009", "d2000009"],
      "d2000012",
    ]);
    // pi's input leaves the cache out for OpenAI too: 4,800 cached tokens are not taken off 900.
    const openai = head?.llm_calls?.[2] as LlmCall;
    expect(callCost({ ...openai, model: "gpt-5.5" }, "pi")).toBeCloseTo(
      callCost(
        {
          ...openai,
          model: "gpt-5.5",
          usage: { ...openai.usage, input_tokens: 900 + 4800 },
        },
        "codex",
      ) as number,
      9,
    );

    // In chunks, cut between two responses, the records name the same calls.
    const lines = log.split("\n");
    const first = await storeSession(
      {
        owner,
        format: "pi",
        session_id: "01a1ea8c-0000-7000-8000-000000000005",
        transcript: `${lines.slice(0, 7).join("\n")}\n`,
        encoding: "jsonl",
      },
      { store, formats, filter },
    );
    await storeSession(
      {
        owner,
        format: "pi",
        session_id: "01a1ea8c-0000-7000-8000-000000000005",
        transcript: lines.slice(7).join("\n"),
        encoding: "jsonl",
        offset: first.bytes_total,
      },
      { store, formats, filter },
    );
    const chunks = await tracesOf("pi", "01a1ea8c-0000-7000-8000-000000000005");
    expect(chunks).toHaveLength(2);
    expect(namedCalls(chunks)).toEqual(namedCalls([head]));
  });
});
