import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CaptureHost, commandLine, hookHandler, type InstallContext } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configPath,
  GROK_CAPTURE,
  GROK_EVENTS,
  grokInstaller,
  groupFolder,
  hookFilePath,
  identifyGrokLog,
  locateGrokLog,
  withStatusLine,
} from "./capture";

/** The folders read while set. */
let listed: string[] | undefined;

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: ((...args: Parameters<typeof fs.readdirSync>) => {
      listed?.push(String(args[0]));
      return fs.readdirSync(...args);
    }) as typeof fs.readdirSync,
  };
});

const SESSION = "01a00000-0000-7000-8000-000000000001";
const SUBAGENT = "01a00000-0000-7000-8000-000000000002";
const FOLDER = "/Users/dev/code/app";
const GROUP = encodeURIComponent(FOLDER);

let home: string;
let host: CaptureHost;
const log = (id: string) => join(home, ".grok", "sessions", GROUP, id, "updates.jsonl");
const first = (id: string) =>
  `${JSON.stringify({
    timestamp: 1797294217,
    timestamp_us: 1797294217731577,
    method: "session/update",
    params: {
      sessionId: id,
      update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } },
    },
  })}\n`;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-grok-"));
  host = { env: {}, home, platform: "darwin" };
  for (const id of [SESSION, SUBAGENT]) {
    mkdirSync(join(home, ".grok", "sessions", GROUP, id), { recursive: true });
    writeFileSync(log(id), first(id));
  }
  // grok keeps a subagent's record in its parent's folder.
  mkdirSync(join(home, ".grok", "sessions", GROUP, SESSION, "subagents", SUBAGENT), {
    recursive: true,
  });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const parse = (event: string, payload: unknown) => {
  const handler = hookHandler(GROK_CAPTURE, event);
  if (!handler) throw new Error(`no ${event} hook`);
  return handler.parse(payload, host);
};
// The fields grok 1.0.112 sends, as recorded (it gives Claude Code's beside its own).
const base = (id: string, event: string) => ({
  hookEventName: event,
  hook_event_name: event,
  sessionId: id,
  session_id: id,
  cwd: FOLDER,
  workspaceRoot: FOLDER,
});

describe("grok's hooks", () => {
  it("uploads the log at the end of each turn, an interrupted one too, and before a compaction", () => {
    for (const event of ["Stop", "StopCancelled", "PreCompact"]) {
      const payload = { ...base(SESSION, event), transcript_path: log(SESSION) };
      expect(parse(event, payload)).toEqual({
        captures: [{ session_id: SESSION, transcript_path: log(SESSION), cwd: FOLDER }],
      });
    }
  });

  it("finds the log when the payload names none, and ends the session at SessionEnd", () => {
    expect(parse("SessionEnd", base(SESSION, "SessionEnd"))).toEqual({
      captures: [{ session_id: SESSION, transcript_path: log(SESSION), cwd: FOLDER, final: true }],
    });
  });

  it("keeps a parent link in a manually exported group", () => {
    const group = join(home, "exports", GROUP);
    const child = join(group, SUBAGENT, "updates.jsonl");
    mkdirSync(join(group, SESSION, "subagents", SUBAGENT), { recursive: true });
    mkdirSync(join(group, SUBAGENT), { recursive: true });
    writeFileSync(child, first(SUBAGENT));
    expect(identifyGrokLog(child, first(SUBAGENT))?.parent_session_id).toBe(SESSION);
    const other = join(
      home,
      "exports",
      encodeURIComponent("/repo/other"),
      SUBAGENT,
      "updates.jsonl",
    );
    expect(identifyGrokLog(other, first(SUBAGENT))?.parent_session_id).toBe(SESSION);
  });

  it("links a subagent's session to the one whose folder records it", () => {
    const payload = { ...base(SUBAGENT, "SubagentStop"), transcript_path: log(SUBAGENT) };
    expect(parse("SubagentStop", payload)).toEqual({
      captures: [
        {
          session_id: SUBAGENT,
          transcript_path: log(SUBAGENT),
          cwd: FOLDER,
          parent_session_id: SESSION,
        },
      ],
    });
  });
});

