import { base64Bytes, codePoints, originalChars, withToolSizes } from "@seshi/formats";
import { type NormalizedRecord, parseTrace, validateRecords } from "@seshi/model";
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

// 3 bytes per 4 base64 characters: 300 bytes, and 200 more with one padding character less.
const PNG = "A".repeat(400);
const PDF = `${"B".repeat(268)}==`;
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
    // head-tail, the default: the marker after the larger half of what was kept.
    expect(originalChars(`${"a".repeat(51)}${marker}${"b".repeat(50)}`)).toBe(1_001);
    // head: the marker at the end.
    expect(originalChars(`${"a".repeat(100)}${marker}`)).toBe(1_000);
  });

  it("does not read the marker's words elsewhere in a tool's output as a cut", () => {
    const text = `${"a".repeat(10)}\n… [truncated, 900 more chars]${"b".repeat(50)}`;
    expect(originalChars(text)).toBe(codePoints(text));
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
  it("sets a size on tool results only, with bytes when the call had binary parts", () => {
    const records = [
      { role: "user", content: "hi", timestamp: at(1) },
      { role: "tool", tool_call_id: "a", content: "abc", timestamp: at(2) },
      { role: "tool", tool_call_id: "b", content: "[image]", timestamp: at(3) },
    ] as NormalizedRecord[];
    const out = withToolSizes(records, new Map([["b", 1_234]]));
    expect(out[0]).toEqual(records[0]);
    expect((out[1] as Tool).size).toEqual({ chars: 3 });
    expect((out[2] as Tool).size).toEqual({ chars: 7, bytes: 1_234 });
  });
});

describe("tool result sizes from a Claude Code log", () => {
  const outcome = normalize(FORMATS, { source: "claude-code", transcript: LOG });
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
    const first = normalize(FORMATS, { source: "claude-code", transcript: head });
    const rest = normalize(FORMATS, {
      source: "claude-code",
      transcript: tail,
      chunk: { offset: Buffer.byteLength(head), session_id: "sess-sizes" },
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
