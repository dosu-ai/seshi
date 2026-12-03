import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type CaptureHost, hookHandler, type InstallContext } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_CAPTURE,
  ANTIGRAVITY_EVENTS,
  antigravityInstaller,
  hooksPath,
  identifyAntigravityLog,
  locateAntigravityLog,
  settingsPath,
} from "./capture";

const CONV = "44a90ab8-1027-4e06-87ad-da49ff6d3da7";
const SUB = "f808e16e-5b52-4f51-aba3-47e98d552e53";
const brain = (id: string) =>
  `/Users/dev/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`;
const host: CaptureHost = { env: {}, home: "/Users/dev", platform: "darwin" };

const parse = (event: string, payload: unknown) => {
  const handler = hookHandler(ANTIGRAVITY_CAPTURE, event);
  if (!handler) throw new Error(`no ${event} hook`);
  return handler.parse(payload, host);
};

// The fields agy 1.5.23 sends every hook, as recorded.
const base = {
  conversationId: CONV,
  rootConversationId: CONV,
  transcriptPath: brain(CONV),
  cwd: "/work/app",
  workspacePaths: ["/work/app"],
  modelName: "gemini-verify",
  lastUserInput: "Fix the leap-year test",
};

describe("Antigravity's hooks", () => {
  it("uploads the conversation's log when a turn stops", () => {
    const stop = {
      ...base,
      hookEventName: "Stop",
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
    };
    expect(parse("Stop", stop)).toEqual({
      captures: [{ session_id: CONV, transcript_path: brain(CONV), cwd: "/work/app" }],
    });
  });

  it("links a subagent's conversation to its parent, and expands a ~ path", () => {
    const sub = {
      ...base,
      conversationId: SUB,
      transcriptPath: "~/.gemini/x.jsonl",
      hookEventName: "Stop",
    };
    expect(parse("Stop", sub).captures).toEqual([
      {
        session_id: SUB,
        transcript_path: join("/Users/dev", ".gemini", "x.jsonl"),
        cwd: "/work/app",
        parent_session_id: CONV,
      },
    ]);
  });

  it("carries out /session-capture before the model sees it, on a turn's first call only", () => {
    const pre = { ...base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1 };
    const which = { session_id: CONV, cwd: "/work/app" };
    expect(parse("PreInvocation", { ...pre, lastUserInput: "/session-capture off" })).toEqual({
      captures: [],
      request: { action: "off", session: which },
    });
    expect(parse("PreInvocation", { ...pre, lastUserInput: "/session-capture" })).toEqual({
      captures: [],
      announce: which,
    });
    expect(
      parse("PreInvocation", { ...pre, invocationNum: 2, lastUserInput: "/session-capture off" }),
    ).toEqual({ captures: [] });
    expect(parse("PreInvocation", pre)).toEqual({ captures: [] });
    const reply = hookHandler(ANTIGRAVITY_CAPTURE, "PreInvocation")?.reply?.("off");
    expect(reply).toEqual({
      injectSteps: [{ errorMessage: { userMessage: "off" } }],
      terminationBehavior: "terminate",
    });
  });
});

describe("Antigravity's logs", () => {
  const head = `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-20T10:00:00Z" })}\n`;

  it("identifies a log by its conversation folder", () => {
    expect(identifyAntigravityLog(brain(CONV), head)).toEqual({
      session_id: CONV,
      started_at: "2026-11-20T10:00:00Z",
    });
    expect(
      identifyAntigravityLog(
        brain(CONV).replace("transcript.jsonl", "transcript_full.jsonl"),
        head,
      ),
    ).toBeNull();
    expect(identifyAntigravityLog(brain(CONV), '{"type":"user"}\n')).toBeNull();
  });

  it("sweeps the CLI's, app's and IDE's conversations, and only their logs", () => {
    expect(ANTIGRAVITY_CAPTURE.sweep.map((s) => s.root)).toEqual([
      "~/.gemini/antigravity-cli/brain",
      "~/.gemini/antigravity/brain",
      "~/.gemini/antigravity-ide/brain",
    ]);
    const [cli] = ANTIGRAVITY_CAPTURE.sweep;
    expect(cli?.match(`${CONV}/.system_generated/logs/transcript.jsonl`)).toBe(true);
    expect(cli?.match(`${CONV}/.system_generated/logs/transcript_full.jsonl`)).toBe(false);
  });
});