describe("a resumed subagent", () => {
  it("is linked by the record in its parent's subagents folder", () => {
    // Resumed, the subagent runs in a session other than its own id.
    const resumed = "01a00000-0000-7000-8000-000000000003";
    mkdirSync(join(home, ".grok", "sessions", GROUP, resumed), { recursive: true });
    writeFileSync(log(resumed), first(resumed));
    const summary = join(home, ".grok", "sessions", GROUP, resumed, "summary.json");
    writeFileSync(
      join(home, ".grok", "sessions", GROUP, SESSION, "subagents", SUBAGENT, "meta.json"),
      JSON.stringify({
        subagent_id: SUBAGENT,
        parent_session_id: SESSION,
        child_session_id: resumed,
      }),
    );
    const payload = { ...base(resumed, "SubagentStop"), transcript_path: log(resumed) };
    expect(parse("SubagentStop", payload).captures[0]?.parent_session_id).toBe(SESSION);
    expect(identifyGrokLog(log(resumed), first(resumed))?.parent_session_id).toBe(SESSION);
    writeFileSync(summary, JSON.stringify({ session_kind: "subagent" }));
    expect(parse("SubagentStop", payload).captures[0]?.parent_session_id).toBe(SESSION);
  });
});

describe("a subagent that ran in another folder", () => {
  it("refreshes a batch when a parent registers a child during an earlier send", async () => {
    const id = "child";
    const child = join(
      home,
      ".grok",
      "sessions",
      encodeURIComponent("/other"),
      id,
      "updates.jsonl",
    );
    if (!GROK_CAPTURE.identifyBatch) throw new Error("missing batch identifier");
    writeFileSync(join(home, ".grok", "sessions", GROUP, ".DS_Store"), "");
    const children = join(home, ".grok", "sessions", GROUP, SESSION, "subagents");
    mkdirSync(children, { recursive: true });
    writeFileSync(join(children, "unrelated"), "");
    const identify = GROK_CAPTURE.identifyBatch();
    expect(identify(child, first(id))?.parent_session_id).toBeUndefined();
    mkdirSync(join(home, ".grok", "sessions", GROUP, SESSION, "subagents", id), {
      recursive: true,
    });
    await Promise.resolve();
    expect(identify(child, first(id))?.parent_session_id).toBe(SESSION);
    const resumed = "resumed";
    const other = join(
      home,
      ".grok",
      "sessions",
      encodeURIComponent("/other"),
      resumed,
      "updates.jsonl",
    );
    expect(identify(other, first(resumed))?.parent_session_id).toBeUndefined();
    writeFileSync(
      join(home, ".grok", "sessions", GROUP, SESSION, "subagents", id, "meta.json"),
      JSON.stringify({ child_session_id: resumed }),
    );
    await Promise.resolve();
    expect(identify(other, first(resumed))?.parent_session_id).toBe(SESSION);
    expect(GROK_CAPTURE.identifyBatch()(child, first(id))?.parent_session_id).toBe(SESSION);
    expect(identifyGrokLog(child, first(id))?.parent_session_id).toBe(SESSION);
  });

  it("is linked to the session whose folder records it, in another group", () => {
    const folder = "/Users/dev/code/app-worktree";
    const id = "01a00000-0000-7000-8000-000000000004";
    const dir = join(home, ".grok", "sessions", encodeURIComponent(folder), id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "updates.jsonl"), first(id));
    mkdirSync(join(home, ".grok", "sessions", GROUP, SESSION, "subagents", id), {
      recursive: true,
    });
    const payload = { ...base(id, "SubagentStop"), cwd: folder };
    expect(parse("SubagentStop", payload).captures[0]?.parent_session_id).toBe(SESSION);
    expect(identifyGrokLog(join(dir, "updates.jsonl"), first(id))?.parent_session_id).toBe(SESSION);
    writeFileSync(join(dir, "summary.json"), "{");
    expect(parse("SubagentStop", payload).captures[0]?.parent_session_id).toBe(SESSION);
    writeFileSync(join(dir, "summary.json"), JSON.stringify({ session_kind: "subagent" }));
    expect(parse("SubagentStop", payload).captures[0]).toMatchObject({
      transcript_path: join(dir, "updates.jsonl"),
      parent_session_id: SESSION,
    });
    expect(identifyGrokLog(join(dir, "updates.jsonl"), first(id))).toMatchObject({
      cwd: folder,
      parent_session_id: SESSION,
    });
  });
});

