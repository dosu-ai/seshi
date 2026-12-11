import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asTranscript, BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readDevinSession } from "./db";
import { DEVIN_FORMAT } from "./index";
import { devinDataDir } from "./paths";
import { devinFixture, writeDevinDb } from "./testing";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-devin-"));
  const host = { env: {}, home, platform: "darwin" as const };
  writeDevinDb(join(devinDataDir(host), "sessions.db"), [devinFixture("dawn-lilac")]);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const registry = new FormatRegistry([...BUILTIN_FORMATS, DEVIN_FORMAT]);
const KEY = "dawn-lilac.0123abcd";
const document = () => readDevinSession({ env: {}, home, platform: "darwin" }, KEY).transcript;

type Records = { role: string; [key: string]: unknown }[];

it("files a rebuilt session under devin, its subagent as a session of its own under it", () => {
  const split = registry.split("devin", document(), KEY);
  expect(split?.sessions.map((s) => [s.session_key, s.parent_session_id])).toEqual([
    [`${KEY}/95c17052`, KEY],
  ]);
  const normalized = (text: string) =>
    asTranscript(registry.normalize({ source: "devin", transcript: text }) as never) as unknown as {
      records: Records;
      llm_calls?: unknown[];
    };
  const parent = normalized(split?.transcript ?? "");
  expect(parent.records[0]).toMatchObject({ role: "meta", source: "devin" });
  expect(parent.records.filter((r) => r.role === "user").map((r) => r.content)).toEqual([
    expect.stringMatching(/^First use the run_subagent tool/),
    expect.stringMatching(/^Now add multiply/),
  ]);
  // Each model reply's tokens, and each tool's outcome: two edits Devin refused.
  expect(parent.llm_calls).toHaveLength(8);
  expect(parent.records.filter((r) => r.role === "tool").map((r) => r.ok)).toEqual([
    true,
    true,
    false,
    true,
    false,
    true,
  ]);
  const child = normalized(split?.sessions[0]?.transcript ?? "");
  expect(child.records.find((r) => r.role === "assistant" && r.content)).toMatchObject({
    content: expect.stringMatching(/^The file contains a simple Python function/),
  });
});

it("is not detected: an uploaded file of it is ATIF's, and the uploader names devin", () => {
  expect(registry.detect(document())).toBe("atif");
});