describe("Antigravity's files", () => {
  let home: string;
  let context: InstallContext;
  const skill = () => join(home, ".gemini", "config", "skills", "session-capture", "SKILL.md");

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seshi-agy-"));
    context = { env: {}, home, platform: "darwin", command: ["/opt/seshi/bin/seshi"] };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("reads where a swept conversation ran, and its parent, from the surface's summaries", () => {
    const surface = join(home, ".gemini", "antigravity-cli");
    const log = join(surface, "brain", SUB, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(log), { recursive: true });
    // The columns agy 1.5.23 keeps, in its WAL mode.
    const db = new Database(join(surface, "conversation_summaries.db"));
    db.run("PRAGMA journal_mode = WAL");
    db.run(
      "CREATE TABLE conversation_summaries (conversation_id text, workspace_uris text NOT NULL, parent_conversation_id text NOT NULL DEFAULT '')",
    );
    const work = join(home, "work");
    const uris = JSON.stringify([pathToFileURL(work).href]);
    db.run("INSERT INTO conversation_summaries VALUES (?, ?, ?)", [SUB, uris, CONV]);
    db.close();
    const head = `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "t0" })}\n`;
    expect(identifyAntigravityLog(log, head)).toEqual({
      session_id: SUB,
      cwd: work,
      started_at: "t0",
      parent_session_id: CONV,
    });
    const other = log.replace(SUB, CONV);
    expect(identifyAntigravityLog(other, head)).toEqual({ session_id: CONV, started_at: "t0" });
  });

  it("finds a log under any surface", () => {
    const dir = join(
      home,
      ".gemini",
      "antigravity-ide",
      "brain",
      CONV,
      ".system_generated",
      "logs",
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "transcript.jsonl"), "{}\n");
    expect(locateAntigravityLog(CONV, context)).toBe(join(dir, "transcript.jsonl"));
    expect(locateAntigravityLog(SUB, context)).toBeUndefined();
    expect(locateAntigravityLog("../x", context)).toBeUndefined();
  });

  it("adds its own hook group beside yours, a status line and the skill, and removes them", async () => {
    const hooks = hooksPath(context);
    const settings = settingsPath(context);
    const yours = { "my-linter": { PreToolUse: [{ matcher: "", hooks: [{ command: "lint" }] }] } };
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(hooks, JSON.stringify(yours));
    expect(antigravityInstaller.detect(context)).toBe(false);

    expect((await antigravityInstaller.install(context)).changed).toEqual([
      hooks,
      settings,
      skill(),
    ]);
    const written = JSON.parse(readFileSync(hooks, "utf8"));
    expect(written["my-linter"]).toEqual(yours["my-linter"]);
    expect(Object.keys(written.seshi)).toEqual([...ANTIGRAVITY_EVENTS]);
    expect(written.seshi.Stop).toEqual([
      { type: "command", command: "/opt/seshi/bin/seshi hook antigravity Stop", timeout: 30 },
    ]);
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toMatchObject({
      command: "/opt/seshi/bin/seshi statusline --agent antigravity",
    });
    expect(readFileSync(skill(), "utf8")).toContain("`antigravity` in Antigravity");
    expect(await antigravityInstaller.status(context)).toMatchObject({
      installed: true,
      notes: [],
    });
    expect((await antigravityInstaller.install(context)).changed).toEqual([]);

    await antigravityInstaller.uninstall(context);
    expect(JSON.parse(readFileSync(hooks, "utf8"))).toEqual(yours);
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toBeUndefined();
    expect(existsSync(skill())).toBe(false);
  });

  it("removes the hooks file it made alone, and plans what install writes, writing nothing", async () => {
    const plan = await antigravityInstaller.plan?.(context);
    expect(plan?.files.map((f) => [f.path, f.action])).toEqual([
      [hooksPath(context), "create"],
      [settingsPath(context), "create"],
      [skill(), "create"],
    ]);
    expect(existsSync(join(home, ".gemini"))).toBe(false);
    await antigravityInstaller.install(context);
    await antigravityInstaller.uninstall(context);
    expect(existsSync(hooksPath(context))).toBe(false);
  });
});