describe("a session's parent", () => {
  const id = "01a00000-0000-7000-8000-000000000005";
  const group = () =>
    join(home, ".grok", "sessions", encodeURIComponent("/Users/dev/code/app-worktree"));
  const dir = () => join(group(), id);
  beforeEach(() => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), "updates.jsonl"), first(id));
    mkdirSync(join(home, ".grok", "sessions", GROUP, SESSION, "subagents", id), {
      recursive: true,
    });
  });
  const parent = () => identifyGrokLog(join(dir(), "updates.jsonl"), first(id))?.parent_session_id;

  it("is looked for in every group, whatever the session's summary says", () => {
    expect(parent()).toBe(SESSION);
    for (const summary of ["{}", '{"session_kind":null}', '{"session_kind":"task"}', "[]", "{"]) {
      writeFileSync(join(dir(), "summary.json"), summary);
      expect(parent()).toBe(SESSION);
    }
    // A resumed subagent beside its parent.
    const resumed = "01a00000-0000-7000-8000-000000000006";
    mkdirSync(join(home, ".grok", "sessions", GROUP, resumed), { recursive: true });
    writeFileSync(log(resumed), first(resumed));
    writeFileSync(join(home, ".grok", "sessions", GROUP, resumed, "summary.json"), "{}");
    writeFileSync(
      join(home, ".grok", "sessions", GROUP, SESSION, "subagents", SUBAGENT, "meta.json"),
      JSON.stringify({ child_session_id: resumed }),
    );
    expect(identifyGrokLog(log(resumed), first(resumed))?.parent_session_id).toBe(SESSION);
  });

  it("is looked for in each folder once in a batch", () => {
    // Listing a group again for each of its sessions makes a sweep quadratic.
    const ids = [1, 2, 3, 4].map((n) => `01b00000-0000-7000-8000-00000000000${n}`);
    for (const id of ids) {
      mkdirSync(join(home, ".grok", "sessions", GROUP, id), { recursive: true });
      writeFileSync(log(id), first(id));
    }
    const identify = GROK_CAPTURE.identifyBatch?.();
    listed = [];
    for (const id of [SESSION, SUBAGENT, ...ids]) identify?.(log(id), first(id));
    expect(listed.filter((path) => path === join(home, ".grok", "sessions", GROUP))).toEqual([
      join(home, ".grok", "sessions", GROUP),
    ]);
    expect(new Set(listed).size).toBe(listed.length);
    listed = undefined;
  });

  it.skipIf(process.platform === "win32")("is found past a symlink loop", () => {
    symlinkSync(join(group(), "loop"), join(group(), "loop"));
    expect(parent()).toBe(SESSION);
  });

  // root reads through any mode.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "is found past a session folder that cannot be read",
    () => {
      const locked = join(group(), "locked");
      mkdirSync(join(locked, "subagents"), { recursive: true });
      chmodSync(locked, 0o000);
      try {
        expect(parent()).toBe(SESSION);
        const payload = {
          ...base(id, "SubagentStop"),
          transcript_path: join(dir(), "updates.jsonl"),
        };
        expect(parse("SubagentStop", payload).captures[0]?.parent_session_id).toBe(SESSION);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );
});

