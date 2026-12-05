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
import { antigravityChunk } from "./format";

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
  it("cuts its log for upload only past a turn's answers", () => {
    expect(ANTIGRAVITY_CAPTURE.chunkOf).toBe(antigravityChunk);
  });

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

  it("links a subagent's conversation to its root, standing in until its own parent is known, and expands a ~ path", () => {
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
        parent_stand_in: true,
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
    // The log agy's hooks name, beside the one the sweep finds.
    expect(
      identifyAntigravityLog(
        brain(CONV).replace("transcript.jsonl", "transcript_full.jsonl"),
        head,
      ),
    ).toMatchObject({ session_id: CONV });
    expect(
      identifyAntigravityLog(brain(CONV).replace("transcript.jsonl", "notes.jsonl"), head),
    ).toBeNull();
    expect(identifyAntigravityLog(brain(CONV), '{"type":"user"}\n')).toBeNull();
    // An opening step longer than the head read is known by the start of its line.
    const long = `{"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE", "created_at": "2026-11-20T10:00:00Z", "content": "${"x".repeat(70_000)}`;
    expect(identifyAntigravityLog(brain(CONV), long.slice(0, 64 * 1024))).toEqual({
      session_id: CONV,
      started_at: "2026-11-20T10:00:00Z",
    });
  });

  it("takes a subagent's parent from its opening message when the summaries don't name it", () => {
    const opening = (content: string) =>
      `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "t0", content })}\n`;
    const instruction = `<SYSTEM_MESSAGE>\n[Message] timestamp=t0 sender=${CONV} priority=MESSAGE_PRIORITY_HIGH content=List the helpers.\n</SYSTEM_MESSAGE>`;
    expect(identifyAntigravityLog(brain(SUB), opening(instruction))).toEqual({
      session_id: SUB,
      started_at: "t0",
      parent_session_id: CONV,
    });
    // A notice from agy itself names no parent.
    expect(
      identifyAntigravityLog(brain(SUB), opening("[Message] sender=system content=Restarted.")),
    ).toEqual({ session_id: SUB, started_at: "t0" });
    // An opening longer than the head read names it near its start.
    const long = opening(`${instruction}${"x".repeat(70_000)}`);
    expect(identifyAntigravityLog(brain(SUB), long.slice(0, 64 * 1024))).toMatchObject({
      parent_session_id: CONV,
    });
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

describe("Antigravity's hooks, with its files", () => {
  let home: string;
  let host_: CaptureHost;
  const logOf = (id: string, name = "transcript.jsonl") =>
    join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", name);
  const steps = (id: string, rows: object[]) => {
    const log = logOf(id);
    mkdirSync(dirname(log), { recursive: true });
    const text = rows.map((r) => `${JSON.stringify(r)}\n`).join("");
    writeFileSync(log, text);
    writeFileSync(logOf(id, "transcript_full.jsonl"), text);
    return log;
  };
  const at = (event: string, payload: unknown) => {
    const handler = hookHandler(ANTIGRAVITY_CAPTURE, event);
    if (!handler) throw new Error(`no ${event} hook`);
    return handler.parse(payload, host_);
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seshi-agy-hooks-"));
    host_ = { env: {}, home, platform: "darwin" };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("reads the step log the sweep reads, and judges every workspace it mounted", () => {
    const log = steps(CONV, [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" },
    ]);
    const stop = {
      ...base,
      transcriptPath: logOf(CONV, "transcript_full.jsonl"),
      workspacePaths: ["/work/app", "/work/clients"],
      hookEventName: "Stop",
    };
    expect(at("Stop", stop).captures).toEqual([
      {
        session_id: CONV,
        transcript_path: log,
        cwd: "/work/app",
        folders: ["/work/app", "/work/clients"],
      },
    ]);
  });

  it("names a nested subagent's own parent, from the surface's summaries", () => {
    const surface = join(home, ".gemini", "antigravity-cli");
    mkdirSync(surface, { recursive: true });
    const summaries = new Database(join(surface, "conversation_summaries.db"));
    summaries.run(
      "CREATE TABLE conversation_summaries (conversation_id text, workspace_uris text NOT NULL, parent_conversation_id text NOT NULL DEFAULT '')",
    );
    // The grandchild's own parent is the subagent, not the root its hook names.
    summaries.run("INSERT INTO conversation_summaries VALUES (?, ?, ?)", ["grandchild", "[]", SUB]);
    summaries.close();
    steps("grandchild", [
      { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE" },
    ]);
    const stop = {
      ...base,
      conversationId: "grandchild",
      transcriptPath: logOf("grandchild"),
      hookEventName: "Stop",
    };
    expect(at("Stop", stop).captures[0]).toMatchObject({ parent_session_id: SUB });
    expect(at("Stop", stop).captures[0]).not.toHaveProperty("parent_stand_in");
  });

  it("carries out /session-capture sent while a turn runs, and only then", () => {
    const user = (i: number, text: string) => ({
      step_index: i,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    });
    const tool = (i: number) => ({
      step_index: i,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
    });
    const pre = (steps_: number) => ({
      ...base,
      transcriptPath: logOf(CONV, "transcript_full.jsonl"),
      hookEventName: "PreInvocation",
      invocationNum: 3,
      initialNumSteps: steps_,
      lastUserInput: "/session-capture off",
    });
    // Sent mid-turn: the step before this call is the person's.
    steps(CONV, [user(0, "Fix it"), tool(1), user(2, "/session-capture off")]);
    expect(at("PreInvocation", pre(3))).toMatchObject({ request: { action: "off" } });
    // Later calls of a turn the command was already answered in: left alone.
    steps(CONV, [user(0, "/session-capture off"), tool(1), tool(2)]);
    expect(at("PreInvocation", pre(3))).toEqual({ captures: [] });
    // A payload with no call number is taken as a turn's first call.
    const { invocationNum: _, ...unnumbered } = pre(3);
    expect(at("PreInvocation", unnumbered)).toMatchObject({ request: { action: "off" } });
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
    const clients = join(home, "clients");
    const uris = JSON.stringify([pathToFileURL(work).href, pathToFileURL(clients).href]);
    // agy still running: the row is in its write-ahead log, not yet in the database file.
    db.run("PRAGMA wal_autocheckpoint = 0");
    db.run("INSERT INTO conversation_summaries VALUES (?, ?, ?)", [SUB, uris, CONV]);
    try {
      const head = `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "t0" })}\n`;
      expect(identifyAntigravityLog(log, head)).toEqual({
        session_id: SUB,
        cwd: work,
        folders: [work, clients],
        started_at: "t0",
        parent_session_id: CONV,
      });
      // The summaries win over the opening message.
      const sent = `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "t0", content: "[Message] sender=0c1f9a2e-7b3d-4e8a-9f61-5d2c8b7a4e10 content=Go." })}\n`;
      expect(identifyAntigravityLog(log, sent)).toMatchObject({ parent_session_id: CONV });
      const other = log.replace(SUB, CONV);
      expect(identifyAntigravityLog(other, head)).toEqual({ session_id: CONV, started_at: "t0" });
    } finally {
      db.close();
    }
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

  it("keeps a handler you put in its group, and a status line you turned off", async () => {
    const hooks = hooksPath(context);
    const settings = settingsPath(context);
    const mine = { type: "command", command: "my-audit", timeout: 5 };
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(hooks, JSON.stringify({ seshi: { Stop: [mine], PostToolUse: [mine] } }));
    mkdirSync(dirname(settings), { recursive: true });
    const off = { type: "command", command: "my-line", enabled: false };
    writeFileSync(settings, JSON.stringify({ statusLine: off }));
    await antigravityInstaller.install(context);
    const group = JSON.parse(readFileSync(hooks, "utf8")).seshi;
    expect(group.PostToolUse).toEqual([mine]);
    expect(group.Stop[0]).toEqual(mine);
    expect(group.Stop).toHaveLength(2);
    // Turned off, it stays off, seshi's with it; kept for uninstall, with the shell agy uses.
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toMatchObject({ enabled: false });
    const chain = join(dirname(settings), "seshi-statusline.json");
    expect(JSON.parse(readFileSync(chain, "utf8"))).toEqual({
      statusLine: off,
      windowsShell: "cmd",
    });

    await antigravityInstaller.uninstall(context);
    expect(JSON.parse(readFileSync(hooks, "utf8"))).toEqual({
      seshi: { Stop: [mine], PostToolUse: [mine] },
    });
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toEqual(off);
  });

  it("adds its own hook group beside yours, a status line and the skill, and removes them", async () => {
    const hooks = hooksPath(context);
    const settings = settingsPath(context);
    const yours = { "my-linter": { PreToolUse: [{ matcher: "", hooks: [{ command: "lint" }] }] } };
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(hooks, JSON.stringify(yours));
    expect(antigravityInstaller.detect(context)).toBe(false);
    // The CLI is here: it gets the status line.
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });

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
    // Only the app or IDE: the hooks and skill, and no CLI settings that would make it look there.
    const plan = await antigravityInstaller.plan?.(context);
    expect(plan?.files.map((f) => [f.path, f.action])).toEqual([
      [hooksPath(context), "create"],
      [skill(), "create"],
    ]);
    expect(existsSync(join(home, ".gemini"))).toBe(false);
    await antigravityInstaller.install(context);
    expect(existsSync(join(home, ".gemini", "antigravity-cli"))).toBe(false);
    await antigravityInstaller.uninstall(context);
    expect(existsSync(hooksPath(context))).toBe(false);
  });
});
