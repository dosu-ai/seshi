import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CaptureHost, commandLine, hookHandler, SKILL_MARKER } from "@seshi/kit";
import { VERSION } from "@seshi/model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLAUDE_CODE_CAPTURE,
  CLAUDE_CODE_EVENTS,
  chainedStatusPath,
  claudeAccountIds,
  claudeCodeInstaller,
  claudeFolders,
  cloudFolder,
  identifyClaudeTranscript,
  locateClaudeTranscript,
  sessionCaptureSkill,
} from "./capture";
import { cloudScript, pluginScript } from "./cloud";

const HOOKS = join(import.meta.dirname, "../testdata/hooks");
const payload = (name: string) => JSON.parse(readFileSync(join(HOOKS, `${name}.json`), "utf8"));

let home: string;
let host: CaptureHost;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-claude-"));
  host = { env: {}, home, platform: "linux" };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Every file and folder under `home`, each file with its text: what an uninstall that fails must
 * leave as it was. */
const everything = () =>
  Object.fromEntries(
    (readdirSync(home, { recursive: true }) as string[])
      .sort()
      .map((p) => [
        p,
        lstatSync(join(home, p)).isFile() ? readFileSync(join(home, p), "utf8") : "/",
      ]),
  );

const parse = (event: string, body: unknown, h = host) => {
  const handler = hookHandler(CLAUDE_CODE_CAPTURE, event);
  if (!handler) throw new Error(`no ${event}`);
  return handler.parse(body, h);
};

describe("Claude Code's hooks (F9.2)", () => {
  it("captures the session on Stop, PreCompact and SessionEnd (final)", () => {
    for (const event of ["Stop", "PreCompact"]) {
      expect(parse(event, payload(event))).toEqual({
        captures: [
          {
            session_id: "1f2e3d4c-5b6a-4789-9abc-def012345678",
            transcript_path:
              "/Users/dev/.claude/projects/-Users-dev-code-app/1f2e3d4c-5b6a-4789-9abc-def012345678.jsonl",
            cwd: "/Users/dev/code/app",
          },
        ],
      });
    }
    expect(parse("SessionEnd", payload("SessionEnd")).captures[0]?.final).toBe(true);
  });

  it("captures a subagent's own transcript as its own session, child of the main one", () => {
    const transcript = join(home, "subagents", "agent-a1b2c3.jsonl");
    mkdirSync(join(home, "subagents"));
    writeFileSync(transcript, "");
    const body = { ...payload("SubagentStop"), agent_transcript_path: transcript };
    const { captures } = parse("SubagentStop", body);
    expect(captures[1]).toEqual({
      session_id: "agent-a1b2c3",
      transcript_path: transcript,
      cwd: "/Users/dev/code/app",
      parent_session_id: "1f2e3d4c-5b6a-4789-9abc-def012345678",
      final: true,
    });
    expect(parse("SubagentStop", payload("SubagentStop-older")).captures).toHaveLength(1);
  });

  it("leaves out a subagent whose transcript Claude Code never wrote, and keeps the main one", () => {
    // The fixture names a transcript under /Users/dev that is not on this machine.
    expect(parse("SubagentStop", payload("SubagentStop")).captures).toEqual([
      {
        session_id: "1f2e3d4c-5b6a-4789-9abc-def012345678",
        transcript_path:
          "/Users/dev/.claude/projects/-Users-dev-code-app/1f2e3d4c-5b6a-4789-9abc-def012345678.jsonl",
        cwd: "/Users/dev/code/app",
      },
    ]);
  });

  it("exports the session id on SessionStart for the /session-capture skill, when Claude Code gives a file", () => {
    expect(parse("SessionStart", payload("SessionStart"))).toEqual({ captures: [] });
    const withFile = { ...host, env: { CLAUDE_ENV_FILE: "/tmp/env" } };
    expect(parse("SessionStart", payload("SessionStart"), withFile).exportEnv).toEqual({
      file: "/tmp/env",
      vars: {
        SESHI_SESSION_ID: "1f2e3d4c-5b6a-4789-9abc-def012345678",
        SESHI_AGENT: "claude-code",
      },
    });
  });

  it("refuses a payload with no session", () => {
    expect(() => parse("Stop", {})).toThrow("no session_id");
    expect(() => parse("Stop", [])).toThrow("not a JSON object");
  });
});

