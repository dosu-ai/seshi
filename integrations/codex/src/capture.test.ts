import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type CaptureHost, captureSkill, hookHandler, SKILL_MARKER } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CODEX_CAPTURE,
  captureCommandPrompt,
  codexInstaller,
  identifyRollout,
  isSeshiNotify,
  locateRollout,
  rolloutFolders,
  topLevelAssignment,
  withNotify,
} from "./capture";

const HOOKS = join(import.meta.dirname, "../testdata/hooks");
const TRANSCRIPTS = join(import.meta.dirname, "../testdata/transcripts");
const payload = (name: string) => JSON.parse(readFileSync(join(HOOKS, `${name}.json`), "utf8"));

let home: string;
let host: CaptureHost;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-codex-"));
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

describe("Codex's notify (F9.2)", () => {
  const notify = hookHandler(CODEX_CAPTURE, "notify");

  it("captures the thread after a finished turn, nothing for other notifications", () => {
    expect(notify?.parse(payload("notify"), host)).toEqual({
      captures: [
        { session_id: "01a0ff74-a68d-7ad0-83ee-80cf02c29b14", cwd: "/Users/dev/code/app" },
      ],
    });
    expect(notify?.parse(payload("notify-other"), host)).toEqual({ captures: [] });
    expect(() => notify?.parse({ type: "agent-turn-complete" }, host)).toThrow("thread-id");
  });
});

