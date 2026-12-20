import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CaptureHost, hookHandler, keptSessionDir } from "@seshi/kit";
import type { LlmCall, NormalizedRecord, NormalizedTranscript } from "@seshi/model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CURSOR_FORMAT } from "./adapter";
import { cursorModel } from "./calls";
import { CURSOR_CAPTURE } from "./capture";
import { composeCursorTranscript, cursorComposer, WAIT_MS } from "./results";
import { redactCursorToolCalls } from "./tool-calls";
import { USAGE_LINE } from "./usage";

const HOOKS = join(import.meta.dirname, "../../testdata/hooks");
const STOP = JSON.parse(readFileSync(join(HOOKS, "stop.json"), "utf8")) as Record<string, unknown>;
const ID = STOP.conversation_id as string;
const LINES = readFileSync(join(HOOKS, "session-1", "transcript.jsonl"), "utf8")
  .trim()
  .split("\n");
/** A second prompt in the same conversation, as Cursor writes one. */
const PROMPT = JSON.stringify({
  role: "user",
  message: {
    content: [
      {
        type: "text",
        text: "<timestamp>Thursday, Nov 19, 2026, 1:20 PM (UTC-8)</timestamp>\n<user_query>\nAgain.\n</user_query>",
      },
    ],
  },
});
const REPLY = JSON.stringify({
  role: "assistant",
  message: { content: [{ type: "text", text: "Again done." }] },
});

/** What Cursor's `stop` hook sends with the tokens it reports, in the shape Cursor sends them. */
const TOKENS = {
  generation_id: "gen-1",
  model: "claude-opus-5-5-medium",
  input_tokens: 512000,
  output_tokens: 3500,
  cache_read_tokens: 450000,
  cache_write_tokens: 60000,
};

const AT = "2026-11-19T21:15:00.000Z";

let home: string;
let host: CaptureHost;
let transcript: string;
let n: number;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-cursor-usage-"));
  host = { env: {}, home, platform: "linux" };
  transcript = join(home, "transcript.jsonl");
  n = 0;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Runs the `stop` hook and writes what it keeps, as `seshi hook cursor stop` does. */
function stop(extra: Record<string, unknown>, at = AT) {
  const result = hookHandler(CURSOR_CAPTURE, "stop")?.parse(
    { ...STOP, transcript_path: transcript, ...extra },
    host,
  );
  expect(result?.captures).toHaveLength(1);
  const kept = result?.toolResult;
  if (!kept) return undefined;
  const dir = keptSessionDir(host, "cursor", kept.session.session_id) as string;
  mkdirSync(join(dir, "results"), { recursive: true });
  const name = `${String(++n).padStart(14, "0")}-test.json`;
  // The hook dates what it keeps.
  writeFileSync(join(dir, "results", name), JSON.stringify({ ...kept.entry, at }));
  return kept.entry;
}

const compose = (now?: number) =>
  readFileSync(composeCursorTranscript(ID, transcript, host, now), "utf8");
const normalize = (text: string, chunk?: { offset: number; session_id: string }) =>
  CURSOR_FORMAT.normalize(text, chunk) as NormalizedTranscript;
const named = (records: NormalizedRecord[]) =>
  records.map((r) => (r as { llm_call?: string }).llm_call);

