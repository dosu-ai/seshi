import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asTranscript } from "@seshi/formats";
import type { NormalizedRecord } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { COPILOT_CLI_FORMAT, promptsFromUserMessages } from "./index";

const SESSION = "4f0c2a7e-8b1d-4c3e-9f5a-6b7c8d9e0a1b";
const LOG = readFileSync(
  join(import.meta.dirname, "../testdata/transcripts/copilot-log.copilot-cli.jsonl"),
  "utf8",
);
const LINES = LOG.trimEnd().split("\n");

const records = (transcript: string, chunk?: { offset: number; session_id: string }) =>
  asTranscript(COPILOT_CLI_FORMAT.normalize(transcript, chunk)).records;
const text = (r: NormalizedRecord) => ("content" in r ? r.content : undefined);
const said = (all: readonly NormalizedRecord[]) => all.filter((r) => r.role === "user").map(text);

describe("Copilot CLI's log", () => {
  it("reads the person's prompts whether or not a userPromptSubmitted hook ran", () => {
    // The fixture's first turn ran with such a hook, the second without.
    expect(said(records(LOG))).toEqual([
      "Why does the leap-year test fail?",
      "Fix it, and have a subagent check the other date helpers.",
    ]);
    const hookless = `${LINES.filter((l) => !l.includes('"type":"hook.')).join("\n")}\n`;
    expect(said(records(hookless))).toEqual(said(records(LOG)));
  });

  it("does not take a subagent's instructions for the person's", () => {
    expect(said(records(LOG))).not.toContain(
      "List every helper in dates.py that assumes 365-day years.",
    );
    // The subagent's work stays in the session.
    expect(records(LOG).map(text)).toContain("dates.py:12:    return days // 365");
  });

  it("keeps every line's byte length, so a chunk normalizes as it does in the whole log", () => {
    const prepared = promptsFromUserMessages(LOG).split("\n");
    expect(prepared.map((l) => Buffer.byteLength(l, "utf8"))).toEqual(
      LOG.split("\n").map((l) => Buffer.byteLength(l, "utf8")),
    );
    for (const cut of [6, 15, 23]) {
      const first = `${LINES.slice(0, cut).join("\n")}\n`;
      const second = `${LINES.slice(cut).join("\n")}\n`;
      expect([
        ...records(first, { offset: 0, session_id: SESSION }),
        ...records(second, { offset: Buffer.byteLength(first, "utf8"), session_id: SESSION }),
      ]).toEqual(records(LOG, { offset: 0, session_id: SESSION }));
    }
  });

  it("names Copilot's version in the meta record", () => {
    expect(records(LOG)[0]).toMatchObject({ role: "meta", agent_version: "1.0.120" });
  });

  it("leaves a log with no prompt in it as it is", () => {
    const head = `${LINES.slice(0, 3).join("\n")}\n`;
    expect(promptsFromUserMessages(head)).toBe(head);
  });
});