describe("Codex's turn and session hooks", () => {
  const stop = hookHandler(CODEX_CAPTURE, "Stop");

  it("captures the session and its rollout after each turn", () => {
    const sent = payload("stop");
    expect(stop?.parse(sent, host)).toEqual({
      captures: [
        {
          session_id: "01a0ff74-a68d-7ad0-83ee-80cf02c29b14",
          transcript_path: sent.transcript_path,
          cwd: "/Users/dev/code/app",
        },
      ],
    });
    expect(stop?.parse({ session_id: "t1" }, host)).toEqual({ captures: [{ session_id: "t1" }] });
    expect(() => stop?.parse({ cwd: "/w" }, host)).toThrow("session_id");
  });

  it("captures a subagent's own thread when it stops, under the session whose rollout the payload names", () => {
    const sub = hookHandler(CODEX_CAPTURE, "SubagentStop");
    const sent = payload("subagent-stop");
    // Its own rollout can't be read, but `transcript_path` is the main session's: that started it.
    expect(sub?.parse(sent, host)).toEqual({
      captures: [
        {
          session_id: "01a0ff75-1d42-7b13-9c5e-4f8a2b6d0e31",
          transcript_path: sent.agent_transcript_path,
          cwd: "/Users/dev/code/app",
          parent_session_id: "01a0ff74-a68d-7ad0-83ee-80cf02c29b14",
        },
      ],
    });
    expect(() => sub?.parse({ session_id: "t1" }, host)).toThrow("agent_id");
  });

  it("finds a subagent's rollout by its thread when the payload names none, and captures nothing without one", () => {
    const sub = hookHandler(CODEX_CAPTURE, "SubagentStop");
    const stop = { session_id: "t1", agent_id: "t2", agent_transcript_path: null };
    expect(sub?.parse(stop, host)).toEqual({ captures: [] });
    const day = join(home, ".codex", "sessions", "2026", "12", "11");
    mkdirSync(day, { recursive: true });
    const rollout = join(day, "rollout-2026-12-11T16-34-02-t2.jsonl");
    const meta = { id: "t2", parent_thread_id: "t1" };
    writeFileSync(rollout, `${JSON.stringify({ type: "session_meta", payload: meta })}\n`);
    expect(sub?.parse(stop, host)).toEqual({
      captures: [{ session_id: "t2", transcript_path: rollout, parent_session_id: "t1" }],
    });
  });

  it("takes a nested subagent's parent from its rollout: the payload's session_id is the main session", () => {
    const sub = hookHandler(CODEX_CAPTURE, "SubagentStop");
    const sent = payload("subagent-stop-nested");
    const parent = payload("subagent-stop").agent_id;
    const rollout = join(home, basename(sent.agent_transcript_path));
    const meta = { id: sent.agent_id, session_id: sent.session_id, parent_thread_id: parent };
    writeFileSync(
      rollout,
      `${JSON.stringify({ type: "session_meta", payload: { ...meta, cwd: sent.cwd, base_instructions: { text: "x".repeat(30_000) } } })}\n`,
    );
    const stop = (agent: string) =>
      sub?.parse({ ...sent, agent_id: agent, agent_transcript_path: rollout }, host);
    expect(stop(sent.agent_id)?.captures[0]).toEqual({
      session_id: "01a0ff75-3e87-7c24-a1d6-5b9c3e7f1a42",
      transcript_path: rollout,
      cwd: "/Users/dev/code/app",
      parent_session_id: parent,
    });
    // A rollout that is another thread's says nothing of this one's parent; the payload's
    // `transcript_path`, the rollout of the subagent that started it, does.
    expect(stop("t4")?.captures[0]).toMatchObject({ parent_session_id: parent });
    expect(stop("t4")?.captures[0]).not.toHaveProperty("parent_stand_in");
  });

  it("takes a nested subagent's parent from the payload when its rollout can't be read", () => {
    const sub = hookHandler(CODEX_CAPTURE, "SubagentStop");
    const sent = payload("subagent-stop-nested");
    expect(sub?.parse(sent, host)?.captures[0]).toEqual({
      session_id: sent.agent_id,
      transcript_path: sent.agent_transcript_path,
      cwd: "/Users/dev/code/app",
      parent_session_id: payload("subagent-stop").agent_id,
    });
    // A path that is no rollout names no thread: the main session stands in.
    expect(
      sub?.parse({ ...sent, transcript_path: "/tmp/notes.jsonl" }, host)?.captures[0],
    ).toMatchObject({ parent_session_id: sent.session_id, parent_stand_in: true });
  });

  it("captures the rest of a session when it ends, marked final", () => {
    const end = hookHandler(CODEX_CAPTURE, "SessionEnd");
    const sent = payload("session-end");
    expect(end?.parse(sent, host)).toEqual({
      captures: [
        {
          session_id: "01a0ff74-a68d-7ad0-83ee-80cf02c29b14",
          transcript_path: sent.transcript_path,
          cwd: "/Users/dev/code/app",
          final: true,
        },
      ],
    });
  });
});