describe("Claude Code's events", () => {
  it("are named as a type, so a misspelt one doesn't compile where it is compared", () => {
    // @ts-expect-error: not one of Claude Code's events
    expect(CLAUDE_CODE_EVENTS.some((event) => event === "SessionStarted")).toBe(false);
    expect(CLAUDE_CODE_EVENTS[0]).toBe("SessionStart");
  });
});

describe("Claude Code's hooks run by other agents", () => {
  const SESSION = "1f2e3d4c-5b6a-4789-9abc-def012345678";
  const CLAUDE_PATH = `/Users/dev/.claude/projects/-Users-dev-code-app/${SESSION}.jsonl`;
  const devin = { ...host, env: { DEVIN_PROJECT_DIR: "/Users/dev/code/app" } };

  it("ignores Devin, which reads ~/.claude/settings.json and sends no transcript", () => {
    const body = { hook_event_name: "Stop", session_id: "devin-1", prompt_id: "p1" };
    for (const event of ["Stop", "PreCompact", "SessionEnd", "SubagentStop"]) {
      const result = parse(event, { ...body, hook_event_name: event }, devin);
      expect(result.captures).toEqual([]);
      expect(result.ignored).toContain("Devin");
    }
    // Nor does it write Claude Code's env file for Devin's session.
    const withFile = { ...devin, env: { ...devin.env, CLAUDE_ENV_FILE: "/tmp/env" } };
    expect(
      parse("SessionStart", { hook_event_name: "SessionStart", session_id: "devin-1" }, withFile),
    ).toMatchObject({ captures: [], ignored: expect.stringContaining("Devin") });
  });

  it("ignores Grok Build, Cursor, and payloads that name the session sessionId", () => {
    const grok = { ...host, env: { GROK_HOOK_EVENT: "Stop", GROK_SESSION_ID: "g1" } };
    expect(parse("Stop", { session_id: "g1", hook_event_name: "Stop" }, grok).ignored).toContain(
      "Grok Build",
    );
    const cursorStop = JSON.parse(
      readFileSync(join(HOOKS, "../../../cursor/testdata/hooks/stop.json"), "utf8"),
    );
    expect(parse("Stop", cursorStop).ignored).toContain("cursor_version");
    expect(parse("Stop", { sessionId: "s1", hookEventName: "Stop", cwd: "/w" }).ignored).toContain(
      "sessionId",
    );
  });

  it("ignores a transcript in another agent's folders, such as Copilot's", () => {
    const copilot = {
      hook_event_name: "Stop",
      session_id: "c1",
      transcript_path: "/Users/dev/.copilot/session-state/c1/events.jsonl",
      cwd: "/Users/dev/code/app",
    };
    const result = parse("Stop", copilot);
    expect(result.captures).toEqual([]);
    expect(result.ignored).toContain(
      "Copilot (its transcript /Users/dev/.copilot/session-state/c1",
    );
    // COPILOT_HOME moved, Cursor's own folder, and the other agents' homes.
    for (const [path, who] of [
      ["/srv/copilot-home/session-state/c1/events.jsonl", "Copilot"],
      ["/Users/dev/.cursor/projects/app/agent-transcripts/c1/c1.jsonl", "Cursor"],
      ["/Users/dev/.gemini/tmp/app/chats/session-2026-12-01T10-00-c1.jsonl", "Gemini CLI"],
      ["/Users/dev/.factory/sessions/-Users-dev-app/c1.jsonl", "Factory Droid"],
      ["/Users/dev/.grok/sessions/c1/updates.jsonl", "Grok Build"],
    ]) {
      expect(parse("Stop", { ...copilot, transcript_path: path }).ignored).toContain(who);
    }
  });

  it("ignores Copilot's calls that name no transcript, by the COPILOT_CLI it sets for hooks", () => {
    // Copilot runs a repository's .claude/settings.json; its SessionEnd carries no path.
    const copilot = { ...host, env: { COPILOT_CLI: "1", COPILOT_PROJECT_DIR: "/work/app" } };
    const end = { hook_event_name: "SessionEnd", session_id: "c1", cwd: "/work/app" };
    expect(parse("SessionEnd", end, copilot)).toMatchObject({
      captures: [],
      ignored: expect.stringContaining("Copilot (COPILOT_CLI is set)"),
    });
  });

  it("keeps Claude Code's own sessions, wherever it is started from", () => {
    const stop = { hook_event_name: "Stop", session_id: SESSION, transcript_path: CLAUDE_PATH };
    // A Claude Code session started from Devin's shell inherits DEVIN_PROJECT_DIR.
    expect(parse("Stop", stop, devin)).toEqual({
      captures: [{ session_id: SESSION, transcript_path: CLAUDE_PATH }],
    });
    // `claude --print` sends no transcript path; CLAUDE_CONFIG_DIR moves the folder; Windows.
    expect(parse("Stop", { hook_event_name: "Stop", session_id: SESSION }).captures).toHaveLength(
      1,
    );
    // A path in no agent's folders stays Claude Code's: the sweep would never find it there.
    for (const path of [
      `/opt/claude-config/projects/-srv-app/${SESSION}.jsonl`,
      `C:\\Users\\dev\\.claude\\projects\\C--code-app\\${SESSION}.jsonl`,
      "/tmp/seshi-hook-budget/session.jsonl",
    ]) {
      expect(parse("Stop", { ...stop, transcript_path: path }).ignored).toBeUndefined();
    }
  });
});

