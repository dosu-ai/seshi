import { normalized } from "@seshi/formats/testing";
import { codePoints } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { CURSOR_FORMAT } from "./adapter";
import { capText, RESULT_MAX_CHARS } from "./results";
import { cursorToolSizes, hookCut } from "./tool-sizes";

const line = (row: unknown) => `${JSON.stringify(row)}\n`;
const call = (id: string) =>
  line({
    role: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Shell", input: { command: "big" } }] },
  });
const result = (id: string, content: string) =>
  line({ role: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });

describe("hookCut", () => {
  it("reads the marker capText puts in a result it cut", () => {
    const { text, cut } = capText("z".repeat(200_000));
    expect(cut).toBe(200_000 - RESULT_MAX_CHARS);
    // The kept text's length plus this is the original's.
    expect(text.length + hookCut(text)).toBe(200_000);
  });

  it("counts code points, and a cut smaller than its marker", () => {
    const emoji = `${"a".repeat(16_000)}${"😀".repeat(10_000)}${"b".repeat(16_000)}`;
    const kept = capText(emoji);
    expect(codePoints(kept.text) + hookCut(kept.text)).toBe(codePoints(emoji));
    const barely = capText("c".repeat(RESULT_MAX_CHARS + 1));
    expect(hookCut(barely.text)).toBeLessThan(0);
    expect(barely.text.length + hookCut(barely.text)).toBe(RESULT_MAX_CHARS + 1);
  });

  it("reads no marker where capText would not put one", () => {
    expect(hookCut("before\n[… 999 characters cut by seshi …]\nafter")).toBe(0);
    expect(hookCut("short")).toBe(0);
  });
});

describe("Cursor tool result sizes", () => {
  it("counts what the hooks cut on top of what normalization cut", () => {
    const original = "z".repeat(200_000);
    const log =
      line({ role: "user", message: { content: "run it" } }) +
      call("t1") +
      result("t1", capText(original).text) +
      call("t2") +
      result("t2", "small") +
      line({ role: "assistant", message: { content: [{ type: "text", text: "done" }] } });
    const tools = normalized(CURSOR_FORMAT, log).filter((r) => r.role === "tool") as {
      content: string;
      size?: { chars: number };
    }[];
    expect(tools.map((t) => t.size)).toEqual([{ chars: codePoints(original) }, { chars: 5 }]);
    expect(codePoints(tools[0]?.content ?? "")).toBeLessThanOrEqual(2_500);
  });

  it("reads nothing from a transcript no result was cut in", () => {
    expect(cursorToolSizes(call("t1") + result("t1", "small"))).toBeUndefined();
  });
});