describe("Codex's rollouts", () => {
  it("are known by their own session_meta, a fork by its parent", () => {
    const head = readFileSync(join(TRANSCRIPTS, "codex-forked-subagent.codex.jsonl"), "utf8");
    expect(
      identifyRollout("/s/2026/10/02/rollout-2026-10-02T10-00-00-01a0ff74.jsonl", head),
    ).toEqual({
      session_id: "01a0ff74-c903-73c2-b6b1-7546b84710ff",
      cwd: "/repo/app",
      started_at: "2026-10-02T10:00:00.000Z",
      parent_session_id: "01a0ff74-a68d-7ad0-83ee-80cf02c29b14",
    });
    expect(identifyRollout("/s/other.jsonl", head)).toBeNull();
    expect(identifyRollout("/s/rollout-x.jsonl", '{"type":"response_item"}\n')).toBeNull();
  });

  it("name the folder each turn ran in, which a resume elsewhere changes", () => {
    const usage = readFileSync(join(TRANSCRIPTS, "codex-usage.codex.jsonl"), "utf8");
    expect(rolloutFolders(usage)).toEqual(["/repo/app", "/repo/app", "/repo/app"]);
    const resumed = [
      { type: "session_meta", payload: { id: "t1", cwd: "/repo/app" } },
      { type: "response_item", payload: { type: "message", content: "cwd" } },
      { type: "turn_context", payload: { cwd: "/repo/private", model: "m" } },
    ].map((row) => JSON.stringify(row));
    expect(rolloutFolders(resumed.join("\n"))).toEqual(["/repo/app", "/repo/private"]);
  });

  it("are found by thread id, newest day first, under CODEX_HOME when set", () => {
    const sessions = join(home, ".codex", "sessions");
    for (const [day, name] of [
      ["2026/10/01", "rollout-2026-10-01T09-00-00-t1.jsonl"],
      ["2026/10/02", "rollout-2026-10-02T09-00-00-t2.jsonl"],
    ] as const) {
      mkdirSync(join(sessions, day), { recursive: true });
      writeFileSync(join(sessions, day, name), "{}\n");
    }
    expect(locateRollout("t1", host)).toBe(
      join(sessions, "2026/10/01", "rollout-2026-10-01T09-00-00-t1.jsonl"),
    );
    expect(locateRollout("t3", host)).toBeUndefined();
    expect(CODEX_CAPTURE.sweep[0]?.resolve?.({ ...host, env: { CODEX_HOME: "/c" } })).toBe(
      join("/c", "sessions"),
    );
    expect(CODEX_CAPTURE.sweep[0]?.match("2026/10/01/rollout-x.jsonl")).toBe(true);
    expect(CODEX_CAPTURE.sweep[0]?.match("2026/10/01/other.jsonl")).toBe(false);
  });
});

describe("config.toml's notify", () => {
  it("finds a top-level assignment, multi-line, before the first table only", () => {
    const text =
      '# top\nnotify = [\n  "a", # one\n  "b]",\n]\nmodel = "o3"\n[tui]\nnotify = true\n';
    const at = topLevelAssignment(text, "notify");
    expect(text.slice(at?.start, at?.end)).toBe('notify = [\n  "a", # one\n  "b]",\n]\n');
    expect(topLevelAssignment("[tui]\nnotify = true\n", "notify")).toBeNull();
  });

  it("sets and removes it, leaving the rest as written", () => {
    const text = 'model = "o3"\n\n[tui]\nnotify = true\n';
    const set = withNotify(text, ["seshi", "hook", "codex", "notify"]);
    expect(set).toBe(
      'notify = ["seshi","hook","codex","notify"]\nmodel = "o3"\n\n[tui]\nnotify = true\n',
    );
    expect(withNotify(set, null)).toBe(text);
  });
});