describe("grok's logs", () => {
  it("are found by session id under GROK_HOME too", () => {
    expect(locateGrokLog(SESSION, host)).toBe(log(SESSION));
    expect(locateGrokLog("../x", host)).toBeUndefined();
    const moved = join(home, "grok-home");
    mkdirSync(join(moved, "sessions", GROUP, SESSION), { recursive: true });
    writeFileSync(join(moved, "sessions", GROUP, SESSION, "updates.jsonl"), first(SESSION));
    expect(locateGrokLog(SESSION, { ...host, env: { GROK_HOME: moved } })).toBe(
      join(moved, "sessions", GROUP, SESSION, "updates.jsonl"),
    );
  });

  it("are identified by their folder, with where they ran and a subagent's parent", () => {
    expect(identifyGrokLog(log(SESSION), first(SESSION))).toEqual({
      session_id: SESSION,
      cwd: FOLDER,
      started_at: new Date(1797294217731.577).toISOString(),
    });
    expect(identifyGrokLog(log(SUBAGENT), first(SUBAGENT))).toMatchObject({
      session_id: SUBAGENT,
      parent_session_id: SESSION,
    });
    // A log whose first update names another session is not this one.
    expect(identifyGrokLog(log(SESSION), first(SUBAGENT))).toBeNull();
    expect(identifyGrokLog(join(home, "other.jsonl"), first(SESSION))).toBeNull();
  });

  it("are identified by the start of a first line longer than the head read", () => {
    // The sweep reads at most 1 MiB to finish a first line; a first prompt can be longer.
    const long = first(SESSION).replace('"hi"', JSON.stringify(`say "${"x".repeat(1 << 21)}"`));
    const head = long.slice(0, 1024 * 1024);
    expect(identifyGrokLog(log(SESSION), head)).toEqual({
      session_id: SESSION,
      cwd: FOLDER,
      started_at: new Date(1797294217731.577).toISOString(),
    });
    expect(identifyGrokLog(log(SUBAGENT), head)).toBeNull();
  });

  it("read a long folder from the group's .cwd file", () => {
    const group = join(home, "slug-hash");
    mkdirSync(group);
    writeFileSync(join(group, ".cwd"), "/a/very/long/folder\n");
    expect(groupFolder(group)).toBe("/a/very/long/folder");
  });

  it("read a Windows folder from the group's name, and no folder from a name that isn't one", () => {
    expect(groupFolder(join(home, encodeURIComponent("C:\\work\\app")))).toBe("C:\\work\\app");
    expect(groupFolder(join(home, "slug-%41"))).toBeUndefined();
  });
});

