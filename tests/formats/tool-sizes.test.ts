import { base64Bytes, withToolSizes } from "@seshi/formats";
import {
  codePoints,
  type NormalizedRecord,
  originalChars,
  parseTrace,
  validateRecords,
} from "@seshi/model";
import { normalizeTranscript as normalize } from "@seshi/pipeline";
import { buildFormats } from "seshi/integrations";
import { describe, expect, it } from "vitest";

const FORMATS = buildFormats();

const line = (row: Record<string, unknown>) => `${JSON.stringify(row)}\n`;
const at = (s: number) => `2026-09-01T00:00:${String(s).padStart(2, "0")}.000Z`;
const base = { sessionId: "sess-sizes", version: "2.1.326" };
const user = (s: number, content: unknown) =>
  line({
    ...base,
    type: "user",
    uuid: `u${s}`,
    timestamp: at(s),
    message: { role: "user", content },
  });
const assistant = (s: number, content: unknown[]) =>
  line({
    ...base,
    type: "assistant",
    uuid: `a${s}`,
    timestamp: at(s),
    message: { role: "assistant", model: "claude-x", content },
  });
const toolUse = (id: string, name: string) => ({ type: "tool_use", id, name, input: { q: id } });

// 3 bytes per 4 base64 characters: 300 bytes, and 200 more (268 characters, one padding).
const PNG = "A".repeat(400);
const PDF = `${"B".repeat(267)}=`;
const BIG = `${"x".repeat(30_000)}é😀\n${"tail ".repeat(2_000)}`;

const LOG =
  user(1, "Look around") +
  assistant(2, [toolUse("toolu_big", "Bash"), toolUse("toolu_small", "Read")]) +
  user(3, [
    { type: "tool_result", tool_use_id: "toolu_big", content: BIG },
    { type: "tool_result", tool_use_id: "toolu_small", content: "short" },
  ]) +
  assistant(4, [toolUse("toolu_shot", "Screenshot")]) +
  user(5, [
    {
      type: "tool_result",
      tool_use_id: "toolu_shot",
      content: [
        { type: "text", text: "captured" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: PDF } },
      ],
    },
  ]) +
  assistant(6, [{ type: "text", text: "Done." }]);

type Tool = { role: "tool"; tool_call_id: string; content: string; size?: unknown };
const tools = (records: readonly NormalizedRecord[]) =>
  Object.fromEntries(
    records.filter((r) => r.role === "tool").map((r) => [(r as Tool).tool_call_id, r as Tool]),
  );