describe("Claude Code's hooks in a cloud session", () => {
  const SERVER = "https://seshi.acme.com";
  const stop = (cwd: string) => ({ hook_event_name: "Stop", session_id: "s1", cwd });
  const cloud = (project: string, more: Record<string, string> = {}) => ({
    ...host,
    env: { CLAUDE_CODE_REMOTE: "true", CLAUDE_PROJECT_DIR: project, ...more },
  });
  /** A repository whose committed cloud hooks name SERVER, signed in on this VM or not. */
  const repository = (signedIn: boolean) => {
    const project = join(home, "app");
    mkdirSync(join(project, ".claude"), { recursive: true });
    writeFileSync(join(project, ".claude", "seshi-cloud.sh"), cloudScript(SERVER, "1.2.3"));
    const state = join(home, ".local", "state", cloudFolder(SERVER));
    mkdirSync(state, { recursive: true });
    if (signedIn) writeFileSync(join(state, "signed-in"), "");
    return { project, state };
  };

  it("leaves the session to the repository's own cloud hooks once they have signed in", () => {
    const { project, state } = repository(true);
    expect(parse("Stop", stop(project), cloud(project))).toMatchObject({
      captures: [],
      ignored: expect.stringContaining(`which capture it to ${SERVER}`),
    });
    // Their own calls, which say so, capture it.
    expect(
      parse(
        "Stop",
        stop(project),
        cloud(project, { SESHI_CLOUD_HOOKS: "1", XDG_STATE_HOME: state }),
      ).captures,
    ).toHaveLength(1);
    // Their seshi, reached through the session's PATH by another hook, is not them.
    expect(
      parse("Stop", stop(project), cloud(project, { XDG_STATE_HOME: state })).captures,
    ).toEqual([]);
    // On a laptop, the person's hooks capture as ever.
    const laptop = { ...host, env: { CLAUDE_PROJECT_DIR: project } };
    expect(parse("Stop", stop(project), laptop).captures).toHaveLength(1);
  });

  it("captures the session while those hooks have not signed in (blocked, or a failed sign-in)", () => {
    const { project } = repository(false);
    expect(parse("Stop", stop(project), cloud(project)).captures).toHaveLength(1);
  });

  it("judges a session with several repositories by each clone it starts above", () => {
    const workspace = join(home, "workspace");
    for (const name of ["payments", "web"])
      mkdirSync(join(workspace, name, ".git"), { recursive: true });
    mkdirSync(join(workspace, "notes"));
    expect(parse("Stop", stop(workspace), cloud(workspace)).captures[0]?.folders).toEqual([
      join(workspace, "payments"),
      join(workspace, "web"),
    ]);
    // Its subagents too.
    const transcript = join(home, "agent-a1.jsonl");
    writeFileSync(transcript, "");
    const subagent = {
      ...stop(workspace),
      hook_event_name: "SubagentStop",
      agent_id: "a1",
      agent_transcript_path: transcript,
    };
    const { captures } = parse("SubagentStop", subagent, cloud(workspace));
    expect(captures.map((capture) => capture.folders)).toEqual([
      [join(workspace, "payments"), join(workspace, "web")],
      [join(workspace, "payments"), join(workspace, "web")],
    ]);
    // A session in one repository is judged by it, and a laptop's session as ever.
    const one = join(workspace, "web");
    expect(parse("Stop", stop(one), cloud(one)).captures[0]?.folders).toBeUndefined();
    expect(parse("Stop", stop(workspace)).captures[0]?.folders).toBeUndefined();
  });
});

