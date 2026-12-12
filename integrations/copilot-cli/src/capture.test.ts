import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CaptureHost,
  captureSkill,
  commandLine,
  hookHandler,
  type InstallContext,
} from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COPILOT_CLI_CAPTURE,
  COPILOT_CLI_EVENTS,
  copilotCliInstaller,
  copilotFolders,
  hookFilePath,
  identifyCopilotLog,
  locateCopilotLog,
  settingsPath,
} from "./capture";

const SESSION = "4f0c2a7e-8b1d-4c3e-9f5a-6b7c8d9e0a1b";
const SUBAGENT = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
const LOG = `/Users/dev/.copilot/session-state/${SESSION}/events.jsonl`;
const host: CaptureHost = { env: {}, home: "/Users/dev", platform: "darwin" };

const parse = (event: string, payload: unknown) => {
  const handler = hookHandler(COPILOT_CLI_CAPTURE, event);
  if (!handler) throw new Error(`no ${event} hook`);
  return handler.parse(payload, host);
};

// The fields Copilot CLI 1.0.120 sends under Claude Code's event names, as recorded.
const base = { session_id: SESSION, timestamp: "2026-11-20T10:00:10.000Z", cwd: "/work/app" };

describe("Copilot CLI's hooks", () => {
  it("uploads the log at the end of each turn and before a compaction", () => {
    for (const event of ["Stop", "PreCompact"]) {
      const payload = { ...base, hook_event_name: event, transcript_path: LOG };
      expect(parse(event, payload)).toEqual({
        captures: [{ session_id: SESSION, transcript_path: LOG, cwd: "/work/app" }],
      });
    }
  });

  it("leaves a subagent's own Stop to its parent's SubagentStop", () => {
    // Copilot names the subagent as the session and points at the parent's log.
    const own = {
      ...base,
      hook_event_name: "Stop",
      session_id: SUBAGENT,
      agent_id: SUBAGENT,
      agent_type: "explore",
      parent_agent_id: SESSION,
      transcript_path: LOG,
    };
    expect(parse("Stop", own)).toEqual({ captures: [] });
    const parents = {
      ...base,
      hook_event_name: "SubagentStop",
      agent_id: SUBAGENT,
      parent_agent_id: SESSION,
      transcript_path: LOG,
    };
    expect(parse("SubagentStop", parents)).toEqual({
      captures: [{ session_id: SESSION, transcript_path: LOG, cwd: "/work/app" }],
    });
  });

  it("marks the session final when it ends, with no transcript path to go by", () => {
    expect(
      parse("SessionEnd", { ...base, hook_event_name: "SessionEnd", reason: "complete" }),
    ).toEqual({ captures: [{ session_id: SESSION, cwd: "/work/app", final: true }] });
  });
});

