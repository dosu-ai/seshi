import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asTranscript } from "@seshi/formats";
import type { NormalizedRecord } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { GROK_FORMAT } from "./index";
import { redactGrokToolCalls } from "./tool-calls";

const LOG = readFileSync(
  join(import.meta.dirname, "../testdata/transcripts/grok-session.grok.jsonl"),
  "utf8",
);
const records = (text: string) => asTranscript(GROK_FORMAT.normalize(text)).records;
const text = (r: NormalizedRecord) => ("content" in r ? r.content : undefined);

describe("grok's redact_tool_calls pass", () => {
  const redacted = redactGrokToolCalls(LOG);

  it("keeps one line for each, each still JSON", () => {
    expect(redacted.split("\n")).toHaveLength(LOG.split("\n").length);
    for (const line of redacted.split("\n").filter((l) => l.trim() !== "")) JSON.parse(line);
  });

  it("leaves no tool input or output, its bytes included", () => {
    // The model's replies name login.ts themselves; the commands and the file's text are the tools'.
    for (const secret of ["ls && cat login.ts", "export function login", "missing.txt"]) {
      expect(redacted, secret).not.toContain(secret);
    }
    // A command's output is a list of byte values in grok's own record: "login" spelled in bytes.
    expect(redacted).not.toContain("108,111,103,105,110");
  });

  it("keeps what the person and the model said, and how each call ended", () => {
    const all = records(redacted);
    const prompts = all.filter((r) => r.role === "user" && !("synthetic" in r)).map(text);
    expect(prompts[0]).toContain("Where is the login handler?");
    expect(all.filter((r) => r.role === "assistant" && typeof text(r) === "string").length).toBe(3);
    const results = all.filter((r) => r.role === "tool");
    expect(results.map((r) => text(r))).toEqual(results.map(() => "[redacted:tool-call]"));
    expect(results.map((r) => ("ok" in r ? r.ok : undefined))).toEqual([
      false,
      undefined,
      undefined,
      undefined,
    ]);
    // grok's note to the model quotes the subagent's report: gone too, still marked grok's.
    expect(all.filter((r) => "synthetic" in r).map(text)).toEqual([
      "<system-reminder>\n[redacted:tool-call]",
    ]);
  });

  const prompt = (content: unknown, meta?: Record<string, unknown>) =>
    `${JSON.stringify({
      timestamp_us: 1_797_294_300_000_000,
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "user_message_chunk", content, ...(meta ? { _meta: meta } : {}) },
      },
    })}\n`;
  const said = (out: string) => JSON.parse(out).params.update.content;

  it("blanks grok's note to the model in a list of content too", () => {
    const out = redactGrokToolCalls(
      prompt([{ type: "text", text: "<system-reminder>\nThe task printed: hunter2" }]),
    );
    expect(out).not.toContain("hunter2");
    expect(out).toContain("<system-reminder>");
  });

  it("blanks a note to the model later in the person's text, keeping the text around it", () => {
    const text =
      "Fix the build.\n<system-reminder>\nThe task printed: hunter2\n</system-reminder>\nThanks.";
    expect(said(redactGrokToolCalls(prompt({ type: "text", text })))).toEqual({
      type: "text",
      text: "Fix the build.\n<system-reminder>[redacted:tool-call]</system-reminder>\nThanks.",
    });
  });

  it("blanks a note to the model whole past a closing tag it quotes", () => {
    // A note's tool output (a grep hit) can quote the tag that closes it.
    const quoted = 'src.ts: const close = "</system-reminder>"; SECRET=hunter2';
    const note = `<system-reminder>\nTask output:\n${quoted}\n</system-reminder>`;
    const blanked = "<system-reminder>[redacted:tool-call]</system-reminder>";
    for (const [text, kept] of [
      [note, "<system-reminder>\n[redacted:tool-call]"],
      [`Look.\n${note}\nThanks.`, `Look.\n${blanked}\nThanks.`],
      // A note after the last one grok closed is blanked to the end.
      [
        `Look.\n${note}\nThanks.\n<system-reminder>\nSECRET=hunter2`,
        `Look.\n${blanked}\nThanks.\n<system-reminder>[redacted:tool-call]`,
      ],
      ["Look.\n<system-reminder>\nSECRET=hunter2", "Look.\n<system-reminder>[redacted:tool-call]"],
      // Left open, a note's quoted closing tag is not where it ends.
      [
        "Look.\n<system-reminder>\nTask output: grep: '</system-reminder>' SECRET=hunter2",
        "Look.\n<system-reminder>[redacted:tool-call]",
      ],
      // A note runs on unless its last closing tag stands on a line of its own, as grok's does:
      // not after a quoted one, a bare CR or a line separator.
      [
        "Look. <system-reminder>cat:\n</system-reminder>\nSECRET=hunter2 </system-reminder>\nThanks.",
        "Look. <system-reminder>[redacted:tool-call]",
      ],
      [
        "Look.\n<system-reminder>\nTask output:\nREADME.md:3:</system-reminder>\nSECRET=hunter2",
        "Look.\n<system-reminder>[redacted:tool-call]",
      ],
      [
        "Look.\n<system-reminder>\nout\r</system-reminder>\rSECRET=hunter2",
        "Look.\n<system-reminder>[redacted:tool-call]",
      ],
      [
        "Look.\n<system-reminder>\nout\u2028</system-reminder>\u2028SECRET=hunter2",
        "Look.\n<system-reminder>[redacted:tool-call]",
      ],
      // A note after blank space opens the text all the same.
      [`\n${note}\nThanks.`, "<system-reminder>\n[redacted:tool-call]"],
      [
        "\n<system-reminder>\ngrep: '</system-reminder>' SECRET=hunter2",
        "<system-reminder>\n[redacted:tool-call]",
      ],
    ]) {
      expect(said(redactGrokToolCalls(prompt({ type: "text", text })))).toEqual({
        type: "text",
        text: kept,
      });
    }
  });

  it("blanks a prompt grok flags as its own, a note or not", () => {
    const meta = { modelId: "m", promptIndex: 1, hideFromScrollback: true, syntheticPrompt: true };
    for (const [text, kept] of [
      ["Background command finished: SECRET=hunter2", "[redacted:tool-call]"],
      [
        "<system-reminder>\nout\n</system-reminder>\nSECRET=hunter2",
        "<system-reminder>\n[redacted:tool-call]",
      ],
    ]) {
      const out = redactGrokToolCalls(prompt([{ type: "text", text }], meta));
      expect(said(out)).toEqual([{ type: "text", text: kept }]);
      expect(JSON.parse(out).params.update._meta).toEqual(meta);
    }
  });

  it("blanks a note in a prompt that is a string or a wrapped block too", () => {
    const text = "Look.\n<system-reminder>\nSECRET=hunter2\n</system-reminder>";
    const kept = "Look.\n<system-reminder>[redacted:tool-call]</system-reminder>";
    expect(said(redactGrokToolCalls(prompt(text)))).toBe(kept);
    expect(
      said(redactGrokToolCalls(prompt({ type: "content", content: { type: "text", text } }))),
    ).toEqual({ type: "content", content: { type: "text", text: kept } });
  });

  it("keeps a prompt's text, images and links to files, and blanks any other block", () => {
    const image = { type: "image", mimeType: "image/png", data: "iVBORw0K" };
    const link = { type: "resource_link", uri: "file:///app/login.ts", name: "login.ts" };
    const out = redactGrokToolCalls(
      prompt([
        { type: "text", text: "See these.", annotations: { note: "hunter2" } },
        image,
        link,
        { type: "audio", mimeType: "audio/wav", data: "aHVudGVyMg==" },
        { kind: "text", text: "hunter2" },
      ]),
    );
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("aHVudGVyMg==");
    expect(said(out)).toEqual([
      { type: "text", text: "See these.", annotations: "[redacted:tool-call]" },
      image,
      link,
      { type: "audio", mimeType: "[redacted:tool-call]", data: "[redacted:tool-call]" },
      { kind: "[redacted:tool-call]", text: "[redacted:tool-call]" },
    ]);
  });

  it("keeps only what a message chunk's _meta says of the chunk itself", () => {
    const meta = { modelId: "m", promptIndex: 0, attachments: [{ text: "hunter2" }] };
    const reply = JSON.stringify({
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done." },
          _meta: { modelId: "m", toolOutput: "hunter2" },
        },
      },
    });
    const out = redactGrokToolCalls(`${prompt({ type: "text", text: "hi" }, meta)}${reply}\n`);
    expect(out).not.toContain("hunter2");
    const [asked, answered] = out
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(asked.params.update._meta).toEqual({
      modelId: "m",
      promptIndex: 0,
      attachments: "[redacted:tool-call]",
    });
    expect(answered.params.update._meta).toEqual({
      modelId: "m",
      toolOutput: "[redacted:tool-call]",
    });
  });

  it("blanks an attached file's contents, keeping which file it was", () => {
    const uri = "file:///app/.env";
    const out = redactGrokToolCalls(
      prompt([
        { type: "text", text: "What is in these?" },
        { type: "resource", resource: { uri, mimeType: "text/plain", text: "TOKEN=hunter2" } },
        { type: "resource", resource: { uri: "file:///app/key.bin", blob: "aHVudGVyMg==" } },
      ]),
    );
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("aHVudGVyMg==");
    expect(said(out)).toEqual([
      { type: "text", text: "What is in these?" },
      {
        type: "resource",
        resource: { uri, mimeType: "text/plain", text: "[redacted:tool-call]" },
      },
      { type: "resource", resource: { uri: "file:///app/key.bin", blob: "[redacted:tool-call]" } },
    ]);
  });
});
