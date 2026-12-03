import type { NormalizedRecord } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { CLAUDE_CODE_FORMAT, compactionSummaries } from "./index";

const at = (sec: number) => new Date(Date.UTC(2026, 10, 1, 10, 0, sec)).toISOString();
const base = { sessionId: "s1", cwd: "/repo", version: "2.1.0" };
const user = (uuid: string, content: string, sec: number, extra: object = {}) => ({
  ...base,
  type: "user",
  uuid,
  timestamp: at(sec),
  message: { role: "user", content },
  ...extra,
});
const said = (uuid: string, text: string, sec: number) => ({
  ...base,
  type: "assistant",
  uuid,
  timestamp: at(sec),
  requestId: `req_${uuid}`,
  message: {
    id: `msg_${uuid}`,
    role: "assistant",
    model: "claude-test",
    content: [{ type: "text", text }],
  },
});
const boundary = (sec: number) => ({
  ...base,
  type: "system",
  subtype: "compact_boundary",
  uuid: "b1",
  timestamp: at(sec),
  content: "Conversation compacted",
  compactMetadata: { trigger: "manual", preTokens: 1000 },
});
const jsonl = (rows: object[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

const before = [user("u1", "fix the login bug", 0), said("a1", "Looking at auth.ts", 1)];
const after = [
  boundary(2),
  user("c1", "This session is being continued from a previous conversation. Summary.", 3, {
    isCompactSummary: true,
  }),
  said("a2", "Continuing with the fix", 4),
  user("u2", "thanks", 5),
];

const recordsOf = (out: ReturnType<typeof CLAUDE_CODE_FORMAT.normalize>): NormalizedRecord[] =>
  Array.isArray(out) ? out : out.records;
const labelled = (records: NormalizedRecord[]) =>
  records.map((r) => {
    const { compaction, synthetic } = r as { compaction?: true; synthetic?: true };
    return [r.role, compaction ?? null, synthetic ?? null];
  });

describe("a Claude Code compaction", () => {
  it("labels the summary's record `compaction` and `synthetic`, and nothing else", () => {
    const records = recordsOf(CLAUDE_CODE_FORMAT.normalize(jsonl([...before, ...after])));
    expect(labelled(records)).toEqual([
      ["meta", null, null],
      ["user", null, null],
      ["assistant", null, null],
      ["user", true, true],
      ["assistant", null, null],
      ["user", null, null],
    ]);
    expect((records[3] as { content: string }).content).toContain("continued from a previous");
  });

  it("labels the summary the same in a chunk as in the whole log", () => {
    const head = jsonl(before);
    const tail = jsonl(after);
    const chunk = recordsOf(
      CLAUDE_CODE_FORMAT.normalize(tail, {
        offset: new TextEncoder().encode(head).length,
        session_id: "s1",
      }),
    );
    const whole = recordsOf(CLAUDE_CODE_FORMAT.normalize(head + tail));
    expect(chunk).toEqual(whole.slice(1 + 2));
  });

  it("labels only a user row with the flag true and a uuid", () => {
    const rows = [
      ...before,
      user("f1", "flag false", 2, { isCompactSummary: false }),
      { ...said("f2", "an assistant row with the flag", 3), isCompactSummary: true },
      { ...user("f3", "no uuid", 4, { isCompactSummary: true }), uuid: undefined },
      user("c1", "the summary", 5, { isCompactSummary: true }),
      said("a2", "go on", 6),
    ];
    expect([...compactionSummaries(jsonl(rows)).labels.keys()]).toEqual(["c1"]);
  });

  it("leaves a log without one as it was", () => {
    const text = jsonl([...before, user("u2", "isCompactSummary is just text here", 2)]);
    expect(compactionSummaries(text).labels.size).toBe(0);
    const records = recordsOf(CLAUDE_CODE_FORMAT.normalize(text));
    expect(labelled(records).every(([, c, s]) => c === null && s === null)).toBe(true);
  });
});