describe("Copilot CLI's logs", () => {
  const head = `${JSON.stringify({
    type: "session.start",
    data: {
      sessionId: SESSION,
      producer: "copilot-agent",
      copilotVersion: "1.0.120",
      startTime: "2026-11-20T10:00:00.000Z",
      context: { cwd: "/work/app" },
    },
    id: "e01",
  })}\n`;

  it("identifies a log by its session.start line and its folder", () => {
    expect(identifyCopilotLog(LOG, head)).toEqual({
      session_id: SESSION,
      cwd: "/work/app",
      started_at: "2026-11-20T10:00:00.000Z",
    });
    expect(identifyCopilotLog(LOG.replace(SESSION, "other"), head)).toBeNull();
    expect(identifyCopilotLog(LOG.replace("events.jsonl", "x.jsonl"), head)).toBeNull();
    expect(identifyCopilotLog(LOG, '{"type":"user.message"}\n')).toBeNull();
  });

  it("reads every folder a log names: where it started, was resumed and moved to", () => {
    const event = (type: string, data: object) => JSON.stringify({ type, data, id: "e" });
    const log = [
      event("session.start", { sessionId: SESSION, context: { cwd: "/work/app" } }),
      event("session.context_changed", { cwd: "/work/clients", branch: "main" }),
      // Words that name a folder are not one.
      event("user.message", { content: '{"cwd": "/work/secret"}' }),
      event("session.context_changed", { branch: "next" }),
      "{ not json",
      event("session.resume", { context: { cwd: "/work/app" } }),
    ].join("\n");
    expect(copilotFolders(log)).toEqual(["/work/app", "/work/clients", "/work/app"]);
    // The recorded session: started, then told its folder, then resumed, all in /work/app.
    const recorded = readFileSync(
      join(import.meta.dirname, "../testdata/transcripts/copilot-log.copilot-cli.jsonl"),
      "utf8",
    );
    expect(copilotFolders(recorded)).toEqual(["/work/app", "/work/app", "/work/app"]);
  });

  it("links a detached session to the one it continues", () => {
    const start = JSON.parse(head);
    start.data.detachedFromSpawningParentSessionId = SUBAGENT;
    expect(identifyCopilotLog(LOG, `${JSON.stringify(start)}\n`)).toMatchObject({
      session_id: SESSION,
      parent_session_id: SUBAGENT,
    });
  });

  it("sweeps only session logs", () => {
    const [sweep] = COPILOT_CLI_CAPTURE.sweep;
    expect(sweep?.match(`${SESSION}/events.jsonl`)).toBe(true);
    expect(sweep?.match(`${SESSION}/checkpoints/index.md`)).toBe(false);
    expect(sweep?.match(`${SESSION}/workspace.yaml`)).toBe(false);
  });
});

