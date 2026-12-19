import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asTranscript } from "@seshi/formats";
import type { NormalizedRecord } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { DROID_FORMAT, droidAsClaude } from "./index";

const SESSION = "601ab5bf-c2ff-4805-8f1d-a33c1b66bc28";
const SUBAGENT = "4e61eb71-a405-4b43-b323-e13e3866a53e";
const read = (name: string) =>
  readFileSync(join(import.meta.dirname, `../testdata/transcripts/${name}.droid.jsonl`), "utf8");
// Recorded from Droid 1.29.0: a session that ran an explorer subagent, then edited a file.
const LOG = read("droid-session");
const LINES = LOG.trimEnd().split("\n");

const records = (transcript: string, chunk?: { offset: number; session_id: string }) =>
  asTranscript(DROID_FORMAT.normalize(transcript, chunk)).records;
const text = (r: NormalizedRecord) => ("content" in r ? r.content : undefined);
const users = (all: readonly NormalizedRecord[]) => all.filter((r) => r.role === "user");
const said = (all: readonly NormalizedRecord[]) =>
  users(all)
    .filter((r) => !("synthetic" in r))
    .map(text);

describe("Droid's log", () => {
  it("reads the person's prompts, and labels what Droid added to the conversation", () => {
    expect(said(records(LOG))).toEqual([
      "Use an explorer subagent to describe calc.py, then add subtract(a, b) and check it.",
    ]);
    // Its reminders to the model, and the background task's report.
    const added = users(records(LOG)).filter((r) => "synthetic" in r);
    expect(added.map((r) => String(text(r)).split("\n")[0])).toEqual([
      "<system-reminder>",
      "Background task completed.",
    ]);
  });

  it("labels a notice Droid shows the person, and reads nothing from a hook's run", () => {
    const notice = JSON.stringify({
      type: "message",
      id: "n1",
      timestamp: "2026-12-08T20:34:07.900Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "Model changed to Opus 5.5." }],
        systemNotice: true,
        visibility: "user_only",
      },
      seq: 3,
    });
    const at = LINES.findIndex((line) => line.includes('"interactionMode"'));
    const log = `${[...LINES.slice(0, at), notice, ...LINES.slice(at)].join("\n")}\n`;
    const added = users(records(log)).filter((r) => text(r) === "Model changed to Opus 5.5.");
    expect(added).toEqual([expect.objectContaining({ synthetic: true })]);
    expect(said(records(log))).toEqual(said(records(LOG)));
    // The SessionStart hook's run is a user message with no content.
    expect(LINES[1]).toContain('"hookEventName":"SessionStart"');
    expect(records(`${LINES[0]}\n${LINES[1]}\n`, { offset: 0, session_id: SESSION })).toEqual([]);
  });

  it("leaves a person's prompt quoting Droid's delimiter theirs, and labels a bare notice", () => {
    const user = (id: string, text: string, extra: object) =>
      `${JSON.stringify({ type: "message", id, timestamp: "2026-12-08T20:40:00.000Z", message: { role: "user", content: [{ type: "text", text }], ...extra }, seq: 30 })}\n`;
    const quoted = "Why does my copied log say ---BEGIN TASK FROM PARENT AGENT--- here?";
    const log =
      LOG +
      user("q1", quoted, { interactionMode: "auto" }) +
      user("n2", "Hook SessionStart failed: exit 1", { systemNotice: true });
    expect(said(records(log))).toContain(quoted);
    const notice = users(records(log)).find((r) => text(r) === "Hook SessionStart failed: exit 1");
    expect(notice).toMatchObject({ synthetic: true });
  });

  it("keeps each line's time, and the session's model and folder", () => {
    const all = records(LOG);
    expect(all[0]).toEqual(
      expect.objectContaining({
        role: "meta",
        source: "droid",
        model: "claude-opus-5-5",
        cwd: "/repo/calc",
      }),
    );
    const times = new Set(
      LINES.map((line) => JSON.parse(line).timestamp).filter((t): t is string => !!t),
    );
    for (const record of all.slice(1)) {
      expect(times).toContain("timestamp" in record ? record.timestamp : undefined);
    }
  });

  it("normalizes a chunk as it does inside the whole log", () => {
    const whole = records(LOG).slice(1);
    let offset = 0;
    for (const [i, line] of LINES.entries()) {
      const rest = `${LINES.slice(i).join("\n")}\n`;
      const chunk = records(rest, { offset, session_id: SESSION });
      expect(chunk, line.slice(0, 60)).toEqual(whole.slice(whole.length - chunk.length));
      offset += Buffer.byteLength(line, "utf8") + 1;
    }
  });

  it("names a subagent's parent from its first line, and no other's", () => {
    expect(DROID_FORMAT.parent?.(read("droid-subagent"))).toBe(SESSION);
    expect(DROID_FORMAT.parent?.(LOG)).toBeUndefined();
    expect(DROID_FORMAT.parent?.(`${LINES.slice(1).join("\n")}\n`)).toBeUndefined();
  });

  it("rewrites each line at its own byte length", () => {
    const rewritten = droidAsClaude(LOG).transcript.split("\n");
    expect(rewritten.map((l) => Buffer.byteLength(l))).toEqual(
      LOG.split("\n").map((l) => Buffer.byteLength(l)),
    );
    // A short notice with no id of its own: the one it is given still fits, and labels it.
    const notice = JSON.stringify({
      type: "message",
      timestamp: "2026-12-08T10:00:00.000Z",
      seq: 3,
      message: { role: "user", content: [{ type: "text", text: "ok" }], systemNotice: true },
    });
    const { transcript, labels } = droidAsClaude(notice);
    expect(Buffer.byteLength(transcript)).toBe(Buffer.byteLength(notice));
    const uuid = (JSON.parse(transcript) as { uuid: string }).uuid;
    expect(labels.get(uuid)).toEqual({ synthetic: true });
  });

  it("reads a subagent's log as a session of its own, its task from its parent Droid's", () => {
    const log = read("droid-subagent");
    const sub = records(log);
    expect(said(sub)).toEqual([]);
    const task = users(sub).filter((r) => String(text(r)).startsWith("# Task Tool Invocation"));
    expect(task).toEqual([expect.objectContaining({ synthetic: true })]);
    // In a chunk that starts at the task, without the session's first line, too.
    const lines = log.trimEnd().split("\n");
    const at = lines.findIndex((line) => line.includes("# Task Tool Invocation"));
    const offset = Buffer.byteLength(`${lines.slice(0, at).join("\n")}\n`);
    const chunk = records(`${lines.slice(at).join("\n")}\n`, { offset, session_id: SUBAGENT });
    expect(users(chunk)[0]).toMatchObject({ synthetic: true });
    expect(sub.at(-1)).toEqual(
      expect.objectContaining({
        role: "assistant",
        content: "calc.py defines one function, add(a, b), which returns a + b.",
      }),
    );
  });
});