describe("Cursor's token usage", () => {
  it("keeps nothing from a stop that reports no tokens, as Cursor's CLI sends it", () => {
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    expect(stop({})).toBeUndefined();
  });

  it("keeps a generation's usage with where the transcript ended", () => {
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    expect(stop(TOKENS)).toEqual({
      v: 1,
      event: "stop",
      id: "gen-1",
      model: "claude-opus-5-5-medium",
      usage: {
        input_tokens: 512000,
        output_tokens: 3500,
        cache_read_tokens: 450000,
        cache_write_tokens: 60000,
      },
      offset: Buffer.byteLength(`${LINES.join("\n")}\n`),
    });
  });

  it("puts the usage at the end of its turn, and makes it the turn's LLM call", () => {
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    stop(TOKENS);
    const first = compose();
    // Placed in the same upload as the turn: right after the lines the transcript held.
    expect(first.trim().split("\n").at(-1)).toContain(USAGE_LINE);
    appendFileSync(transcript, `${PROMPT}\n${REPLY}\n`);
    const text = compose();
    expect(text.startsWith(first)).toBe(true);

    const { records, llm_calls } = normalize(text);
    expect(llm_calls).toEqual([
      {
        id: "gen-1",
        model: "claude-opus-5-5",
        parameters: { reasoning_effort: "medium" },
        usage: {
          input_tokens: 512000,
          output_tokens: 3500,
          cache_read_input_tokens: 450000,
          cache_creation_input_tokens: 60000,
          total_tokens: 515500,
        },
        ended_at: AT,
      } satisfies LlmCall,
    ]);
    const second = records.findLastIndex((r) => r.role === "user");
    const turn = records.slice(0, second);
    expect(turn.filter((r) => r.role === "assistant").length).toBeGreaterThan(0);
    for (const r of turn) {
      const call = (r as { llm_call?: string }).llm_call;
      expect(call).toBe(r.role === "assistant" || r.role === "reasoning" ? "gen-1" : undefined);
    }
    // The next turn has no usage yet: its records name nothing.
    expect(named(records.slice(second))).toEqual([undefined, undefined]);
    // The usage line adds no record of its own.
    expect(records.length).toBe(
      (CURSOR_FORMAT.normalize(`${LINES.join("\n")}\n${PROMPT}\n${REPLY}\n`) as unknown[]).length,
    );
  });

  it("normalizes a chunk that holds the turn and its usage on its own", () => {
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    stop(TOKENS);
    const first = compose();
    appendFileSync(transcript, `${PROMPT}\n${REPLY}\n`);
    stop({ ...TOKENS, generation_id: "gen-2", input_tokens: 10, output_tokens: 5 });
    const text = compose();
    const chunk = text.slice(first.length);
    const { records, llm_calls } = normalize(chunk, {
      offset: Buffer.byteLength(first),
      session_id: ID,
    });
    expect(llm_calls?.map((c) => [c.id, c.usage?.output_tokens])).toEqual([["gen-2", 5]]);
    expect(named(records)).toEqual([undefined, "gen-2"]);
  });

  it("adds up the generations of one turn, ending when the last one did", () => {
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    const later = "2026-11-19T21:16:30.000Z";
    stop({ ...TOKENS, generation_id: "gen-1b", output_tokens: 4 }, later);
    stop(TOKENS);
    const { llm_calls } = normalize(compose());
    expect(llm_calls).toHaveLength(1);
    expect(llm_calls?.[0]?.id).toBe("gen-1b");
    expect(llm_calls?.[0]?.usage?.output_tokens).toBe(3504);
    expect(llm_calls?.[0]?.ended_at).toBe(later);
  });

  it("names a call without a generation id by when its usage was kept, unique across chunks", () => {
    const anonymous = { ...TOKENS, generation_id: "" };
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    stop(anonymous);
    const first = compose();
    appendFileSync(transcript, `${PROMPT}\n${REPLY}\n`);
    stop(anonymous, "2026-11-19T21:20:30.000Z");
    const second = compose().slice(first.length);
    const ids = [
      ...(normalize(first).llm_calls ?? []),
      ...(normalize(second, { offset: Buffer.byteLength(first), session_id: ID }).llm_calls ?? []),
    ].map((c) => c.id);
    expect(ids).toEqual([`cursor-usage-${AT}`, "cursor-usage-2026-11-19T21:20:30.000Z"]);
  });

  it("composes again when usage was kept while it composed", () => {
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    compose();
    expect(cursorComposer.current?.(ID, transcript, host)).toBe(true);
    stop(TOKENS);
    expect(cursorComposer.current?.(ID, transcript, host)).toBe(false);
    expect(compose()).toContain(USAGE_LINE);
    expect(cursorComposer.current?.(ID, transcript, host)).toBe(true);
  });

  it("places usage that does not say where the transcript ended after what is composed", () => {
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    stop({ ...TOKENS, transcript_path: join(home, "missing.jsonl") });
    expect(compose().trim().split("\n").at(-1)).toContain(USAGE_LINE);
  });

  it("waits for a transcript Cursor rewrote shorter, then places the usage after it", () => {
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    stop(TOKENS);
    writeFileSync(transcript, `${LINES.slice(0, 2).join("\n")}\n`);
    expect(compose(1_000)).not.toContain(USAGE_LINE);
    expect(compose(1_000 + WAIT_MS)).toContain(USAGE_LINE);
  });

  it("places usage kept before Cursor rewrote a composed transcript after what is composed", () => {
    writeFileSync(transcript, `${LINES.join("\n")}\n${PROMPT}\n${REPLY}\n`);
    compose();
    stop(TOKENS);
    // Rewritten: the usage's size points into the first turn of the new transcript.
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    expect(compose().trim().split("\n").at(-1)).toContain(USAGE_LINE);
  });

  it("keeps the usage line whole when tool calls are redacted", () => {
    writeFileSync(transcript, `${LINES.join("\n")}\n`);
    stop(TOKENS);
    const line = compose().trim().split("\n").at(-1) as string;
    expect(redactCursorToolCalls(`${line}\n`)).toBe(`${line}\n`);
  });

  it("names a model as the price table does, keeping its effort", () => {
    expect(cursorModel("claude-opus-5-5-medium")).toEqual({
      model: "claude-opus-5-5",
      effort: "medium",
    });
    expect(cursorModel("claude-opus-5-5")).toEqual({ model: "claude-opus-5-5" });
    expect(cursorModel("claude-opus-5-5-high-thinking")).toEqual({
      model: "claude-opus-5-5",
      effort: "high",
    });
    expect(cursorModel("auto-smart")).toEqual({ model: "auto-smart" });
  });
});