describe("Claude Code's transcripts", () => {
  const head = [
    JSON.stringify({ type: "summary", summary: "x" }),
    JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "sess1",
      cwd: "/repo",
      timestamp: "2026-09-01T00:00:00.000Z",
      message: { role: "user", content: "hi" },
    }),
    "{partial",
  ].join("\n");

  it("are known by their file name, folder and first time", () => {
    expect(identifyClaudeTranscript("/p/proj/sess1.jsonl", head)).toEqual({
      session_id: "sess1",
      cwd: "/repo",
      started_at: "2026-09-01T00:00:00.000Z",
    });
    expect(identifyClaudeTranscript("/p/proj/sess1/subagents/agent-9.jsonl", head)).toEqual({
      session_id: "agent-9",
      cwd: "/repo",
      started_at: "2026-09-01T00:00:00.000Z",
      parent_session_id: "sess1",
    });
    expect(identifyClaudeTranscript("/p/proj/x.jsonl", '{"role":"user"}\n')).toBeNull();
    expect(identifyClaudeTranscript("/p/proj/x.txt", head)).toBeNull();
  });

  it("name each folder their records were written in, in order", () => {
    const record = (cwd: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        type: "user",
        sessionId: "sess1",
        cwd,
        message: { content: "hi" },
        ...extra,
      });
    const lines = [
      JSON.stringify({ type: "summary", summary: "x" }),
      record("/repo/app"),
      record("/repo/app"),
      // A folder a tool was given is not one the session was in.
      record("/repo/app", { toolUseResult: { cwd: "/elsewhere" } }),
      record("/home/alice/notes"),
      record("/repo/app"),
      "{partial",
    ];
    expect(claudeFolders(lines.join("\n"))).toEqual([
      "/repo/app",
      "/home/alice/notes",
      "/repo/app",
    ]);
    expect(CLAUDE_CODE_CAPTURE.folders).toBe(claudeFolders);
  });

  it("are found by id, under CLAUDE_CONFIG_DIR when it is set, and swept from projects/", () => {
    const projects = join(home, ".claude", "projects");
    mkdirSync(join(projects, "p", "s1", "subagents"), { recursive: true });
    writeFileSync(join(projects, "p", "s1.jsonl"), head);
    writeFileSync(join(projects, "p", "s1", "subagents", "agent-7.jsonl"), head);
    expect(locateClaudeTranscript("s1", host)).toBe(join(projects, "p", "s1.jsonl"));
    expect(locateClaudeTranscript("agent-7", host)).toBe(
      join(projects, "p", "s1", "subagents", "agent-7.jsonl"),
    );
    expect(locateClaudeTranscript("missing", host)).toBeUndefined();
    expect(locateClaudeTranscript("../etc", host)).toBeUndefined();
    const elsewhere = { ...host, env: { CLAUDE_CONFIG_DIR: "~/alt" } };
    expect(CLAUDE_CODE_CAPTURE.sweep[0]?.resolve?.(elsewhere)).toBe(join(home, "alt", "projects"));
    const match = CLAUDE_CODE_CAPTURE.sweep[0]?.match;
    expect(match?.("p/s1.jsonl")).toBe(true);
    expect(match?.("p/s1/subagents/agent-7.jsonl")).toBe(true);
    expect(match?.("p/s1/tool-results/x.jsonl")).toBe(false);
  });

  it("reads the account id, and nothing else, from ~/.claude.json", () => {
    expect(claudeAccountIds(host)).toEqual({});
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        oauthAccount: { accountUuid: "acct-1", emailAddress: "a@b" },
        primaryApiKey: "sk-…",
      }),
    );
    expect(claudeAccountIds(host)).toEqual({ anthropic: "acct-1" });
  });
});