describe("grok's installer", () => {
  let context: InstallContext;
  beforeEach(() => {
    context = { ...host, command: ["/opt/seshi/bin/seshi"] };
  });
  const skill = () => join(home, ".grok", "skills", "session-capture", "SKILL.md");

  it("writes its hooks as a file of its own and the skill, keeps others' hooks, and removes them", async () => {
    const hooks = hookFilePath(context);
    mkdirSync(join(home, ".grok", "hooks"), { recursive: true });
    const theirs = { hooks: [{ type: "command", command: "say done" }] };
    writeFileSync(hooks, JSON.stringify({ hooks: { Stop: [theirs] } }));

    expect((await grokInstaller.install(context)).changed).toEqual([
      hooks,
      configPath(context),
      skill(),
    ]);
    const written = JSON.parse(readFileSync(hooks, "utf8"));
    expect(Object.keys(written.hooks).sort()).toEqual([...GROK_EVENTS].sort());
    expect(written.hooks.Stop).toEqual([
      theirs,
      { hooks: [{ type: "command", command: "/opt/seshi/bin/seshi hook grok Stop", timeout: 30 }] },
    ]);
    expect(readFileSync(skill(), "utf8")).toContain("`grok` in the grok CLI");
    expect(await grokInstaller.status(context)).toMatchObject({ installed: true, notes: [] });
    expect((await grokInstaller.install(context)).changed).toEqual([]);

    expect((await grokInstaller.uninstall(context)).changed).toEqual([
      hooks,
      configPath(context),
      skill(),
    ]);
    expect(JSON.parse(readFileSync(hooks, "utf8"))).toEqual({ hooks: { Stop: [theirs] } });
    expect(existsSync(skill())).toBe(false);
    expect(await grokInstaller.status(context)).toMatchObject({ installed: false });
  });

  it("keeps a command someone added to seshi's own hook group", async () => {
    await grokInstaller.install(context);
    const file = () => JSON.parse(readFileSync(hookFilePath(context), "utf8"));
    const mine = { type: "command", command: "say done" };
    const edited = file();
    edited.hooks.Stop[0].hooks.push(mine);
    writeFileSync(hookFilePath(context), JSON.stringify(edited));
    await grokInstaller.install(context);
    expect(file().hooks.Stop).toEqual([
      {
        hooks: [
          expect.objectContaining({ command: expect.stringContaining("hook grok Stop") }),
          mine,
        ],
      },
    ]);
    await grokInstaller.uninstall(context);
    expect(file()).toEqual({ hooks: { Stop: [{ hooks: [mine] }] } });
  });

  it("takes its hooks off events it no longer hooks, keeping others' there", async () => {
    await grokInstaller.install(context);
    const file = () => JSON.parse(readFileSync(hookFilePath(context), "utf8"));
    const stale = file();
    const ours = stale.hooks.Stop[0].hooks[0];
    const mine = { type: "command", command: "say hi" };
    stale.hooks.SessionStart = [
      { hooks: [{ ...ours, command: ours.command.replace("Stop", "SessionStart") }, mine] },
    ];
    writeFileSync(hookFilePath(context), JSON.stringify(stale));
    await grokInstaller.install(context);
    expect(file().hooks.SessionStart).toEqual([{ hooks: [mine] }]);
    expect(file().hooks.Stop[0].hooks[0].command).toContain("hook grok Stop");
  });

  it("uninstalls its hooks on events it no longer hooks, keeping others' there", async () => {
    await grokInstaller.install(context);
    const file = () => JSON.parse(readFileSync(hookFilePath(context), "utf8"));
    const ours = file().hooks.Stop[0].hooks[0];
    const mine = { type: "command", command: "say hi" };
    const command = ours.command.replace("Stop", "SessionStart");
    // Only a stale event holds seshi's hooks: one group of its own, one shared.
    const left = {
      SessionStart: [{ hooks: [{ ...ours, command }] }, { hooks: [{ ...ours, command }, mine] }],
    };
    writeFileSync(hookFilePath(context), JSON.stringify({ hooks: left }));
    await grokInstaller.uninstall(context);
    expect(file()).toEqual({ hooks: { SessionStart: [{ hooks: [mine] }] } });
    writeFileSync(
      hookFilePath(context),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ ...ours, command }] }] } }),
    );
    await grokInstaller.uninstall(context);
    expect(existsSync(hookFilePath(context))).toBe(false);
  });

  it("names no old program from a hook file whose hooks it can't read", () => {
    mkdirSync(join(home, ".grok", "hooks"), { recursive: true });
    writeFileSync(hookFilePath(context), '{ "hooks": [] }');
    expect(() => grokInstaller.legacyPrograms?.(context)).not.toThrow();
  });

  it("removes its hook file when nothing else is in it", async () => {
    await grokInstaller.install(context);
    await grokInstaller.uninstall(context);
    expect(existsSync(hookFilePath(context))).toBe(false);
  });

  describe("status line", () => {
    const OURS = "/opt/seshi/bin/seshi statusline --agent grok";
    const config = () => readFileSync(configPath(context), "utf8");
    const toml = (text: string) => Bun.TOML.parse(text) as { ui?: { status_line?: unknown } };
    const write = (text: string) => {
      mkdirSync(join(home, ".grok"), { recursive: true });
      writeFileSync(configPath(context), text);
    };
    const chain = () => join(home, ".grok", "seshi-statusline.json");

    it("adds [ui.status_line] to grok's config and takes it out, leaving the rest as written", async () => {
      const before = '[models]\ndefault = "grok-4.5" # mine\n\n[ui]\ntheme = "dark"\n';
      write(before);
      await grokInstaller.install(context);
      expect(config().startsWith(before)).toBe(true);
      expect(toml(config()).ui?.status_line).toEqual({
        type: "command",
        command: OURS,
        padding: 0,
      });
      expect(await grokInstaller.status(context)).toMatchObject({ installed: true, notes: [] });
      await grokInstaller.uninstall(context);
      expect(config()).toBe(before);
    });

    it("runs someone else's status line first, and puts it back", async () => {
      const before =
        '[ui.status_line]\ntype = "command"\ncommand = "~/.grok/line.sh"\nrefresh_interval = 30\n\n[models]\ndefault = "grok-4.5"\n';
      write(before);
      const report = await grokInstaller.install(context);
      expect(report.changed).toContain(chain());
      expect(toml(config()).ui?.status_line).toEqual({
        type: "command",
        command: commandLine([...OURS.split(" "), "--chain", chain()]),
        refresh_interval: 30,
        padding: 0,
      });
      expect(JSON.parse(readFileSync(chain(), "utf8")).statusLine).toEqual({
        type: "command",
        command: "~/.grok/line.sh",
        refresh_interval: 30,
      });
      expect(config()).toContain('[models]\ndefault = "grok-4.5"\n');
      await grokInstaller.uninstall(context);
      expect(toml(config()).ui?.status_line).toEqual({
        type: "command",
        command: "~/.grok/line.sh",
        refresh_interval: 30,
      });
      expect(existsSync(chain())).toBe(false);
    });

    it("leaves grok's built-in row, and says how to show Session Capture", async () => {
      const before = '[ui.status_line]\ntype = "builtin"\nitems = ["cwd", "model"]\n';
      write(before);
      const report = await grokInstaller.install(context);
      expect(config()).toBe(before);
      expect(report.notes.join("\n")).toContain("built-in row");
      expect((await grokInstaller.status(context)).notes.join("\n")).toContain("built-in row");
    });

    it("takes the row a disabled one leaves, keeping its settings and comments", async () => {
      const before = '[ui.status_line]\n# my row\ntype = "disabled"\nitems = ["cwd"]\n';
      write(before);
      await grokInstaller.install(context);
      expect(toml(config()).ui?.status_line).toEqual({
        items: ["cwd"],
        type: "command",
        command: OURS,
        padding: 0,
      });
      expect(config()).toContain("# my row");
      await grokInstaller.uninstall(context);
      expect(config()).toBe(before);
      expect(existsSync(chain())).toBe(false);
    });

    it("keeps a disabled row's padding on seshi's line, and puts it back", async () => {
      const before = '[ui.status_line]\ntype = "disabled"\npadding = 2\n';
      write(before);
      await grokInstaller.install(context);
      expect(toml(config()).ui?.status_line).toEqual({
        type: "command",
        command: OURS,
        padding: 2,
      });
      await grokInstaller.uninstall(context);
      expect(config()).toBe(before);
    });

    it("keeps a command row with no type, which grok shows none of, and puts it back", async () => {
      // grok's `type` is `disabled` when not set.
      const before = '[ui.status_line]\ncommand = "~/.grok/line.sh"\n';
      write(before);
      const plan = await grokInstaller.plan?.(context);
      expect(plan?.files.find((f) => f.path === chain())?.summary).toContain("was off");
      expect((await grokInstaller.install(context)).changed).toContain(chain());
      // Not run first, as grok ran none of it.
      expect(toml(config()).ui?.status_line).toEqual({
        type: "command",
        command: OURS,
        padding: 0,
      });
      expect(await grokInstaller.status(context)).toMatchObject({ installed: true, notes: [] });
      expect((await grokInstaller.install(context)).changed).toEqual([]);
      await grokInstaller.uninstall(context);
      expect(config()).toBe(before);
      expect(existsSync(chain())).toBe(false);
    });

    it("puts back a row that was off with what was added to seshi's row since", async () => {
      write('[ui.status_line]\ntype = "disabled"\nitems = ["cwd"]\n');
      await grokInstaller.install(context);
      const ours = config();
      expect(ours).toContain('items = ["cwd"]\n');
      write(ours.replace('items = ["cwd"]\n', 'items = ["cwd", "model"]\nrefresh_interval = 5\n'));
      await grokInstaller.uninstall(context);
      expect(toml(config()).ui?.status_line).toEqual({
        type: "disabled",
        items: ["cwd", "model"],
        refresh_interval: 5,
      });
    });

    it("puts back a row that was off alone when what was added to seshi's can't be written", async () => {
      const before = '[ui.status_line]\ntype = "disabled"\nitems = ["cwd"]\n';
      write(before);
      await grokInstaller.install(context);
      write(`${config()}widths = [1, 2]\n`);
      const report = await grokInstaller.uninstall(context);
      expect(report.notes).toEqual([]);
      expect(config()).toBe(before);
    });

    it("drops a row that was off, kept by an earlier install, once seshi's row is gone", async () => {
      write('[ui.status_line]\ntype = "disabled"\nitems = ["cwd"]\n');
      await grokInstaller.install(context);
      expect(existsSync(chain())).toBe(true);
      // Taken out by hand, then installed again: the kept row is not seshi's to put back.
      const mine = '[models]\ndefault = "grok-4.5"\n';
      write(mine);
      const plan = await grokInstaller.plan?.(context);
      expect(plan?.files.find((f) => f.path === chain())?.action).toBe("remove");
      expect((await grokInstaller.install(context)).changed).toContain(chain());
      expect(existsSync(chain())).toBe(false);
      await grokInstaller.uninstall(context);
      expect(config()).toBe(mine);
    });

    it("leaves a disabled row its settings when no row that was off is kept", async () => {
      // As an install that kept no row leaves it.
      write(
        `[ui.status_line]\nitems = ["cwd"]\ntype = "command"\ncommand = "${OURS}"\npadding = 0\n`,
      );
      await grokInstaller.uninstall(context);
      expect(toml(config()).ui?.status_line).toEqual({ type: "disabled", items: ["cwd"] });
    });

    it("removes the config.toml it created when nothing else is in it", async () => {
      await grokInstaller.install(context);
      expect(existsSync(configPath(context))).toBe(true);
      const report = await grokInstaller.uninstall(context);
      expect(report.changed).toContain(configPath(context));
      expect(existsSync(configPath(context))).toBe(false);
    });

    it("gives back a disabled row that holds nothing else", async () => {
      write('[ui.status_line]\ntype = "disabled"\n');
      await grokInstaller.install(context);
      expect(toml(config()).ui?.status_line).toEqual({
        type: "command",
        command: OURS,
        padding: 0,
      });
      await grokInstaller.uninstall(context);
      expect(config()).toBe('[ui.status_line]\ntype = "disabled"\n');
    });

    it("keeps the comments someone wrote in seshi's line when it goes", async () => {
      await grokInstaller.install(context);
      const mine = "# Session Capture, from seshi";
      writeFileSync(configPath(context), config().replace("\n", `\n${mine}\n`));
      await grokInstaller.uninstall(context);
      expect(config()).toBe(`[ui.status_line]\n${mine}\n`);
      expect(toml(config()).ui?.status_line).toEqual({});
      // Put back, the line goes under them again.
      await grokInstaller.install(context);
      expect(config()).toContain(`[ui.status_line]\n${mine}\ntype = "command"`);
    });

    it("still removes its hooks and skill when grok's config can't be read", async () => {
      await grokInstaller.install(context);
      writeFileSync(configPath(context), "[ui.status_line\nbroken");
      // grok runs on with a config it can't read, so its hooks still count.
      const status = await grokInstaller.status(context);
      expect(status.installed).toBe(true);
      expect(status.notes.join("\n")).toContain("seshi's status line is not checked");
      expect(() => grokInstaller.legacyPrograms?.(context)).not.toThrow();
      const report = await grokInstaller.uninstall(context);
      expect(report.changed).toEqual([hookFilePath(context), skill()]);
      expect(report.notes.join("\n")).toContain("seshi's status line is left in it");
      expect(existsSync(hookFilePath(context))).toBe(false);
    });

    it("still removes its hooks and skill when it can't write a status line back", async () => {
      // Someone gives seshi's line a value seshi can't write: a list of lists.
      await grokInstaller.install(context);
      writeFileSync(configPath(context), `${config()}items = [["cwd"]]\n`);
      const before = config();
      const report = await grokInstaller.uninstall(context);
      expect(report.changed).toEqual([hookFilePath(context), skill()]);
      expect(report.notes.join("\n")).toContain("seshi cannot write");
      expect(report.notes.join("\n")).toContain("seshi's status line is left in it");
      expect(existsSync(hookFilePath(context))).toBe(false);
      expect(config()).toBe(before);

      // The line it would put back stays where it was kept.
      write('[ui.status_line]\ntype = "command"\ncommand = "~/.grok/line.sh"\n');
      await grokInstaller.install(context);
      const saved = JSON.parse(readFileSync(chain(), "utf8"));
      saved.statusLine.items = [["cwd"]];
      writeFileSync(chain(), JSON.stringify(saved));
      const again = await grokInstaller.uninstall(context);
      expect(again.notes.join("\n")).toContain(`yours stays in ${chain()}`);
      expect(existsSync(chain())).toBe(true);
      expect(existsSync(hookFilePath(context))).toBe(false);
    });

    it("reads past a table-like line inside a multi-line string", async () => {
      const command = "cat <<'EOF'\n[build]\n# inside\nEOF\n";
      write(
        `[ui.status_line]\ntype = "command"\ncommand = '''\n${command}'''\n\n[models]\ndefault = "grok-4.5"\n`,
      );
      await grokInstaller.install(context);
      expect(toml(config()).ui?.status_line).toEqual({
        type: "command",
        command: commandLine([...OURS.split(" "), "--chain", chain()]),
        padding: 0,
      });
      expect(config()).not.toContain("# inside");
      expect(config()).toContain('[models]\ndefault = "grok-4.5"');
      await grokInstaller.uninstall(context);
      expect(toml(config()).ui?.status_line).toEqual({ type: "command", command });
      expect(config()).toContain('[models]\ndefault = "grok-4.5"');
    });

    it("leaves the comments and blank lines above the next table with that table", async () => {
      const rest = '\n# MCP servers\n[mcp.x]\ncommand = "srv"\n';
      const before = `[ui.status_line]\ntype = "command"\ncommand = "~/.grok/line.sh"\n${rest}`;
      write(before);
      await grokInstaller.install(context);
      const ours = commandLine([...OURS.split(" "), "--chain", chain()]);
      expect(config()).toBe(
        `[ui.status_line]\ntype = "command"\ncommand = ${JSON.stringify(ours)}\npadding = 0\n${rest}`,
      );
      await grokInstaller.uninstall(context);
      expect(config()).toBe(before);
      // A row that goes on uninstall takes only itself and the blank line after it.
      write(`[ui.status_line]\ntype = "command"\ncommand = "${OURS}"\n${rest}`);
      await grokInstaller.uninstall(context);
      expect(config()).toBe(rest.slice(1));
    });

    it("gives a config back as it was, and writes in its line endings", async () => {
      const crlf = (text: string) => text.replaceAll("\n", "\r\n");
      const breaks = (text: string, kind: RegExp) => text.match(kind)?.length ?? 0;
      for (const before of [
        '[models]\ndefault = "grok-4.5"\n\n',
        crlf('[models]\ndefault = "grok-4.5"\n'),
        crlf('[models]\ndefault = "grok-4.5"\n\n'),
        crlf('[ui.status_line]\n# mine\ntype = "command"\ncommand = "x"\n\n[models]\na = 1\n'),
        // Mixed, the file's ending is its last line's.
        `[models]\n${crlf('default = "grok-4.5"\n')}`,
        // A row that was off comes back.
        '[models]\na = 1\n\n[ui.status_line]\ntype = "disabled"\n\n[mcp.x]\nb = 2\n',
        crlf('[models]\na = 1\n\n[ui.status_line]\ntype = "disabled"\n'),
      ]) {
        write(before);
        expect((await grokInstaller.install(context)).changed).toContain(configPath(context));
        expect(toml(config()).ui?.status_line).toMatchObject({
          command: expect.stringContaining(OURS),
        });
        // No line break of the other kind than the file's.
        const other = before.endsWith("\r\n") ? /(?<!\r)\n/g : /\r\n/g;
        expect(breaks(config(), other)).toBe(breaks(before, other));
        await grokInstaller.uninstall(context);
        expect(config()).toBe(before);
      }
      // A row that goes on uninstall takes one blank line with it.
      const ours = `[ui.status_line]\ntype = "command"\ncommand = "${OURS}"\n`;
      write(crlf(`[models]\na = 1\n\n${ours}\n[mcp.x]\nb = 2\n`));
      await grokInstaller.uninstall(context);
      expect(config()).toBe(crlf("[models]\na = 1\n\n[mcp.x]\nb = 2\n"));
      write(crlf(`[models]\na = 1\n\n${ours}`));
      await grokInstaller.uninstall(context);
      expect(config()).toBe(crlf("[models]\na = 1\n"));
    });

    it("reads triple quotes in a comment, a one-line string or an escape as text", () => {
      const ours = { type: "command", command: OURS, padding: 0 };
      for (const before of [
        "# long commands can use ''' strings\n",
        'note = \'say """ here\'\n',
        'note = """a \\""" b"""\n',
        'note = """ends in a quote""""\n',
      ]) {
        const text = `${before}[ui.status_line]\ntype = "command"\ncommand = "x"\n`;
        expect(toml(withStatusLine(text, "config.toml", ours)).ui?.status_line, before).toEqual(
          ours,
        );
      }
    });

    it("installs its hooks and skill past a status line it can't edit, and says why", async () => {
      const before = '[ui]\nstatus_line = { type = "command", command = "x" }\n';
      write(before);
      const plan = await grokInstaller.plan?.(context);
      expect(plan?.files.map((f) => f.path)).toEqual([hookFilePath(context), skill()]);
      expect(plan?.notes.join("\n")).toContain("edit it by hand");
      const report = await grokInstaller.install(context);
      expect(report.changed).toEqual([hookFilePath(context), skill()]);
      expect(report.notes.join("\n")).toContain("edit it by hand");
      expect(config()).toBe(before);
      expect(await grokInstaller.status(context)).toMatchObject({ installed: true });
      write("[ui.status_line\nbroken");
      expect((await grokInstaller.install(context)).notes.join("\n")).toContain("not valid TOML");
    });
  });
});