describe("Copilot CLI's files", () => {
  let home: string;
  let context: InstallContext;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seshi-copilot-"));
    context = { env: {}, home, platform: "darwin", command: ["/opt/seshi/bin/seshi"] };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("finds a log where COPILOT_HOME keeps it", () => {
    const moved = join(home, "copilot");
    const log = join(moved, "session-state", SESSION, "events.jsonl");
    mkdirSync(join(moved, "session-state", SESSION), { recursive: true });
    writeFileSync(log, "{}\n");
    expect(locateCopilotLog(SESSION, { ...context, env: { COPILOT_HOME: moved } })).toBe(log);
    expect(locateCopilotLog(SESSION, context)).toBeUndefined();
    expect(locateCopilotLog("../x", context)).toBeUndefined();
  });

  const skill = () => join(home, ".copilot", "skills", "session-capture", "SKILL.md");

  it("ships the hooks and skill install writes as a plugin, listed in the repository's marketplace", async () => {
    const plugin = join(import.meta.dirname, "../plugin");
    await copilotCliInstaller.install({ ...context, command: ["seshi"] });
    expect(readFileSync(join(plugin, "hooks", "hooks.json"), "utf8")).toBe(
      readFileSync(hookFilePath(context), "utf8"),
    );
    expect(readFileSync(join(plugin, "skills", "session-capture", "SKILL.md"), "utf8")).toBe(
      captureSkill(["seshi"]),
    );
    const manifest = JSON.parse(
      readFileSync(join(plugin, ".github", "plugin", "plugin.json"), "utf8"),
    );
    const market = JSON.parse(
      readFileSync(join(plugin, "../../../.github/plugin/marketplace.json"), "utf8"),
    );
    expect(market.plugins).toEqual([
      expect.objectContaining({ name: manifest.name, source: "./integrations/copilot-cli/plugin" }),
    ]);
  });

  it("installs its hooks as a file of its own, a status line and the skill, and removes them", async () => {
    expect(copilotCliInstaller.detect(context)).toBe(false);
    const hooks = hookFilePath(context);
    const settings = settingsPath(context);
    const report = await copilotCliInstaller.install(context);
    expect(report.changed).toEqual([hooks, settings, skill()]);
    const written = JSON.parse(readFileSync(hooks, "utf8"));
    expect(written.version).toBe(1);
    expect(Object.keys(written.hooks)).toEqual([...COPILOT_CLI_EVENTS]);
    expect(written.hooks.Stop).toEqual([
      {
        type: "command",
        bash: "/opt/seshi/bin/seshi hook copilot-cli Stop",
        powershell: "& /opt/seshi/bin/seshi hook copilot-cli Stop",
        timeoutSec: 30,
      },
    ]);
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toEqual({
      type: "command",
      command: "/opt/seshi/bin/seshi statusline --agent copilot-cli",
      padding: 0,
    });
    expect(readFileSync(skill(), "utf8")).toContain("`copilot-cli` in Copilot CLI");
    expect(copilotCliInstaller.detect(context)).toBe(true);
    expect(await copilotCliInstaller.status(context)).toMatchObject({ installed: true, notes: [] });
    expect((await copilotCliInstaller.install(context)).changed).toEqual([]);

    expect((await copilotCliInstaller.uninstall(context)).changed).toEqual([
      hooks,
      settings,
      skill(),
    ]);
    expect([hooks, skill()].filter((f) => existsSync(f))).toEqual([]);
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toBeUndefined();
    expect(await copilotCliInstaller.status(context)).toMatchObject({ installed: false });
  });

  it("runs a status line you had first, and puts it back on uninstall", async () => {
    const settings = settingsPath(context);
    const theirs = { type: "command", command: "my-line", padding: 1, refreshInterval: 5 };
    mkdirSync(join(home, ".copilot"));
    writeFileSync(settings, JSON.stringify({ model: "auto", statusLine: theirs }));
    await copilotCliInstaller.install(context);
    const chain = join(home, ".copilot", "seshi-statusline.json");
    expect(JSON.parse(readFileSync(chain, "utf8"))).toEqual({
      statusLine: theirs,
      windowsShell: "cmd",
    });
    expect(JSON.parse(readFileSync(settings, "utf8"))).toMatchObject({
      model: "auto",
      statusLine: {
        padding: 1,
        refreshInterval: 5,
        command: commandLine([
          "/opt/seshi/bin/seshi",
          "statusline",
          "--agent",
          "copilot-cli",
          "--chain",
          chain,
        ]),
      },
    });
    await copilotCliInstaller.uninstall(context);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
      model: "auto",
      statusLine: theirs,
    });
    expect(existsSync(chain)).toBe(false);
  });

  it("knows its status line by the command install ran it with, whatever its name", async () => {
    const settings = settingsPath(context);
    const theirs = { type: "command", command: "my-line" };
    mkdirSync(join(home, ".copilot"));
    writeFileSync(settings, JSON.stringify({ statusLine: theirs }));
    const wrapped = { ...context, command: ["/opt/tools/session-wrapper"] };
    await copilotCliInstaller.install(wrapped);
    await copilotCliInstaller.install(wrapped);
    const chain = join(home, ".copilot", "seshi-statusline.json");
    expect(JSON.parse(readFileSync(chain, "utf8")).statusLine).toEqual(theirs);
    await copilotCliInstaller.uninstall(wrapped);
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toEqual(theirs);
    expect(existsSync(chain)).toBe(false);
  });

  it("keeps the comments in a settings.json that has them", async () => {
    const settings = settingsPath(context);
    const text = '\uFEFF{\n  // my model\n  "model": "auto", /* pinned, for now\n   */\n}\n';
    mkdirSync(join(home, ".copilot"));
    writeFileSync(settings, text);
    await copilotCliInstaller.install(context);
    const installed = readFileSync(settings, "utf8");
    expect(installed).toContain("// my model");
    expect(installed).toContain("/* pinned, for now\n   */");
    expect(await copilotCliInstaller.status(context)).toMatchObject({ installed: true, notes: [] });
    await copilotCliInstaller.uninstall(context);
    expect(readFileSync(settings, "utf8")).toBe(text);
  });

  it("writes nothing when settings.json is not one Copilot reads", async () => {
    const settings = settingsPath(context);
    mkdirSync(join(home, ".copilot"));
    writeFileSync(settings, "{,}\n");
    await expect(copilotCliInstaller.install(context)).rejects.toThrow();
    expect(existsSync(hookFilePath(context))).toBe(false);
    expect(readFileSync(settings, "utf8")).toBe("{,}\n");
  });

  it("says which hooks are missing, and leaves a seshi.json that is not its own", async () => {
    const hooks = hookFilePath(context);
    await copilotCliInstaller.install(context);
    const written = JSON.parse(readFileSync(hooks, "utf8"));
    delete written.hooks.SessionEnd;
    writeFileSync(hooks, JSON.stringify(written));
    expect((await copilotCliInstaller.status(context)).notes).toEqual([
      "hooks missing for SessionEnd: run seshi capture install copilot-cli",
    ]);

    writeFileSync(hooks, JSON.stringify({ version: 1, hooks: { Stop: [{ bash: "./mine.sh" }] } }));
    expect((await copilotCliInstaller.uninstall(context)).changed).not.toContain(hooks);
    expect(existsSync(hooks)).toBe(true);
  });

  it("keeps hooks someone else put in seshi.json, through install and uninstall", async () => {
    const hooks = hookFilePath(context);
    const mine = { type: "command", bash: "./mine.sh", timeoutSec: 5 };
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
    writeFileSync(
      hooks,
      JSON.stringify({ version: 1, hooks: { Stop: [mine], Notification: [mine] } }),
    );
    await copilotCliInstaller.install(context);
    const written = JSON.parse(readFileSync(hooks, "utf8")).hooks;
    expect(written.Notification).toEqual([mine]);
    expect(written.Stop).toHaveLength(2);
    expect(written.Stop[0]).toEqual(mine);
    expect(await copilotCliInstaller.status(context)).toMatchObject({ installed: true });

    await copilotCliInstaller.uninstall(context);
    expect(JSON.parse(readFileSync(hooks, "utf8"))).toEqual({
      version: 1,
      hooks: { Stop: [mine], Notification: [mine] },
    });
  });

  it("links a detached session's hooks to the one it continues", () => {
    const dir = join(home, ".copilot", "session-state", SESSION);
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "events.jsonl");
    // A first line longer than 64 KiB, as a session started with much context writes.
    const start = {
      type: "session.start",
      data: {
        sessionId: SESSION,
        context: { cwd: "/work/app", note: "x".repeat(100_000) },
        detachedFromSpawningParentSessionId: SUBAGENT,
      },
      id: "e01",
    };
    writeFileSync(log, `${JSON.stringify(start)}\n`);
    const at = (event: string, payload: unknown) =>
      hookHandler(COPILOT_CLI_CAPTURE, event)?.parse(payload, context).captures;
    expect(at("Stop", { ...base, hook_event_name: "Stop", transcript_path: log })).toEqual([
      { session_id: SESSION, transcript_path: log, cwd: "/work/app", parent_session_id: SUBAGENT },
    ]);
    // SessionEnd names no log: it is found where Copilot keeps it.
    expect(at("SessionEnd", { ...base, hook_event_name: "SessionEnd" })).toEqual([
      { session_id: SESSION, cwd: "/work/app", final: true, parent_session_id: SUBAGENT },
    ]);
  });

  it("plans the files install would write, writing nothing", async () => {
    const plan = await copilotCliInstaller.plan?.(context);
    expect(plan?.files.map((f) => [f.path, f.action])).toEqual([
      [hookFilePath(context), "create"],
      [settingsPath(context), "create"],
      [skill(), "create"],
    ]);
    expect(existsSync(join(home, ".copilot"))).toBe(false);
  });
});