describe("the installer (F9.6)", () => {
  const settings = () => join(home, ".claude", "settings.json");
  const context = () => ({ ...host, command: ["/opt/seshi/bin/seshi"] });

  it("merges seshi's hooks, status line and skill, keeping what was there", async () => {
    mkdirSync(join(home, ".claude"));
    writeFileSync(
      settings(),
      JSON.stringify({
        model: "opus",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard" }] }],
        },
      }),
    );
    expect(claudeCodeInstaller.detect(host)).toBe(true);
    const report = await claudeCodeInstaller.install(context());
    expect(report.changed).toEqual([
      settings(),
      join(home, ".claude", "skills", "session-capture", "SKILL.md"),
    ]);
    const written = JSON.parse(readFileSync(settings(), "utf8"));
    expect(written.model).toBe("opus");
    expect(written.hooks.Stop).toEqual([
      { hooks: [{ type: "command", command: "say done" }] },
      {
        hooks: [
          { type: "command", command: "/opt/seshi/bin/seshi hook claude-code Stop", timeout: 30 },
        ],
      },
    ]);
    expect(written.hooks.PreToolUse).toHaveLength(1);
    for (const event of CLAUDE_CODE_EVENTS) expect(written.hooks[event]).toBeDefined();
    expect(written.statusLine).toEqual({
      type: "command",
      command: "/opt/seshi/bin/seshi statusline",
      padding: 0,
    });
    expect(
      readFileSync(join(home, ".claude", "skills", "session-capture", "SKILL.md"), "utf8"),
    ).toContain("/opt/seshi/bin/seshi capture off --session");
    expect((await claudeCodeInstaller.status(context())).installed).toBe(true);

    // Twice is the same as once; a new command replaces the old one in place.
    await claudeCodeInstaller.install({ ...host, command: ["seshi"] });
    const again = JSON.parse(readFileSync(settings(), "utf8"));
    expect(again.hooks.Stop).toHaveLength(2);
    expect(again.hooks.Stop[1].hooks[0].command).toBe("seshi hook claude-code Stop");
  });

  it("preserves other programs using the same hook arguments and each session-start matcher", async () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    const audit = { type: "command", command: "/opt/team/audit hook claude-code Stop" };
    const statusLine = { command: "/opt/team/audit statusline" };
    const groups = ["startup", "resume"].map((matcher) => ({
      matcher,
      hooks: [{ type: "command", command: "seshi hook claude-code SessionStart" }],
    }));
    writeFileSync(
      settings(),
      JSON.stringify({ hooks: { Stop: [{ hooks: [audit] }], SessionStart: groups }, statusLine }),
    );
    await claudeCodeInstaller.install(context());
    await claudeCodeInstaller.install(context());
    const after = JSON.parse(readFileSync(settings(), "utf8"));
    expect(after.hooks.Stop[0].hooks).toEqual([audit]);
    expect(after.hooks.SessionStart.map((g: { matcher: string }) => g.matcher)).toEqual([
      "startup",
      "resume",
    ]);
    await claudeCodeInstaller.uninstall(context());
    expect(JSON.parse(readFileSync(settings(), "utf8"))).toEqual({
      hooks: { Stop: [{ hooks: [audit] }] },
      statusLine,
    });
  });

  it("runs someone else's status line before its own, keeps their skill, and says so", async () => {
    mkdirSync(join(home, ".claude", "skills", "session-capture"), { recursive: true });
    const theirs = { type: "command", command: "~/.claude/my-line.py", padding: 1 };
    writeFileSync(settings(), JSON.stringify({ statusLine: theirs }));
    writeFileSync(join(home, ".claude", "skills", "session-capture", "SKILL.md"), "mine");
    const report = await claudeCodeInstaller.install(context());
    expect(report.notes).toHaveLength(2);
    const chain = chainedStatusPath(context());
    expect(report.notes[0]).toContain(`yours is kept in ${chain}`);
    expect(JSON.parse(readFileSync(settings(), "utf8")).statusLine).toEqual({
      type: "command",
      command: commandLine(["/opt/seshi/bin/seshi", "statusline", "--chain", chain]),
      padding: 1,
    });
    expect(JSON.parse(readFileSync(chain, "utf8"))).toEqual({ statusLine: theirs });
    expect(
      readFileSync(join(home, ".claude", "skills", "session-capture", "SKILL.md"), "utf8"),
    ).toBe("mine");
    // Twice is once: the saved status line stays theirs, not seshi's.
    await claudeCodeInstaller.install(context());
    expect(JSON.parse(readFileSync(chain, "utf8"))).toEqual({ statusLine: theirs });
    expect((await claudeCodeInstaller.status(context())).notes).toEqual([
      expect.stringContaining(`yours is kept in ${chain}`),
    ]);
    // Uninstall puts theirs back.
    const removed = await claudeCodeInstaller.uninstall(context());
    expect(removed.changed).toContain(chain);
    expect(JSON.parse(readFileSync(settings(), "utf8")).statusLine).toEqual(theirs);
    expect(existsSync(chain)).toBe(false);
  });

  it("keeps the line it chains when someone quoted the saved file's path by hand", async () => {
    mkdirSync(join(home, ".claude"));
    const theirs = { type: "command", command: "~/.claude/my-line.py" };
    writeFileSync(settings(), JSON.stringify({ statusLine: theirs }));
    await claudeCodeInstaller.install(context());
    const chain = chainedStatusPath(context());
    const quoted = `/opt/seshi/bin/seshi statusline --chain "${chain}"`;
    const edited = JSON.parse(readFileSync(settings(), "utf8"));
    writeFileSync(
      settings(),
      JSON.stringify({ statusLine: { ...edited.statusLine, command: quoted } }),
    );
    // Still chained: install keeps the saved line and seshi's runs it first.
    await claudeCodeInstaller.install(context());
    expect(JSON.parse(readFileSync(settings(), "utf8")).statusLine.command).toBe(
      commandLine(["/opt/seshi/bin/seshi", "statusline", "--chain", chain]),
    );
    writeFileSync(
      settings(),
      JSON.stringify({ statusLine: { ...edited.statusLine, command: quoted } }),
    );
    await claudeCodeInstaller.uninstall(context());
    expect(JSON.parse(readFileSync(settings(), "utf8")).statusLine).toEqual(theirs);
    expect(existsSync(chain)).toBe(false);
  });

  it("knows its status line by the command install ran it with, whatever its name", async () => {
    mkdirSync(join(home, ".claude"));
    const theirs = { type: "command", command: "~/.claude/my-line.py" };
    writeFileSync(settings(), JSON.stringify({ statusLine: theirs }));
    const wrapped = { ...host, command: ["/opt/tools/session-wrapper"] };
    await claudeCodeInstaller.install(wrapped);
    // A second install leaves theirs saved, rather than saving its own line, which would run itself.
    await claudeCodeInstaller.install(wrapped);
    const chain = chainedStatusPath(wrapped);
    expect(JSON.parse(readFileSync(chain, "utf8"))).toEqual({ statusLine: theirs });
    expect((await claudeCodeInstaller.status(wrapped)).notes).toEqual([
      expect.stringContaining(`yours is kept in ${chain}`),
    ]);
    await claudeCodeInstaller.uninstall(wrapped);
    expect(JSON.parse(readFileSync(settings(), "utf8")).statusLine).toEqual(theirs);
    expect(existsSync(chain)).toBe(false);
  });

  it("removes only its own entries on uninstall", async () => {
    mkdirSync(join(home, ".claude"));
    writeFileSync(
      settings(),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } }),
    );
    await claudeCodeInstaller.install(context());
    const report = await claudeCodeInstaller.uninstall(context());
    expect(report.changed).toContain(settings());
    expect(JSON.parse(readFileSync(settings(), "utf8"))).toEqual({
      hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] },
    });
    expect(existsSync(join(home, ".claude", "skills", "session-capture"))).toBe(false);
    expect((await claudeCodeInstaller.status(context())).installed).toBe(false);
    expect((await claudeCodeInstaller.uninstall(context())).changed).toEqual([]);
  });

  it("refuses a settings file it cannot read rather than overwrite it", async () => {
    mkdirSync(join(home, ".claude"));
    writeFileSync(settings(), "{ not json");
    await expect(claudeCodeInstaller.install(context())).rejects.toThrow(/not valid JSON/);
    await expect(claudeCodeInstaller.plan?.(context())).rejects.toThrow(/not valid JSON/);
    expect(readFileSync(settings(), "utf8")).toBe("{ not json");
  });

  it("keeps its skill when the uninstall stops at a settings file it cannot read", async () => {
    await claudeCodeInstaller.install(context());
    writeFileSync(settings(), "{ not json");
    await expect(claudeCodeInstaller.uninstall(context())).rejects.toThrow(/not valid JSON/);
    expect(existsSync(join(home, ".claude", "skills", "session-capture", "SKILL.md"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "keeps its hooks when the uninstall stops at a skill it cannot remove",
    async () => {
      await claudeCodeInstaller.install(context());
      const folder = join(home, ".claude", "skills", "session-capture");
      rmSync(folder, { recursive: true });
      writeFileSync(folder, "not a folder");
      const before = everything();
      await expect(claudeCodeInstaller.uninstall(context())).rejects.toThrow(/ENOTDIR/);
      expect(everything()).toEqual(before);
    },
  );

  it("leaves others' empty events alone, and refuses to install over an event it cannot read", async () => {
    mkdirSync(join(home, ".claude"));
    const theirs = { hooks: { Notification: [], Stop: [{ hooks: [] }] } };
    writeFileSync(settings(), JSON.stringify(theirs));
    expect(await claudeCodeInstaller.uninstall(context())).toMatchObject({ changed: [] });
    expect(JSON.parse(readFileSync(settings(), "utf8"))).toEqual(theirs);
    await claudeCodeInstaller.install(context());
    await claudeCodeInstaller.uninstall(context());
    expect(JSON.parse(readFileSync(settings(), "utf8")).hooks).toEqual(theirs.hooks);
    writeFileSync(settings(), JSON.stringify({ hooks: { Stop: { hooks: [] } } }));
    await expect(claudeCodeInstaller.install(context())).rejects.toThrow(
      "Claude Code's settings.json has hooks for Stop that are not a list of groups",
    );
  });

  it("drops an empty hooks table when it writes the settings", async () => {
    mkdirSync(join(home, ".claude"));
    writeFileSync(settings(), JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
    await claudeCodeInstaller.install(context());
    const written = JSON.parse(readFileSync(settings(), "utf8"));
    writeFileSync(settings(), JSON.stringify({ ...written, hooks: {} }));
    await claudeCodeInstaller.uninstall(context());
    expect(JSON.parse(readFileSync(settings(), "utf8"))).toEqual({
      statusLine: { type: "command", command: "mine" },
    });
  });

  it("leaves a hook group it cannot read as it is, and takes out the rest of seshi's", async () => {
    await claudeCodeInstaller.install(context());
    const written = JSON.parse(readFileSync(settings(), "utf8"));
    written.hooks.Stop.push({ hooks: {} });
    writeFileSync(settings(), JSON.stringify(written));
    await claudeCodeInstaller.uninstall(context());
    expect(JSON.parse(readFileSync(settings(), "utf8")).hooks).toEqual({ Stop: [{ hooks: {} }] });
  });

  it("changes nothing when the status line it kept is not a file", async () => {
    mkdirSync(join(home, ".claude"));
    writeFileSync(settings(), JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
    await claudeCodeInstaller.install(context());
    const chain = chainedStatusPath(context());
    rmSync(chain);
    mkdirSync(chain);
    const before = everything();
    await expect(claudeCodeInstaller.uninstall(context())).rejects.toThrow(/is not a file/);
    expect(everything()).toEqual(before);
  });

  // root reads through any mode.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "still shows its hooks when the skills folder cannot be read",
    async () => {
      await claudeCodeInstaller.install(context());
      const skills = join(home, ".claude", "skills");
      chmodSync(skills, 0o000);
      try {
        const status = await claudeCodeInstaller.status(context());
        expect(status.installed).toBe(true);
        expect(status.files[1]).toMatchObject({ present: false, ours: false });
        expect(status.notes).toEqual([
          `${skills} cannot be read (EACCES), so whether the session-capture skill is there is not known`,
        ]);
      } finally {
        chmodSync(skills, 0o755);
      }
    },
  );

  it("plans what install writes and removes, writing nothing", async () => {
    const skills = join(home, ".claude", "skills");
    const old = join(skills, "seshi", "SKILL.md");
    mkdirSync(join(skills, "seshi"), { recursive: true });
    writeFileSync(settings(), JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
    writeFileSync(old, `${SKILL_MARKER}\n`);
    writeFileSync(join(skills, "seshi", "notes.md"), "mine\n");
    const before = everything();
    const plan = await claudeCodeInstaller.plan?.(context());
    expect(everything()).toEqual(before);
    expect(plan?.files.map((f) => [f.path, f.action])).toEqual([
      [settings(), "modify"],
      [chainedStatusPath(host), "create"],
      [join(skills, "session-capture", "SKILL.md"), "create"],
      [old, "remove"],
    ]);
    expect(plan?.notes).toEqual([expect.stringContaining("already had a status line")]);

    await claudeCodeInstaller.install(context());
    expect(existsSync(old)).toBe(false);
    expect(readFileSync(join(skills, "seshi", "notes.md"), "utf8")).toBe("mine\n");
    expect((await claudeCodeInstaller.plan?.(context()))?.files.map((f) => f.action)).toEqual([
      "unchanged",
      "unchanged",
    ]);
    // What the plan calls unchanged, a second install leaves as it is: same file, same time.
    const stamp = (p: string) => [statSync(p).ino, statSync(p).mtimeMs];
    const skill = join(skills, "session-capture", "SKILL.md");
    const stamps = [settings(), chainedStatusPath(host), skill].map(stamp);
    expect(await claudeCodeInstaller.install(context())).toEqual({ changed: [], notes: [] });
    expect([settings(), chainedStatusPath(host), skill].map(stamp)).toEqual(stamps);
    await claudeCodeInstaller.uninstall(context());
    expect(readFileSync(join(skills, "seshi", "notes.md"), "utf8")).toBe("mine\n");
  });

  it("ships the same hooks and skill as a plugin", () => {
    const plugin = join(import.meta.dirname, "../plugin");
    const hooks = JSON.parse(readFileSync(join(plugin, "hooks", "hooks.json"), "utf8")).hooks;
    expect(Object.keys(hooks)).toEqual([...CLAUDE_CODE_EVENTS]);
    for (const event of CLAUDE_CODE_EVENTS) {
      expect(hooks[event][0].hooks[0]).toEqual({
        type: "command",
        command: `seshi hook claude-code ${event}`,
        timeout: 30,
      });
    }
    // And on SessionStart the cloud setup, which may install seshi with npm first; it does
    // nothing outside a cloud session (cloud.test.ts runs it).
    expect(hooks.SessionStart[0].hooks.slice(1)).toEqual([
      { type: "command", command: `sh "\${CLAUDE_PLUGIN_ROOT}/hooks/capture.sh"`, timeout: 180 },
    ]);
    expect(
      readFileSync(join(plugin, "hooks", "capture.sh"), "utf8"),
      "write plugin/hooks/capture.sh from pluginScript(VERSION) again (see plugin/README.md)",
    ).toBe(pluginScript(VERSION));
    expect(readFileSync(join(plugin, "skills", "session-capture", "SKILL.md"), "utf8")).toBe(
      sessionCaptureSkill(["seshi"]),
    );
    expect(
      JSON.parse(readFileSync(join(plugin, ".claude-plugin", "plugin.json"), "utf8")).name,
    ).toBe("seshi");
  });

  it("ships the setup guide as the plugin's /seshi:setup skill, word for word", () => {
    const skill = readFileSync(
      join(import.meta.dirname, "../plugin/skills/setup/SKILL.md"),
      "utf8",
    );
    const guide = readFileSync(join(import.meta.dirname, "../../../docs/agent-setup.md"), "utf8");
    const body = skill.replace(/^---\n[\s\S]*?\n---\n/, "");
    expect(body).not.toBe(skill);
    expect(body).toBe(guide);
  });
});
