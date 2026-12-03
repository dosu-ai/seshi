import { describe, expect, it } from "vitest";
import { GEMINI_CLI_FORMAT, replayGeminiLog } from "./index";

const META = {
  sessionId: "7b1d2c3e-4f50-4a61-8b72-93a4b5c6d7e8",
  projectHash: "5f0c8a1e9b2d4c6f",
  startTime: "2026-11-20T10:00:00.000Z",
  lastUpdated: "2026-11-20T10:00:00.000Z",
  kind: "main",
};
const user = (id: string, text: string) => ({ id, type: "user", content: [{ text }] });
const gemini = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "gemini",
  content: text,
  model: "gemini-2.5-pro",
  ...extra,
});
const log = (...lines: unknown[]) => lines.map((line) => JSON.stringify(line)).join("\n");
const replayed = (...lines: unknown[]) =>
  JSON.parse(replayGeminiLog(log(...lines))) as {
    summary?: string;
    lastUpdated?: string;
    messages: { id: string; content: unknown; toolCalls?: { id: string; result: unknown }[] }[];
  };
const ids = (...lines: unknown[]) => replayed(...lines).messages.map((m) => m.id);

describe("Gemini CLI's session log (since v0.39)", () => {
  it("keeps a message written again in its place, with its last version", () => {
    const doc = replayed(
      META,
      user("u1", "hi"),
      gemini("g1", "", { toolCalls: [{ id: "t1", name: "ls", args: {}, result: null }] }),
      user("u2", "next"),
      gemini("g1", "", { toolCalls: [{ id: "t1", name: "ls", args: {}, result: "a b" }] }),
    );
    expect(doc.messages.map((m) => m.id)).toEqual(["u1", "g1", "u2"]);
    expect(doc.messages[1]?.toolCalls?.[0]?.result).toBe("a b");
  });

  it("drops a message and all after it on $rewindTo, and everything for an unknown id", () => {
    const start = [META, user("u1", "a"), gemini("g1", "b"), user("u2", "c"), gemini("g2", "d")];
    expect(ids(...start, { $rewindTo: "u2" })).toEqual(["u1", "g1"]);
    expect(ids(...start, { $rewindTo: "gone" }, user("u3", "e"))).toEqual(["u3"]);
  });

  it("applies $patch: content, tool results, removals and a new order", () => {
    const doc = replayed(
      META,
      user("u1", "a"),
      gemini("g1", "draft", { toolCalls: [{ id: "t1", name: "ls", args: {}, result: null }] }),
      user("u2", "b"),
      gemini("g2", "c"),
      { $patch: { id: "g1", content: "final", toolCalls: [{ id: "t1", result: "a b" }] } },
      { $patch: { updates: [{ id: "u2", content: [{ text: "b2" }] }], removeIds: ["g2"] } },
      { $patch: { orderIds: ["u2", "g1"] } },
    );
    expect(doc.messages.map((m) => m.id)).toEqual(["u1", "u2", "g1"]);
    expect(doc.messages[1]?.content).toEqual([{ text: "b2" }]);
    expect(doc.messages[2]?.content).toBe("final");
    expect(doc.messages[2]?.toolCalls?.[0]?.result).toBe("a b");
  });

  it("merges $set into the metadata, and a $set of messages replaces them all", () => {
    const doc = replayed(META, user("u1", "a"), {
      $set: { summary: "s", messages: [user("u9", "z")] },
    });
    expect(doc.summary).toBe("s");
    expect(doc.messages.map((m) => m.id)).toEqual(["u9"]);
  });

  it("skips a line it cannot read, such as the last one while it is written", () => {
    const partial = `${log(META, user("u1", "a"))}\n{"id":"g`;
    expect(JSON.parse(replayGeminiLog(partial)).messages).toEqual([user("u1", "a")]);
  });

  it("leaves a document from before v0.39, and text with no metadata line, as they are", () => {
    const document = JSON.stringify({ ...META, messages: [user("u1", "a")] }, null, 2);
    expect(replayGeminiLog(document)).toBe(document);
    const stray = log(user("u1", "a"));
    expect(replayGeminiLog(stray)).toBe(stray);
  });

  it("normalizes a log and a document to the same records", () => {
    const lines = [META, user("u1", "Why?"), gemini("g1", "Because.")];
    const document = JSON.stringify({ ...META, messages: lines.slice(1) });
    expect(GEMINI_CLI_FORMAT.normalize(log(...lines))).toEqual(
      GEMINI_CLI_FORMAT.normalize(document),
    );
  });

  it("takes whole logs only, at revision 2", () => {
    expect(GEMINI_CLI_FORMAT.chunkable).toBe(false);
    expect(GEMINI_CLI_FORMAT.version?.startsWith("2+")).toBe(true);
  });
});