describe("originalChars", () => {
  it("is the length of a result that was not cut", () => {
    expect(originalChars("short")).toBe(5);
    expect(originalChars("😀é")).toBe(2);
  });

  it("adds back what the truncation marker says was left out", () => {
    const marker = "\n… [truncated, 900 more chars]";
    const cutTo = (text: string) => originalChars(text, codePoints(text));
    // head-tail, the default: the marker after the larger half of what was kept.
    expect(cutTo(`${"a".repeat(51)}${marker}${"b".repeat(50)}`)).toBe(1_001);
    // head: the marker at the end.
    expect(cutTo(`${"a".repeat(100)}${marker}`)).toBe(1_000);
  });

  it("does not read the marker's words elsewhere in a tool's output as a cut", () => {
    const text = `${"a".repeat(10)}\n… [truncated, 900 more chars]${"b".repeat(50)}`;
    expect(originalChars(text, codePoints(text))).toBe(codePoints(text));
  });

  it("does not read a marker in a short output, which the library did not cut", () => {
    // The marker where a cut would put it, but in a result well under the limit.
    const short = "ok\n… [truncated, 1000 more chars]";
    expect(originalChars(short)).toBe(codePoints(short));
    const middle = `${"a".repeat(51)}\n… [truncated, 900 more chars]${"b".repeat(50)}`;
    expect(originalChars(middle)).toBe(codePoints(middle));
  });

  it("reads a result full of marker-shaped text once", () => {
    const marker = "\n… [truncated, 9 more chars]";
    const text = marker.repeat(Math.floor(200_000 / marker.length));
    const started = performance.now();
    originalChars(text, codePoints(text));
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("does not read a marker past the limit as a cut", () => {
    const text = `${"a".repeat(3_000)}\n… [truncated, 900 more chars]`;
    expect(originalChars(text)).toBe(codePoints(text));
  });
});

describe("base64Bytes", () => {
  it("decodes the length, padding and whitespace aside", () => {
    expect(base64Bytes("AAAA")).toBe(3);
    expect(base64Bytes("AAA=")).toBe(2);
    expect(base64Bytes("AA==")).toBe(1);
    expect(base64Bytes("AA\nAA")).toBe(3);
    expect(base64Bytes("")).toBe(0);
  });
});

describe("withToolSizes", () => {
  it("sets a size on tool results only, with what the source says of each", () => {
    const records = [
      { role: "user", content: "hi", timestamp: at(1) },
      { role: "tool", tool_call_id: "a", content: "abc", timestamp: at(2) },
      { role: "tool", tool_call_id: "b", content: "[image]", timestamp: at(3) },
      { role: "tool", tool_call_id: "c", content: "kept", timestamp: at(4) },
    ] as NormalizedRecord[];
    const out = withToolSizes(
      records,
      new Map([
        ["b", [{ bytes: 1_234 }]],
        ["c", [{ cut: 96 }]],
      ]),
      null,
    );
    expect(out[0]).toEqual(records[0]);
    expect((out[1] as Tool).size).toEqual({ chars: 3 });
    expect((out[2] as Tool).size).toEqual({ chars: 7, bytes: 1_234 });
    expect((out[3] as Tool).size).toEqual({ chars: 100 });
  });

  it("gives a repeated call id's n-th result the n-th entry, as the library renames them", () => {
    const records = [
      { role: "tool", tool_call_id: "x", content: "[image]", timestamp: at(1) },
      { role: "tool", tool_call_id: "x__2", content: "[image]", timestamp: at(2) },
    ] as NormalizedRecord[];
    const out = withToolSizes(records, new Map([["x", [{ bytes: 300 }, { bytes: 500 }]]]), null);
    expect(out.map((r) => (r as Tool).size)).toEqual([
      { chars: 7, bytes: 300 },
      { chars: 7, bytes: 500 },
    ]);
  });
});

describe("tool results kept whole", () => {
  const big = (max_tool_chars?: number | null) =>
    tools(
      normalize(FORMATS, {
        source: "claude-code",
        transcript: LOG,
        ...(max_tool_chars === undefined ? {} : { hints: { max_tool_chars } }),
      }).records,
    ).toolu_big as Tool;

  it("keeps a result under the default cap whole", () => {
    expect(big().content).toBe(BIG);
    expect(big().size).toEqual({ chars: codePoints(BIG) });
  });

  it("keeps a result whole with no cap", () => {
    expect(big(null).content).toBe(BIG);
  });

  it("cuts a result past the cap to its head and tail, and counts the whole", () => {
    const cut = big(10_000);
    expect(codePoints(cut.content)).toBeLessThanOrEqual(10_000);
    expect(cut.content).toContain("[truncated,");
    expect(cut.size).toEqual({ chars: codePoints(BIG) });
  });
});

/** A cap low enough to cut the log's big result. */
const HINTS = { max_tool_chars: 2_500 };

describe("tool result sizes from a Claude Code log", () => {
  const outcome = normalize(FORMATS, { source: "claude-code", transcript: LOG, hints: HINTS });
  const { records } = outcome;
  const llm_calls = outcome.empty ? undefined : outcome.llm_calls;
  const byId = tools(records);

  it("records the original size of a result normalization cut", () => {
    const big = byId.toolu_big as Tool;
    expect(codePoints(big.content)).toBeLessThanOrEqual(2_500);
    expect(big.content).toContain("[truncated,");
    expect(big.size).toEqual({ chars: codePoints(BIG) });
  });

  it("records the length of a result that fit", () => {
    expect((byId.toolu_small as Tool).size).toEqual({ chars: 5 });
  });

  it("records the decoded bytes of images and documents", () => {
    const shot = byId.toolu_shot as Tool;
    expect(shot.content).toContain("[image]");
    expect(shot.size).toEqual({ chars: codePoints(shot.content), bytes: 300 + 200 });
  });

  it("keeps the sizes through the stored trace, on records and tool result events", () => {
    const trace = parseTrace(records, { llm_calls });
    const events = trace.events.filter((e) => e.role === "tool_result");
    expect(events.map((e) => [e.tool_call_id, e.size])).toEqual([
      ["toolu_big", { chars: codePoints(BIG) }],
      ["toolu_small", { chars: 5 }],
      ["toolu_shot", { chars: codePoints((byId.toolu_shot as Tool).content), bytes: 500 }],
    ]);
  });

  it("gives the same sizes when the log arrives in chunks", () => {
    // Cut after the first results, so the screenshot's arrives in a chunk.
    const lines = LOG.split("\n");
    const head = `${lines.slice(0, 3).join("\n")}\n`;
    const tail = lines.slice(3).join("\n");
    const first = normalize(FORMATS, { source: "claude-code", transcript: head, hints: HINTS });
    const rest = normalize(FORMATS, {
      source: "claude-code",
      transcript: tail,
      chunk: { offset: Buffer.byteLength(head), session_id: "sess-sizes" },
      hints: HINTS,
    });
    expect(tools([...first.records, ...rest.records])).toEqual(byId);
  });
});

describe("size on stored records", () => {
  const tool = (size: unknown) => [
    { role: "meta", source: "claude-code" },
    { role: "user", content: "hi", timestamp: at(1) },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "t", name: "Bash", args: "{}" }],
      timestamp: at(2),
    },
    { role: "tool", tool_call_id: "t", content: "x", timestamp: at(3), size },
  ];

  it("is kept when it is well formed", () => {
    const trace = parseTrace(tool({ chars: 10, bytes: 4 }));
    expect(trace.records[3]).toMatchObject({ size: { chars: 10, bytes: 4 } });
  });

  it.each([[{ bytes: 1 }], [{ chars: -1 }], [{ chars: 1.5 }], [{ chars: 1, extra: 2 }], ["10"]])(
    "refuses %j",
    (size) => {
      expect(() => parseTrace(tool(size))).toThrow(/size/);
    },
  );

  it("is not part of plain trajectory-v1 records", () => {
    expect(validateRecords(tool({ chars: 10 }))[3]).not.toHaveProperty("size");
  });
});