describe("the installer (F9.6)", () => {
  const config = () => join(home, ".codex", "config.toml");
  const skill = () => join(home, ".agents", "skills", "session-capture", "SKILL.md");
  const hooks = () => join(home, ".codex", "hooks.json");
  const context = { command: ["seshi"] };

  it("points notify at seshi and keeps the program that was there, run after seshi", async () => {
    mkdirSync(join(home, ".codex"));
    writeFileSync(
      config(),
      'model = "o3"\nnotify = ["notify-send", "Codex"]\n\n[profiles.x]\nmodel = "o4"\n',
    );
    const report = await codexInstaller.install({ ...host, ...context });
    expect(report.notes[0]).toContain("still runs after seshi");
    const parsed = Bun.TOML.parse(readFileSync(config(), "utf8")) as Record<string, unknown>;
    expect(parsed.notify).toEqual([
      "seshi",
      "hook",
      "codex",
      "notify",
      "--",
      "notify-send",
      "Codex",
    ]);
    expect(parsed.model).toBe("o3");
    expect(parsed.profiles).toEqual({ x: { model: "o4" } });
    // Twice is once: the chain is not nested.
    await codexInstaller.install({ ...host, command: ["/opt/seshi"] });
    expect((Bun.TOML.parse(readFileSync(config(), "utf8")) as { notify: string[] }).notify).toEqual(
      ["/opt/seshi", "hook", "codex", "notify", "--", "notify-send", "Codex"],
    );
    expect((await codexInstaller.status({ ...host, ...context })).installed).toBe(true);
    // Uninstall puts the old program back.
    await codexInstaller.uninstall({ ...host, ...context });
    expect((Bun.TOML.parse(readFileSync(config(), "utf8")) as { notify: string[] }).notify).toEqual(
      ["notify-send", "Codex"],
    );
  });

  it("knows its notify by a --command not named seshi, and unwinds one chained to itself", async () => {
    const notify = () =>
      (Bun.TOML.parse(readFileSync(config(), "utf8")) as { notify?: string[] }).notify;
    const npx = { ...host, command: ["npx", "seshi"] };
    await codexInstaller.install(npx);
    const second = await codexInstaller.install(npx);
    expect(second.notes).toEqual([]);
    expect(notify()).toEqual(["npx", "seshi", "hook", "codex", "notify"]);
    expect((await codexInstaller.status(npx)).installed).toBe(true);
    expect((await codexInstaller.uninstall({ ...host, ...context })).changed).toEqual([
      config(),
      hooks(),
      skill(),
    ]);
    expect(notify()).toBeUndefined();

    // A wrapper with any name is known by the command it was installed with.
    const wrapper = { ...host, command: ["/usr/local/bin/my-wrapper"] };
    await codexInstaller.install(wrapper);
    await codexInstaller.install(wrapper);
    expect(notify()).toEqual(["/usr/local/bin/my-wrapper", "hook", "codex", "notify"]);
    expect((await codexInstaller.uninstall(wrapper)).changed).toEqual([config(), hooks(), skill()]);
    expect(notify()).toBeUndefined();

    // What an older seshi left: its own notify chained after itself, then the user's program.
    writeFileSync(
      config(),
      `notify = ${JSON.stringify(["npx", "seshi", "hook", "codex", "notify", "--", "npx", "seshi", "hook", "codex", "notify", "--", "say", "hi"])}\n`,
    );
    await codexInstaller.install(npx);
    expect(notify()).toEqual(["npx", "seshi", "hook", "codex", "notify", "--", "say", "hi"]);
    await codexInstaller.uninstall({ ...host, ...context });
    expect(notify()).toEqual(["say", "hi"]);
    // Another notifier can use the same arguments.
    expect(isSeshiNotify(["notseshi", "hook", "codex", "notify"])).toBe(false);
    expect(isSeshiNotify(["notseshi", "hook", "codex"])).toBe(false);
    expect(isSeshiNotify(["hook", "codex", "notify"])).toBe(false);
  });

  it("chains and restores another notifier with the same hook arguments", async () => {
    mkdirSync(join(home, ".codex"));
    const other = ["audit", "hook", "codex", "notify", "--", "audit-log"];
    writeFileSync(config(), `notify = ${JSON.stringify(other)}\n`);
    const wrapped = { ...host, command: ["runner", "--", "capture"] };
    await codexInstaller.install(wrapped);
    await codexInstaller.install(wrapped);
    const notify = () =>
      (Bun.TOML.parse(readFileSync(config(), "utf8")) as { notify?: string[] }).notify;
    expect(notify()).toEqual([...wrapped.command, "hook", "codex", "notify", "--", ...other]);
    await codexInstaller.uninstall(wrapped);
    expect(notify()).toEqual(other);
  });

  it("flags an unrecorded notify-only wrapper before clearing an old install", async () => {
    mkdirSync(join(home, ".codex"));
    const words = ["old-wrapper", "hook", "codex", "notify"];
    writeFileSync(config(), `notify = ${JSON.stringify(words)}\n`);
    expect(codexInstaller.legacyPrograms?.({ ...host, ...context })?.unresolved).toEqual([
      "old-wrapper",
    ]);
    const explicit = { ...host, command: ["old-wrapper"] };
    expect(codexInstaller.legacyPrograms?.(explicit)?.unresolved).toEqual([]);
    await codexInstaller.uninstall(explicit);
    expect(readFileSync(config(), "utf8")).toBe("");
  });

  it("creates the setting when there is none, and removes it all on uninstall", async () => {
    const report = await codexInstaller.install({ ...host, ...context });
    expect(report.changed).toEqual([config(), hooks(), skill()]);
    expect(readFileSync(skill(), "utf8")).toContain("--agent <agent>");
    expect((await codexInstaller.status({ ...host, ...context })).files[2]).toMatchObject({
      present: true,
      ours: true,
    });
    await codexInstaller.uninstall({ ...host, ...context });
    expect(readFileSync(config(), "utf8")).toBe("");
    expect(existsSync(skill())).toBe(false);
    expect(existsSync(hooks())).toBe(false);
    expect((await codexInstaller.uninstall({ ...host, ...context })).changed).toEqual([]);
  });

  it("keeps its skill when the uninstall stops at a config it cannot read", async () => {
    await codexInstaller.install({ ...host, ...context });
    writeFileSync(config(), "notify = [");
    await expect(codexInstaller.uninstall({ ...host, ...context })).rejects.toThrow(
      /not valid TOML/,
    );
    expect(existsSync(skill())).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "keeps notify and its hooks when the uninstall stops at a skill it cannot remove",
    async () => {
      await codexInstaller.install({ ...host, ...context });
      const folder = join(home, ".agents", "skills", "session-capture");
      rmSync(folder, { recursive: true });
      writeFileSync(folder, "not a folder");
      const before = everything();
      await expect(codexInstaller.uninstall({ ...host, ...context })).rejects.toThrow(/ENOTDIR/);
      expect(everything()).toEqual(before);
    },
  );

  it("changes nothing when the uninstall stops at a hook group it cannot read", async () => {
    await codexInstaller.install({ ...host, ...context });
    const written = JSON.parse(readFileSync(hooks(), "utf8"));
    written.hooks.SessionStart.push({ hooks: {} });
    writeFileSync(hooks(), JSON.stringify(written));
    const before = everything();
    await expect(codexInstaller.uninstall({ ...host, ...context })).rejects.toThrow();
    expect(everything()).toEqual(before);
  });

  it("changes nothing when the uninstall cannot edit notify", async () => {
    await codexInstaller.install({ ...host, ...context });
    // A quoted key is valid TOML, but not one seshi can edit in place.
    writeFileSync(config(), readFileSync(config(), "utf8").replace(/^notify =/m, '"notify" ='));
    const before = everything();
    await expect(codexInstaller.uninstall({ ...host, ...context })).rejects.toThrow(
      /could not edit notify/,
    );
    expect(everything()).toEqual(before);
  });

  // root reads through any mode.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "still shows its notify when the skills folder cannot be read",
    async () => {
      await codexInstaller.install({ ...host, ...context });
      const skills = join(home, ".agents", "skills");
      chmodSync(skills, 0o000);
      try {
        const status = await codexInstaller.status({ ...host, ...context });
        expect(status.installed).toBe(true);
        expect(status.files[2]).toMatchObject({ present: false, ours: false });
        expect(status.notes).toEqual([
          `${skills} cannot be read (EACCES), so whether the session-capture skill is there is not known`,
        ]);
      } finally {
        chmodSync(skills, 0o755);
      }
    },
  );

  it("ships install's hooks and skill as a plugin, capturing on its own hooks, listed in the marketplace", async () => {
    const plugin = join(import.meta.dirname, "../plugin");
    await codexInstaller.install({ ...host, ...context });
    const installed = JSON.parse(readFileSync(hooks(), "utf8")).hooks;
    const shipped = JSON.parse(readFileSync(join(plugin, "hooks", "hooks.json"), "utf8")).hooks;
    const { Stop, SubagentStop, SessionEnd, ...lifecycle } = shipped;
    expect(lifecycle).toEqual(installed);
    const capture = (event: string, timeout: number) => [
      { hooks: [{ type: "command", command: `seshi hook codex ${event}`, timeout }] },
    ];
    expect({ Stop, SubagentStop, SessionEnd }).toEqual({
      Stop: capture("Stop", 30),
      SubagentStop: capture("SubagentStop", 30),
      SessionEnd: capture("SessionEnd", 3),
    });
    for (const event of Object.keys(shipped))
      expect(hookHandler(CODEX_CAPTURE, event)).toBeDefined();
    expect(readFileSync(join(plugin, "skills", "session-capture", "SKILL.md"), "utf8")).toBe(
      captureSkill(["seshi"]),
    );
    const manifest = JSON.parse(readFileSync(join(plugin, ".codex-plugin", "plugin.json"), "utf8"));
    const market = JSON.parse(
      readFileSync(join(plugin, "../../../.agents/plugins/marketplace.json"), "utf8"),
    );
    expect(market.plugins).toEqual([
      expect.objectContaining({
        name: manifest.name,
        source: { source: "local", path: "./integrations/codex/plugin" },
      }),
    ]);
  });

  it("adds a SessionStart hook for the notice to hooks.json, beside the hooks there", async () => {
    mkdirSync(join(home, ".codex"));
    const theirs = {
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "dosu knowledge sync" }] }],
        SessionStart: [{ hooks: [{ type: "command", command: "say hi" }] }],
      },
    };
    writeFileSync(hooks(), JSON.stringify(theirs));
    await codexInstaller.install({ ...host, ...context });
    // An install from before `$session-capture share` gave the prompt hook 5 s: raised again.
    const before = JSON.parse(readFileSync(hooks(), "utf8"));
    before.hooks.UserPromptSubmit[0].hooks[0].timeout = 5;
    writeFileSync(hooks(), JSON.stringify(before));
    await codexInstaller.install({ ...host, ...context });
    expect(JSON.parse(readFileSync(hooks(), "utf8")).hooks).toEqual({
      ...theirs.hooks,
      SessionStart: [
        ...theirs.hooks.SessionStart,
        {
          matcher: "startup|resume",
          hooks: [{ type: "command", command: "seshi hook codex SessionStart", timeout: 5 }],
        },
      ],
      UserPromptSubmit: [
        { hooks: [{ type: "command", command: "seshi hook codex UserPromptSubmit", timeout: 20 }] },
      ],
    });
    expect((await codexInstaller.status({ ...host, ...context })).notes).toEqual([]);
    await codexInstaller.uninstall({ ...host, ...context });
    expect(JSON.parse(readFileSync(hooks(), "utf8"))).toEqual(theirs);
  });

  it("takes a prompt that is only $session-capture off|on|status as a request for the hook", () => {
    expect(captureCommandPrompt("$session-capture off")).toBe("off");
    expect(captureCommandPrompt("  $session-capture ON. ")).toBe("on");
    expect(captureCommandPrompt("$session-capture")).toBe("status");
    expect(captureCommandPrompt("$session-capture status")).toBe("status");
    expect(captureCommandPrompt("$session-capture off and then fix the tests")).toBeUndefined();
    expect(captureCommandPrompt("please run $session-capture off")).toBeUndefined();
    expect(captureCommandPrompt("$session-capture capture off")).toBe("off");
    // The old name, which an old skill still tells the agent the hook handles.
    expect(captureCommandPrompt("$seshi off")).toBe("off");
    const handler = hookHandler(CODEX_CAPTURE, "UserPromptSubmit");
    const prompt = (text: string) =>
      handler?.parse({ session_id: "t1", cwd: "/w", prompt: text }, host);
    expect(prompt("$session-capture off")).toEqual({
      captures: [],
      request: { action: "off", session: { session_id: "t1", cwd: "/w" } },
    });
    expect(prompt("$session-capture")).toEqual({
      captures: [],
      announce: { session_id: "t1", cwd: "/w" },
    });
    // Sharing needs the network, which Codex's sandbox keeps from the model's commands.
    expect(prompt("$session-capture share")).toEqual({
      captures: [],
      request: { action: "share", session: { session_id: "t1", cwd: "/w" } },
    });
    expect(prompt("$session-capture unshare")?.request?.action).toBe("unshare");
    expect(prompt("fix the build")).toEqual({ captures: [] });
  });

  it("reads a SessionStart payload as a session to announce, spooling nothing", () => {
    const handler = hookHandler(CODEX_CAPTURE, "SessionStart");
    expect(
      handler?.parse(
        { session_id: "t1", cwd: "/w/app", source: "startup", hook_event_name: "SessionStart" },
        host,
      ),
    ).toEqual({ captures: [], announce: { session_id: "t1", cwd: "/w/app" } });
  });

  it("puts its skill where Codex reads a user's skills, and keeps someone else's", async () => {
    mkdirSync(join(home, ".agents", "skills", "session-capture"), { recursive: true });
    writeFileSync(skill(), "mine");
    const report = await codexInstaller.install({ ...host, ...context });
    expect(report.changed).toEqual([config(), hooks()]);
    expect(report.notes).toEqual([`${skill()} is someone else's skill, so it was left as it is`]);
    await codexInstaller.uninstall({ ...host, ...context });
    expect(readFileSync(skill(), "utf8")).toBe("mine");
  });

  it("refuses a config it cannot read, or a notify that is not words", async () => {
    mkdirSync(join(home, ".codex"));
    writeFileSync(config(), "notify = = [");
    await expect(codexInstaller.install({ ...host, ...context })).rejects.toThrow(/not valid TOML/);
    await expect(codexInstaller.plan?.({ ...host, ...context })).rejects.toThrow(/not valid TOML/);
    writeFileSync(config(), "notify = 3\n");
    await expect(codexInstaller.install({ ...host, ...context })).rejects.toThrow(/list of words/);
    await expect(codexInstaller.plan?.({ ...host, ...context })).rejects.toThrow(/list of words/);
    // A hooks.json it cannot read stops install before config.toml is touched.
    writeFileSync(config(), "");
    writeFileSync(hooks(), "{ broken");
    await expect(codexInstaller.install({ ...host, ...context })).rejects.toThrow(/not valid JSON/);
    await expect(codexInstaller.plan?.({ ...host, ...context })).rejects.toThrow(/not valid JSON/);
    expect(readFileSync(config(), "utf8")).toBe("");
  });

  it("plans what install writes and removes, writing nothing", async () => {
    mkdirSync(join(home, ".codex"));
    writeFileSync(config(), 'notify = ["say", "hi"]\n');
    const old = join(home, ".agents", "skills", "seshi", "SKILL.md");
    mkdirSync(join(home, ".agents", "skills", "seshi"), { recursive: true });
    writeFileSync(old, `${SKILL_MARKER}\n`);
    writeFileSync(join(home, ".agents", "skills", "seshi", "notes.md"), "mine\n");
    const before = everything();
    const plan = await codexInstaller.plan?.({ ...host, ...context });
    expect(everything()).toEqual(before);
    expect(plan?.files.map((f) => [f.path, f.action])).toEqual([
      [config(), "modify"],
      [hooks(), "create"],
      [skill(), "create"],
      [old, "remove"],
    ]);
    expect(plan?.notes).toEqual(["Codex's existing notify program still runs after seshi's hook"]);

    await codexInstaller.install({ ...host, ...context });
    expect(readFileSync(join(home, ".agents", "skills", "seshi", "notes.md"), "utf8")).toBe(
      "mine\n",
    );
    expect(
      (await codexInstaller.plan?.({ ...host, ...context }))?.files.map((f) => f.action),
    ).toEqual(["unchanged", "unchanged", "unchanged"]);
  });
});
