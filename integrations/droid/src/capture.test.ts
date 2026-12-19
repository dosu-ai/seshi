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
  DROID_CAPTURE,
  DROID_EVENTS,
  droidInstaller,
  hooksPath,
  identifyDroidLog,
  locateDroidLog,
  settingsPath,
} from "./capture";

const SESSION = "601ab5bf-c2ff-4805-8f1d-a33c1b66bc28";
const SUBAGENT = "4e61eb71-a405-4b43-b323-e13e3866a53e";
const FOLDER = "-Users-dev-work-app";
const LOG = `/Users/dev/.factory/sessions/${FOLDER}/${SESSION}.jsonl`;
const SUB_LOG = `/Users/dev/.factory/sessions/${FOLDER}/${SUBAGENT}.jsonl`;
const host: CaptureHost = { env: {}, home: "/Users/dev", platform: "darwin" };

const parse = (event: string, payload: unknown, on: CaptureHost = host) => {
  const handler = hookHandler(DROID_CAPTURE, event);
  if (!handler) throw new Error(`no ${event} hook`);
  return handler.parse(payload, on);
};

// The fields Droid 1.29.0 sends, as recorded.
const base = {
  session_id: SESSION,
  transcript_path: LOG,
  cwd: "/work/app",
  permission_mode: "auto-high",
};

const start = (id: string, parent?: string) =>
  JSON.stringify({
    type: "session_start",
    id,
    title: "Describe calc.py",
    owner: "dev",
    ...(parent ? { callingSessionId: parent, callingToolUseId: "call_1" } : {}),
    version: 2,
    cwd: "/work/app",
  });

describe("Droid's hooks", () => {
  it("uploads the log at the end of each turn and before a compaction", () => {
    for (const event of ["Stop", "PreCompact"]) {
      expect(parse(event, { ...base, hook_event_name: event })).toEqual({
        captures: [{ session_id: SESSION, transcript_path: LOG, cwd: "/work/app" }],
      });
    }
  });

  it("uploads a subagent's own log at its SubagentStop, linked to the session that started it", () => {
    const payload = {
      ...base,
      session_id: SUBAGENT,
      transcript_path: SUB_LOG,
      hook_event_name: "SubagentStop",
      calling_session_id: SESSION,
    };
    expect(parse("SubagentStop", payload)).toEqual({
      captures: [
        {
          session_id: SUBAGENT,
          transcript_path: SUB_LOG,
          cwd: "/work/app",
          parent_session_id: SESSION,
        },
      ],
    });
    // Before 1.29 it ran in the parent, naming the task only: the parent's turn.
    const old = { ...base, hook_event_name: "SubagentStop", task_name: "explorer" };
    expect(parse("SubagentStop", old)).toEqual({
      captures: [{ session_id: SESSION, transcript_path: LOG, cwd: "/work/app" }],
    });
  });

  it("names the session for later commands when it starts, and uploads nothing", () => {
    const env = { CLAUDE_ENV_FILE: "/Users/dev/.factory/temp/session-env/0000.sh" };
    const payload = { ...base, hook_event_name: "SessionStart", source: "startup" };
    expect(parse("SessionStart", payload, { ...host, env })).toEqual({
      captures: [],
      exportEnv: {
        file: env.CLAUDE_ENV_FILE,
        vars: { SESHI_SESSION_ID: SESSION, SESHI_AGENT: "droid" },
      },
    });
  });

  describe("on disk", () => {
    let home: string;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "seshi-droid-"));
    });
    afterEach(() => rmSync(home, { recursive: true, force: true }));

    it("marks a subagent final when it ends, linked by its log's first line", () => {
      const dir = join(home, ".factory", "sessions", FOLDER);
      mkdirSync(dir, { recursive: true });
      const log = join(dir, `${SUBAGENT}.jsonl`);
      writeFileSync(log, `${start(SUBAGENT, SESSION)}\n`);
      const on = { ...host, home };
      // SessionEnd does not name the parent.
      const payload = {
        ...base,
        session_id: SUBAGENT,
        transcript_path: log,
        hook_event_name: "SessionEnd",
      };
      expect(parse("SessionEnd", payload, on)).toEqual({
        captures: [
          {
            session_id: SUBAGENT,
            transcript_path: log,
            cwd: "/work/app",
            final: true,
            parent_session_id: SESSION,
          },
        ],
      });
      // Nor does a payload with no path: the log is found by the session's id.
      const { transcript_path: _, ...pathless } = payload;
      expect(parse("SessionEnd", pathless, on).captures[0]?.parent_session_id).toBe(SESSION);
      expect(locateDroidLog(SUBAGENT, on)).toBe(log);
      expect(locateDroidLog("../x", on)).toBeUndefined();
      // A compaction in the subagent's session finds its parent the same way.
      const compact = { ...payload, hook_event_name: "PreCompact" };
      expect(parse("PreCompact", compact, on).captures[0]?.parent_session_id).toBe(SESSION);
      // A Stop, which a main session's turn ends with, leaves the log unread.
      const stop = { ...payload, hook_event_name: "Stop" };
      expect(parse("Stop", stop, on).captures[0]?.parent_session_id).toBeUndefined();
    });
  });
});