describe("tool result sizes with repeated call ids", () => {
  const shot = (id: string, data: string) => ({
    type: "tool_result",
    tool_use_id: id,
    content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
  });
  it("puts each result's bytes on the record the library pairs it with, counted once", () => {
    const log =
      user(1, "Two screenshots") +
      assistant(2, [toolUse("toolu_dup", "Screenshot")]) +
      user(3, [shot("toolu_dup", "A".repeat(400))]) +
      // The same result line written twice. The library pairs the n-th result of an id with its
      // n-th call, so the copy answers the second call and the last result is dropped.
      user(4, [shot("toolu_dup", "A".repeat(400))]) +
      assistant(5, [toolUse("toolu_dup", "Screenshot")]) +
      user(6, [shot("toolu_dup", "A".repeat(800))]) +
      assistant(7, [{ type: "text", text: "Done." }]);
    const { records } = normalize(FORMATS, { source: "claude-code", transcript: log });
    const results = records.filter((r) => r.role === "tool") as Tool[];
    expect(results.map((r) => [r.tool_call_id, r.size])).toEqual([
      ["toolu_dup", { chars: 7, bytes: 300 }],
      ["toolu_dup__2", { chars: 7, bytes: 300 }],
    ]);
  });
});

describe("tool result sizes after redaction", () => {
  const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz012345";
  const log =
    user(1, "Check config") +
    assistant(2, [
      { type: "tool_use", id: "toolu_env", name: "Read", input: { file_path: "/repo/.env" } },
      { type: "tool_use", id: "toolu_log", name: "Bash", input: { command: "cat log" } },
      { type: "tool_use", id: "toolu_long", name: "Bash", input: { command: "cat big" } },
    ]) +
    user(3, [
      { type: "tool_result", tool_use_id: "toolu_env", content: `API_KEY=${"s".repeat(5_000)}` },
      { type: "tool_result", tool_use_id: "toolu_log", content: `token ${TOKEN} ok` },
      {
        type: "tool_result",
        tool_use_id: "toolu_long",
        content: `token ${TOKEN} ${"y".repeat(10_000)}`,
      },
    ]) +
    assistant(4, [{ type: "text", text: "Done." }]);
  const { records } = normalize(FORMATS, { source: "claude-code", transcript: log, hints: HINTS });
  const byId = tools(records);

  it("records no size for a withheld result", () => {
    const env = byId.toolu_env as Tool & { withheld?: string };
    expect(env.withheld).toBe("sensitive-file");
    expect(env).not.toHaveProperty("size");
  });

  it("counts a redacted result's size from its redacted text", () => {
    const log = byId.toolu_log as Tool;
    expect(log.content).not.toContain(TOKEN);
    expect(log.size).toEqual({ chars: codePoints(log.content) });
  });

  it("keeps what the cut left out when redaction changes a cut result", () => {
    const long = byId.toolu_long as Tool;
    expect(long.content).not.toContain(TOKEN);
    expect(long.content).toContain("[truncated,");
    // The cut still counts; the token counts as its redaction marker.
    const unredacted = codePoints(`token ${TOKEN} ${"y".repeat(10_000)}`);
    const marker = "[redacted:github-token]";
    expect(long.size).toEqual({ chars: unredacted - TOKEN.length + marker.length });
  });
});