describe("Droid's logs", () => {
  it("identifies a log by its session_start line, whose id names the file", () => {
    const head = `${start(SESSION)}\n{"type":"message","id":"m1","timestamp":"2026-12-08T20:34:07.829Z","message":{"role":"user","content":[]},"seq":0}\n`;
    expect(identifyDroidLog(LOG, head)).toEqual({
      session_id: SESSION,
      cwd: "/work/app",
      started_at: "2026-12-08T20:34:07.829Z",
    });
    expect(identifyDroidLog(SUB_LOG, `${start(SUBAGENT, SESSION)}\n`)).toEqual({
      session_id: SUBAGENT,
      cwd: "/work/app",
      parent_session_id: SESSION,
    });
    expect(identifyDroidLog(SUB_LOG, head)).toBeNull();
    expect(identifyDroidLog(`${LOG}.settings.json`, head)).toBeNull();
  });

  it("sweeps only session logs, not their settings", () => {
    const [sweep] = DROID_CAPTURE.sweep;
    expect(sweep?.match(`${FOLDER}/${SESSION}.jsonl`)).toBe(true);
    expect(sweep?.match(`${FOLDER}/${SESSION}.settings.json`)).toBe(false);
    expect(sweep?.match(`${SESSION}.jsonl`)).toBe(false);
  });
});

describe("Droid's files", () => {
  let home: string;
  let context: InstallContext;
  const factory = () => join(home, ".factory");
  const skill = () => join(factory(), "skills", "session-capture", "SKILL.md");

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seshi-droid-"));
    context = { env: {}, home, platform: "darwin", command: ["/opt/seshi/bin/seshi"] };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("ships the hooks and skill install writes as a plugin, listed in the repository's marketplace", async () => {
    const plugin = join(import.meta.dirname, "../plugin");
    await droidInstaller.install({ ...context, command: ["seshi"] });
    const installed = JSON.parse(readFileSync(hooksPath(context), "utf8")).hooks;
    const shipped = JSON.parse(readFileSync(join(plugin, "hooks", "hooks.json"), "utf8")).hooks;
    expect(shipped).toEqual(installed);
    expect(readFileSync(join(plugin, "skills", "session-capture", "SKILL.md"), "utf8")).toBe(
      captureSkill(["seshi"]),
    );
    const manifest = JSON.parse(
      readFileSync(join(plugin, ".factory-plugin", "plugin.json"), "utf8"),
    );
    const market = JSON.parse(
      readFileSync(join(plugin, "../../../.factory-plugin/marketplace.json"), "utf8"),
    );
    expect(market.plugins).toEqual([
      expect.objectContaining({ name: manifest.name, source: "./integrations/droid/plugin" }),
    ]);
  });

  it("installs its hooks in the local settings, a status line and the skill, and removes them", async () => {
    expect(droidInstaller.detect(context)).toBe(false);
    const local = hooksPath(context);
    const settings = settingsPath(context);
    const report = await droidInstaller.install(context);
    expect(report.changed).toEqual([local, settings, skill()]);
    const hooks = JSON.parse(readFileSync(local, "utf8")).hooks;
    expect(Object.keys(hooks)).toEqual([...DROID_EVENTS]);
    expect(hooks.Stop).toEqual([
      {
        hooks: [{ type: "command", command: "/opt/seshi/bin/seshi hook droid Stop", timeout: 30 }],
      },
    ]);
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toMatchObject({
      command: commandLine(["/opt/seshi/bin/seshi", "statusline", "--agent", "droid"]),
    });
    expect(readFileSync(skill(), "utf8")).toContain("`droid` in Factory Droid");
    expect(droidInstaller.detect(context)).toBe(true);
    expect(await droidInstaller.status(context)).toMatchObject({ installed: true, notes: [] });
    expect((await droidInstaller.install(context)).changed).toEqual([]);

    expect((await droidInstaller.uninstall(context)).changed).toEqual([local, settings, skill()]);
    expect([local, skill()].filter((f) => existsSync(f))).toEqual([]);
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toBeUndefined();
    expect(await droidInstaller.status(context)).toMatchObject({ installed: false });
  });

  it("leaves the hooks in hooks.json and settings.json alone, and keeps others' in the local settings", async () => {
    mkdirSync(factory());
    const mine = { type: "command", command: "/usr/local/bin/audit.sh", timeout: 5 };
    const hooksJson = JSON.stringify({ Stop: [{ hooks: [mine] }] });
    writeFileSync(join(factory(), "hooks.json"), hooksJson);
    writeFileSync(
      settingsPath(context),
      JSON.stringify({ hooks: { SessionEnd: [{ hooks: [mine] }] } }),
    );
    const local = hooksPath(context);
    writeFileSync(
      local,
      '{\n  // machine only\n  "model": "custom:Mine",\n  "hooks": { "Stop": [{ "matcher": "", "hooks": [{ "type": "command", "command": "/usr/local/bin/audit.sh", "timeout": 5 }] }] }\n}\n',
    );
    const before = readFileSync(local, "utf8");

    await droidInstaller.install(context);
    expect(readFileSync(join(factory(), "hooks.json"), "utf8")).toBe(hooksJson);
    expect(JSON.parse(readFileSync(settingsPath(context), "utf8")).hooks).toEqual({
      SessionEnd: [{ hooks: [mine] }],
    });
    const written = readFileSync(local, "utf8");
    expect(written).toContain("// machine only");
    const stop = JSON.parse(written.replace("// machine only", "")).hooks.Stop;
    expect(stop).toHaveLength(2);
    expect(stop[0]).toEqual({ matcher: "", hooks: [mine] });
    expect(await droidInstaller.status(context)).toMatchObject({ installed: true });

    await droidInstaller.uninstall(context);
    const after = readFileSync(local, "utf8");
    expect(after).toContain("// machine only");
    const parsed = (text: string) => JSON.parse(text.replace("// machine only", ""));
    expect(parsed(after)).toEqual(parsed(before));
  });

  it("runs a status line you had first, and puts it back on uninstall", async () => {
    const settings = settingsPath(context);
    const theirs = { command: "my-line", padding: 1 };
    mkdirSync(factory());
    writeFileSync(settings, JSON.stringify({ logoAnimation: "off", statusLine: theirs }));
    await droidInstaller.install(context);
    const chain = join(factory(), "seshi-statusline.json");
    expect(JSON.parse(readFileSync(chain, "utf8"))).toEqual({
      statusLine: theirs,
      settingsFile: "settings.json",
      windowsShell: "cmd",
    });
    expect(JSON.parse(readFileSync(settings, "utf8"))).toMatchObject({
      logoAnimation: "off",
      statusLine: {
        padding: 1,
        command: commandLine([
          "/opt/seshi/bin/seshi",
          "statusline",
          "--agent",
          "droid",
          "--chain",
          chain,
        ]),
      },
    });
    await droidInstaller.uninstall(context);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
      logoAnimation: "off",
      statusLine: theirs,
    });
    expect(existsSync(chain)).toBe(false);
  });

  it("retires a removed local status line without restoring it to user settings", async () => {
    mkdirSync(factory());
    const local = hooksPath(context);
    const settings = settingsPath(context);
    const chain = join(factory(), "seshi-statusline.json");
    writeFileSync(local, JSON.stringify({ statusLine: { command: "local-only" } }));
    await droidInstaller.install(context);
    const changed = JSON.parse(readFileSync(local, "utf8"));
    delete changed.statusLine;
    writeFileSync(local, JSON.stringify(changed));
    expect((await droidInstaller.plan?.(context))?.files).toContainEqual(
      expect.objectContaining({ path: chain, action: "remove" }),
    );
    await droidInstaller.install(context);
    expect(existsSync(chain)).toBe(false);
    await droidInstaller.install(context);
    await droidInstaller.uninstall(context);
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toBeUndefined();
  });

  it("puts a kept status line back only in the settings file it came from", async () => {
    mkdirSync(factory());
    const local = hooksPath(context);
    const settings = settingsPath(context);
    writeFileSync(local, JSON.stringify({ statusLine: { command: "local-line" } }));
    await droidInstaller.install(context);
    // seshi's line, chaining the local one, copied into settings.json too.
    const ours = JSON.parse(readFileSync(local, "utf8")).statusLine;
    writeFileSync(settings, JSON.stringify({ statusLine: ours }));
    await droidInstaller.uninstall(context);
    expect(JSON.parse(readFileSync(local, "utf8")).statusLine).toEqual({ command: "local-line" });
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toBeUndefined();
  });

  it("keeps another program's hook in seshi's form, and seshi's under each matcher", async () => {
    mkdirSync(factory());
    const local = hooksPath(context);
    const audit = { type: "command", command: "/opt/team/audit hook droid Stop" };
    const ours = "/opt/seshi/bin/seshi hook droid SessionStart";
    const groups = ["startup", "resume"].map((matcher) => ({
      matcher,
      hooks: [{ type: "command", command: ours }],
    }));
    writeFileSync(
      local,
      JSON.stringify({ hooks: { Stop: [{ hooks: [audit] }], SessionStart: groups } }),
    );
    await droidInstaller.install(context);
    await droidInstaller.install(context);
    const hooks = JSON.parse(readFileSync(local, "utf8")).hooks;
    expect(hooks.Stop[0].hooks).toEqual([audit]);
    expect(hooks.SessionStart.map((g: { matcher?: string }) => g.matcher)).toEqual([
      "startup",
      "resume",
    ]);
    await droidInstaller.uninstall(context);
    expect(JSON.parse(readFileSync(local, "utf8"))).toEqual({
      hooks: { Stop: [{ hooks: [audit] }] },
    });
  });

  it("puts seshi's status line in the local settings when they set the one Droid shows", async () => {
    mkdirSync(factory());
    const local = hooksPath(context);
    const settings = settingsPath(context);
    writeFileSync(settings, JSON.stringify({ statusLine: { command: "user-line" } }));
    await droidInstaller.install(context);
    // A status line of seshi's in settings.json, chaining the person's.
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine.command).toContain("--chain");
    // Then they set one in the local settings, which Droid shows instead.
    const withLocal = JSON.parse(readFileSync(local, "utf8"));
    writeFileSync(local, JSON.stringify({ ...withLocal, statusLine: { command: "local-line" } }));
    expect((await droidInstaller.status(context)).notes).toContain(
      "Droid's status line is someone else's: run seshi capture install droid to show Session Capture after it",
    );
    await droidInstaller.install(context);
    const chain = join(factory(), "seshi-statusline.json");
    expect(JSON.parse(readFileSync(local, "utf8")).statusLine.command).toBe(
      commandLine(["/opt/seshi/bin/seshi", "statusline", "--agent", "droid", "--chain", chain]),
    );
    expect(JSON.parse(readFileSync(chain, "utf8")).statusLine).toEqual({ command: "local-line" });
    // settings.json has the person's own back.
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toEqual({ command: "user-line" });
    expect(await droidInstaller.status(context)).toMatchObject({ installed: true });

    await droidInstaller.uninstall(context);
    expect(JSON.parse(readFileSync(local, "utf8"))).toEqual({
      statusLine: { command: "local-line" },
    });
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toEqual({ command: "user-line" });
    expect(existsSync(chain)).toBe(false);
  });

  it("keeps the comments beside someone else's hooks in the local settings", async () => {
    mkdirSync(factory());
    const local = hooksPath(context);
    writeFileSync(
      local,
      '{\n  "hooks": {\n    // audit every finished turn\n    "Stop": [{ "hooks": [{ "type": "command", "command": "/usr/local/bin/audit.sh" }] }],\n    "Notification": [] // desktop alerts\n  }\n}\n',
    );
    await droidInstaller.install(context);
    const text = readFileSync(local, "utf8");
    expect(text).toContain("// audit every finished turn");
    expect(text).toMatch(/"Notification": \[\],? \/\/ desktop alerts/);
    await droidInstaller.uninstall(context);
    const after = readFileSync(local, "utf8");
    expect(after).toContain("// audit every finished turn");
    expect(after).toContain('"Notification": [] // desktop alerts');
  });

  it("keeps local settings that held only comments, through install and uninstall", async () => {
    mkdirSync(factory());
    const local = hooksPath(context);
    writeFileSync(local, "{\n  // machine-only settings go here\n}\n");
    await droidInstaller.install(context);
    await droidInstaller.uninstall(context);
    expect(readFileSync(local, "utf8")).toContain("// machine-only settings go here");
  });

  it("moves seshi's entries to another command where they are, keeping a timeout someone set", async () => {
    const a = { ...context, command: ["/opt/a/run"] };
    const b = { ...context, command: ["/opt/b/run"] };
    await droidInstaller.install(a);
    const local = hooksPath(context);
    const tuned = JSON.parse(readFileSync(local, "utf8"));
    tuned.hooks.Stop[0].hooks[0].timeout = 73;
    writeFileSync(local, JSON.stringify(tuned));
    await droidInstaller.install(b);
    const stop = JSON.parse(readFileSync(local, "utf8")).hooks.Stop;
    expect(stop).toEqual([
      { hooks: [{ type: "command", command: "/opt/b/run hook droid Stop", timeout: 73 }] },
    ]);
    // A's status line is seshi's, known by the program A's hooks ran: no chain to it.
    expect(JSON.parse(readFileSync(settingsPath(context), "utf8")).statusLine.command).toBe(
      commandLine(["/opt/b/run", "statusline", "--agent", "droid"]),
    );
    expect(existsSync(join(factory(), "seshi-statusline.json"))).toBe(false);
  });

  it("says which hooks are missing", async () => {
    await droidInstaller.install(context);
    const local = hooksPath(context);
    const written = JSON.parse(readFileSync(local, "utf8"));
    delete written.hooks.SessionEnd;
    writeFileSync(local, JSON.stringify(written));
    expect((await droidInstaller.status(context)).notes).toEqual([
      "hooks missing for SessionEnd: run seshi capture install droid",
    ]);
  });

  it("refuses to install over an event it cannot read, and uninstall leaves unreadable hooks", async () => {
    mkdirSync(factory());
    const odd = JSON.stringify({ hooks: { Stop: { hooks: [] } } });
    writeFileSync(hooksPath(context), odd);
    await expect(droidInstaller.install(context)).rejects.toThrow(
      "Droid's settings.local.json has hooks for Stop that are not a list of groups",
    );
    expect(readFileSync(hooksPath(context), "utf8")).toBe(odd);
    writeFileSync(hooksPath(context), JSON.stringify({ hooks: "theirs" }));
    expect((await droidInstaller.uninstall(context)).changed).not.toContain(hooksPath(context));
    expect(JSON.parse(readFileSync(hooksPath(context), "utf8"))).toEqual({ hooks: "theirs" });
  });

  it("takes out seshi's hooks under any event, not only the ones it installs", async () => {
    mkdirSync(factory());
    const old = { type: "command", command: "/opt/seshi/bin/seshi hook droid Retired" };
    const theirs = { type: "command", command: "/usr/local/bin/audit.sh" };
    writeFileSync(
      hooksPath(context),
      JSON.stringify({ hooks: { Retired: [{ hooks: [old] }], Stop: [{ hooks: [theirs] }] } }),
    );
    await droidInstaller.uninstall(context);
    expect(JSON.parse(readFileSync(hooksPath(context), "utf8"))).toEqual({
      hooks: { Stop: [{ hooks: [theirs] }] },
    });
  });

  it("removes local settings left with only an empty hooks table and seshi's status line", async () => {
    mkdirSync(factory());
    const local = hooksPath(context);
    writeFileSync(local, JSON.stringify({ statusLine: { command: "local-only" } }));
    await droidInstaller.install(context);
    // seshi's hooks taken out by hand, and the saved status line gone: only seshi's line is left.
    rmSync(join(factory(), "seshi-statusline.json"));
    const written = JSON.parse(readFileSync(local, "utf8"));
    writeFileSync(local, JSON.stringify({ ...written, hooks: {} }));
    await droidInstaller.uninstall(context);
    expect(existsSync(local)).toBe(false);
  });

  it("writes nothing when the local settings are not ones Droid reads", async () => {
    mkdirSync(factory());
    writeFileSync(hooksPath(context), "{,}\n");
    await expect(droidInstaller.install(context)).rejects.toThrow();
    expect(readFileSync(hooksPath(context), "utf8")).toBe("{,}\n");
    expect(existsSync(settingsPath(context))).toBe(false);
  });
});
