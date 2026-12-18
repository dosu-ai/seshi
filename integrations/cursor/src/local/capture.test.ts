import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CaptureHost, commandLine, hookHandler, SKILL_MARKER } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CURSOR_CAPTURE,
  cursorInstaller,
  identifyCursorTranscript,
  locateCursorTranscript,
} from "./capture";

const HOOKS = join(import.meta.dirname, "../../testdata/hooks");
const payload = (name: string) => JSON.parse(readFileSync(join(HOOKS, `${name}.json`), "utf8"));

let home: string;
let host: CaptureHost;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-cursor-"));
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

describe("Cursor's hooks (F9.2)", () => {
  it("keys a session by its conversation, in the first workspace root", () => {
    expect(hookHandler(CURSOR_CAPTURE, "stop")?.parse(payload("stop"), host)).toEqual({
      captures: [
        {
          session_id: "c0ffee00-1111-4222-8333-444455556666",
          transcript_path:
            "/Users/dev/.cursor/projects/Users-dev-code-app/agent-transcripts/c0ffee00-1111-4222-8333-444455556666/c0ffee00-1111-4222-8333-444455556666.jsonl",
          cwd: "/Users/dev/code/app",
          // The transcript names neither; every hook payload does.
          harness_version: "2026.11.13-eacade1",
          model: "auto-smart",
        },
      ],
    });
  });

  it("goes without a transcript on the first prompt (found later), and ends the session", () => {
    const first = hookHandler(CURSOR_CAPTURE, "stop")?.parse(payload("stop-first-prompt"), host);
    expect(first?.captures[0]?.transcript_path).toBeUndefined();
    const end = hookHandler(CURSOR_CAPTURE, "sessionEnd")?.parse(payload("sessionEnd"), host);
    expect(end?.captures[0]).toMatchObject({ final: true, cwd: "/Users/dev/code/app" });
    expect(() => hookHandler(CURSOR_CAPTURE, "stop")?.parse({}, host)).toThrow("conversation_id");
  });
});

describe("grok running Cursor's hooks", () => {
  // grok 1.0.112 runs ~/.cursor/hooks.json when its cursor_hook_entries is on, in Cursor's shape
  // with its own session as the conversation, as recorded.
  const id = "01a00000-0000-7000-8000-000000000001";
  const log = `/Users/dev/.grok/sessions/%2FUsers%2Fdev%2Fcode%2Fapp/${id}/updates.jsonl`;
  const grok = {
    conversation_id: id,
    generation_id: "620e1d40-e7e4-4ac9-b7ca-c3c40d78e630",
    session_id: id,
    cursor_version: "1.0.0",
    workspace_roots: ["/Users/dev/code/app"],
    user_email: null,
    model: "",
  };
  const env = { GROK_HOOK_EVENT: "stop", GROK_SESSION_ID: id };

  it("leaves grok's calls to grok's own hooks, by its log or its variables", () => {
    const stop = { ...grok, hook_event_name: "stop", transcript_path: log, status: "completed" };
    expect(hookHandler(CURSOR_CAPTURE, "stop")?.parse(stop, host)).toEqual({
      captures: [],
      ignored: `cursor stop: ignored a call from grok (its log ${log})`,
    });
    // Before a prompt grok names no log: its variables say whose call it is.
    const prompt = {
      ...grok,
      hook_event_name: "beforeSubmitPrompt",
      transcript_path: null,
      prompt: "hi",
    };
    const asked = hookHandler(CURSOR_CAPTURE, "beforeSubmitPrompt")?.parse(prompt, {
      ...host,
      env,
    });
    expect(asked?.ignored).toContain("GROK_SESSION_ID names this session");
    expect(asked?.captures).toEqual([]);
  });

  it("knows grok's log under GROK_HOME, with no other variable of grok's set", () => {
    const moved = `/Users/dev/grok-home/sessions/%2FUsers%2Fdev%2Fcode%2Fapp/${id}/updates.jsonl`;
    const stop = { ...grok, hook_event_name: "stop", transcript_path: moved, status: "completed" };
    const withHome = { ...host, env: { GROK_HOME: "/Users/dev/grok-home" } };
    expect(hookHandler(CURSOR_CAPTURE, "stop")?.parse(stop, withHome)?.ignored).toBe(
      `cursor stop: ignored a call from grok (its log ${moved})`,
    );
    // Another file there, or the same path with GROK_HOME elsewhere, is not grok's log.
    const other = { ...stop, transcript_path: moved.replace("updates.jsonl", "chat.jsonl") };
    expect(hookHandler(CURSOR_CAPTURE, "stop")?.parse(other, withHome)?.ignored).toBeUndefined();
    const elsewhere = { ...host, env: { GROK_HOME: "/Users/dev/other" } };
    expect(hookHandler(CURSOR_CAPTURE, "stop")?.parse(stop, elsewhere)?.ignored).toBeUndefined();
  });

  it("still takes Cursor's own calls, from grok's shell too", () => {
    expect(
      hookHandler(CURSOR_CAPTURE, "stop")?.parse(payload("stop"), host)?.ignored,
    ).toBeUndefined();
    // A Cursor session started from grok's shell inherits GROK_SESSION_ID, which names another.
    const inGrok = { ...host, env };
    expect(
      hookHandler(CURSOR_CAPTURE, "stop")?.parse(payload("stop"), inGrok)?.ignored,
    ).toBeUndefined();
  });
});

describe("/session-capture typed in Cursor", () => {
  const prompt = (text: string) =>
    hookHandler(CURSOR_CAPTURE, "beforeSubmitPrompt")?.parse(
      { conversation_id: "c1", workspace_roots: ["/w/app"], prompt: text },
      host,
    );

  it("is a request for the hook, and any other prompt passes untouched", () => {
    const which = { session_id: "c1", cwd: "/w/app" };
    expect(prompt("/session-capture off")).toEqual({
      captures: [],
      active: which,
      request: { action: "off", session: which },
    });
    expect(prompt("/session-capture")).toEqual({ captures: [], active: which, announce: which });
    expect(prompt("/session-capture share")).toEqual({
      captures: [],
      active: which,
      request: { action: "share", session: which },
    });
    expect(prompt("/session-capture unshare")?.request?.action).toBe("unshare");
    // Every prompt marks its conversation as the folder's current one, for the editor.
    expect(prompt("/session-capture off and then fix the tests")).toEqual({
      captures: [],
      active: which,
    });
    expect(prompt("fix the tests")).toEqual({ captures: [], active: which });
  });

  it("answers by stopping the prompt, the only way Cursor shows a hook's message", () => {
    expect(hookHandler(CURSOR_CAPTURE, "beforeSubmitPrompt")?.reply?.("hi")).toEqual({
      continue: false,
      user_message: "hi",
    });
  });
});

describe("Cursor's transcripts", () => {
  it("are known by their name and found under any project", () => {
    const dir = join(home, ".cursor", "projects", "Users-dev-app", "agent-transcripts");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "conv-1.jsonl");
    writeFileSync(file, '{"role":"user","message":{"content":"hi"}}\n');
    expect(identifyCursorTranscript(file, readFileSync(file, "utf8"))).toEqual({
      session_id: "conv-1",
    });
    expect(identifyCursorTranscript(file, '{"type":"user"}\n')).toBeNull();
    expect(locateCursorTranscript("conv-1", host)).toBe(file);
    expect(locateCursorTranscript("conv-2", host)).toBeUndefined();
    expect(CURSOR_CAPTURE.sweep[0]?.match("Users-dev-app/agent-transcripts/conv-1.jsonl")).toBe(
      true,
    );
  });

  it("are found in Cursor 3's folder per conversation too", () => {
    const dir = join(home, ".cursor", "projects", "Users-dev-app", "agent-transcripts", "conv-3");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "conv-3.jsonl");
    writeFileSync(file, '{"role":"user","message":{"content":"hi"}}\n');
    expect(identifyCursorTranscript(file, readFileSync(file, "utf8"))).toEqual({
      session_id: "conv-3",
    });
    expect(locateCursorTranscript("conv-3", host)).toBe(file);
    const match = CURSOR_CAPTURE.sweep[0]?.match;
    expect(match?.("Users-dev-app/agent-transcripts/conv-3/conv-3.jsonl")).toBe(true);
    expect(match?.("Users-dev-app/agent-transcripts/conv-3/other.jsonl")).toBe(false);
    expect(CURSOR_CAPTURE.sweep[0]?.depths).toContain(4);
  });
});

describe("the installer (F9.6)", () => {
  const file = () => join(home, ".cursor", "hooks.json");
  const context = () => ({ ...host, command: ["seshi"] });

  it("merges into hooks.json, keeping other hooks, and removes only its own", async () => {
    mkdirSync(join(home, ".cursor"));
    writeFileSync(
      file(),
      JSON.stringify({
        version: 1,
        hooks: {
          stop: [{ command: "./audit.sh" }],
          beforeShellExecution: [{ command: "./guard.sh" }],
        },
      }),
    );
    expect(cursorInstaller.detect(host)).toBe(true);
    await cursorInstaller.install(context());
    await cursorInstaller.install(context());
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({
      version: 1,
      hooks: {
        stop: [{ command: "./audit.sh" }, { command: "seshi hook cursor stop" }],
        beforeShellExecution: [{ command: "./guard.sh" }],
        sessionEnd: [{ command: "seshi hook cursor sessionEnd" }],
        beforeSubmitPrompt: [{ command: "seshi hook cursor beforeSubmitPrompt" }],
        postToolUse: [{ command: "seshi hook cursor postToolUse" }],
        postToolUseFailure: [{ command: "seshi hook cursor postToolUseFailure" }],
        beforeReadFile: [{ command: "seshi hook cursor beforeReadFile" }],
      },
    });
    expect((await cursorInstaller.status(context())).installed).toBe(true);
    await cursorInstaller.uninstall(context());
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({
      version: 1,
      hooks: {
        stop: [{ command: "./audit.sh" }],
        beforeShellExecution: [{ command: "./guard.sh" }],
      },
    });
    expect((await cursorInstaller.uninstall(context())).changed).toEqual([]);
  });

  it("adds the tool-result hooks to an install from before them, and says they are missing", async () => {
    mkdirSync(join(home, ".cursor"));
    const before = Object.fromEntries(
      ["stop", "sessionEnd", "beforeSubmitPrompt"].map((e) => [
        e,
        [{ command: `seshi hook cursor ${e}` }],
      ]),
    );
    writeFileSync(file(), JSON.stringify({ version: 1, hooks: before }));
    const status = await cursorInstaller.status(context());
    expect(status.installed).toBe(false);
    expect(status.notes).toContain(
      "hooks missing for postToolUse, postToolUseFailure, beforeReadFile: run seshi capture install cursor",
    );
    await cursorInstaller.install(context());
    const hooks = JSON.parse(readFileSync(file(), "utf8")).hooks;
    expect(hooks.stop).toEqual([{ command: "seshi hook cursor stop" }]);
    expect(hooks.postToolUse).toEqual([{ command: "seshi hook cursor postToolUse" }]);
    expect((await cursorInstaller.status(context())).installed).toBe(true);
  });

  it("writes a new hooks.json with version 1", async () => {
    await cursorInstaller.install(context());
    expect(JSON.parse(readFileSync(file(), "utf8")).version).toBe(1);
  });

  it("adds the session-capture skill to Cursor's skills, naming itself as cursor, and removes it", async () => {
    const skill = join(home, ".cursor", "skills", "session-capture", "SKILL.md");
    const cli = join(home, ".cursor", "cli-config.json");
    const report = await cursorInstaller.install(context());
    expect(report.changed).toEqual([file(), cli, skill]);
    expect(readFileSync(skill, "utf8")).toContain("`cursor` in Grok Build");
    expect((await cursorInstaller.status(context())).files[1]).toMatchObject({ ours: true });
    expect((await cursorInstaller.uninstall(context())).changed).toEqual([file(), cli, skill]);
    expect(existsSync(skill)).toBe(false);
  });

  it("keeps its skill when the uninstall stops at a hooks.json it cannot read", async () => {
    await cursorInstaller.install(context());
    writeFileSync(file(), "{ not json");
    await expect(cursorInstaller.uninstall(context())).rejects.toThrow(/not valid JSON/);
    expect(existsSync(join(home, ".cursor", "skills", "session-capture", "SKILL.md"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "keeps its hooks when the uninstall stops at a skill it cannot remove",
    async () => {
      await cursorInstaller.install(context());
      const folder = join(home, ".cursor", "skills", "session-capture");
      rmSync(folder, { recursive: true });
      writeFileSync(folder, "not a folder");
      const before = everything();
      expect(Object.keys(before)).toContain(join(".cursor", "cli-config.json"));
      await expect(cursorInstaller.uninstall(context())).rejects.toThrow(/ENOTDIR/);
      expect(everything()).toEqual(before);
    },
  );

  it("changes nothing when the uninstall stops at a hook it cannot read", async () => {
    await cursorInstaller.install(context());
    const written = JSON.parse(readFileSync(file(), "utf8"));
    written.hooks.stop.push(null);
    writeFileSync(file(), JSON.stringify(written));
    const before = everything();
    await expect(cursorInstaller.uninstall(context())).rejects.toThrow();
    expect(everything()).toEqual(before);
  });

  it("changes nothing when the status line it kept is not a file", async () => {
    mkdirSync(join(home, ".cursor"));
    const cli = join(home, ".cursor", "cli-config.json");
    writeFileSync(cli, JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
    await cursorInstaller.install(context());
    const chain = join(home, ".cursor", "seshi-statusline.json");
    rmSync(chain);
    mkdirSync(chain);
    const before = everything();
    await expect(cursorInstaller.uninstall(context())).rejects.toThrow(/is not a file/);
    expect(everything()).toEqual(before);
  });

  it.skipIf(process.platform === "win32")(
    "puts back a status line it kept behind a symlink, removing only the link",
    async () => {
      mkdirSync(join(home, ".cursor"));
      const cli = join(home, ".cursor", "cli-config.json");
      const theirs = { type: "command", command: "mine" };
      writeFileSync(cli, JSON.stringify({ statusLine: theirs }));
      await cursorInstaller.install(context());
      const chain = join(home, ".cursor", "seshi-statusline.json");
      const target = join(home, "dotfiles-statusline.json");
      renameSync(chain, target);
      symlinkSync(target, chain);
      await cursorInstaller.uninstall(context());
      expect(JSON.parse(readFileSync(cli, "utf8")).statusLine).toEqual(theirs);
      expect(existsSync(chain)).toBe(false);
      expect(existsSync(target)).toBe(true);
    },
  );

  // root reads through any mode.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "still shows its hooks when the skills folder cannot be read",
    async () => {
      await cursorInstaller.install(context());
      const skills = join(home, ".cursor", "skills");
      chmodSync(skills, 0o000);
      try {
        const status = await cursorInstaller.status(context());
        expect(status.installed).toBe(true);
        expect(status.files[1]).toMatchObject({ present: false, ours: false });
        expect(status.notes).toContain(
          `${skills} cannot be read (EACCES), so whether the session-capture skill is there is not known`,
        );
      } finally {
        chmodSync(skills, 0o755);
      }
    },
  );

  it("sets the Cursor CLI's status line, running one someone else set up first", async () => {
    const cli = join(home, ".cursor", "cli-config.json");
    const chain = join(home, ".cursor", "seshi-statusline.json");
    mkdirSync(join(home, ".cursor"));
    const theirs = { type: "command", command: "dosu knowledge statusline render --agent cursor" };
    writeFileSync(cli, JSON.stringify({ statusLine: theirs, editor: { vimMode: false } }));
    const report = await cursorInstaller.install(context());
    expect(report.notes[0]).toContain(`yours is kept in ${chain}`);
    const config = JSON.parse(readFileSync(cli, "utf8"));
    expect(config.editor).toEqual({ vimMode: false });
    expect(config.statusLine).toEqual({
      type: "command",
      command: commandLine(["seshi", "statusline", "--agent", "cursor", "--chain", chain]),
      padding: 0,
    });
    expect(JSON.parse(readFileSync(chain, "utf8"))).toEqual({ statusLine: theirs });
    await cursorInstaller.install(context());
    expect(JSON.parse(readFileSync(chain, "utf8"))).toEqual({ statusLine: theirs });
    await cursorInstaller.uninstall(context());
    expect(JSON.parse(readFileSync(cli, "utf8"))).toEqual({
      statusLine: theirs,
      editor: { vimMode: false },
    });
    expect(existsSync(chain)).toBe(false);
  });

  it("suggests the status bar extension until it is installed", async () => {
    const note = (await cursorInstaller.install(context())).notes;
    expect(note).toEqual([expect.stringContaining("dosu.seshi-cursor")]);
    mkdirSync(join(home, ".cursor", "extensions", "dosu.seshi-cursor-0.9.0"), { recursive: true });
    expect((await cursorInstaller.install(context())).notes).toEqual([]);
  });

  it("plans what install writes and removes, writing nothing", async () => {
    const cli = join(home, ".cursor", "cli-config.json");
    const chain = join(home, ".cursor", "seshi-statusline.json");
    const skills = join(home, ".cursor", "skills");
    const old = join(skills, "seshi", "SKILL.md");
    mkdirSync(join(skills, "seshi"), { recursive: true });
    writeFileSync(cli, JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
    writeFileSync(old, `${SKILL_MARKER}\n`);
    writeFileSync(join(skills, "seshi", "notes.md"), "mine\n");
    const before = everything();
    const plan = await cursorInstaller.plan?.(context());
    expect(everything()).toEqual(before);
    expect(plan?.files.map((f) => [f.path, f.action])).toEqual([
      [file(), "create"],
      [cli, "modify"],
      [chain, "create"],
      [join(skills, "session-capture", "SKILL.md"), "create"],
      [old, "remove"],
    ]);
    expect(plan?.notes).toEqual([
      expect.stringContaining(`yours is kept in ${chain}`),
      expect.stringContaining("dosu.seshi-cursor"),
    ]);

    await cursorInstaller.install(context());
    expect(readFileSync(join(skills, "seshi", "notes.md"), "utf8")).toBe("mine\n");
    expect((await cursorInstaller.plan?.(context()))?.files.map((f) => f.action)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ]);
  });

  it("refuses a hooks.json or CLI config it cannot read, in a plan as in install", async () => {
    mkdirSync(join(home, ".cursor"));
    writeFileSync(file(), "{ broken");
    await expect(cursorInstaller.plan?.(context())).rejects.toThrow(/not valid JSON/);
    writeFileSync(file(), "{}");
    const cli = join(home, ".cursor", "cli-config.json");
    writeFileSync(cli, "[1]");
    await expect(cursorInstaller.plan?.(context())).rejects.toThrow(/does not hold a JSON object/);
    await expect(cursorInstaller.install(context())).rejects.toThrow(/does not hold a JSON object/);
    // Nothing was written before install found the CLI config unreadable.
    expect(readFileSync(file(), "utf8")).toBe("{}");
  });

  it("gives the Cursor CLI seshi's own status line when it has none", async () => {
    await cursorInstaller.install(context());
    const cli = join(home, ".cursor", "cli-config.json");
    expect(JSON.parse(readFileSync(cli, "utf8")).statusLine).toEqual({
      type: "command",
      command: "seshi statusline --agent cursor",
      padding: 0,
    });
    await cursorInstaller.uninstall(context());
    expect(JSON.parse(readFileSync(cli, "utf8"))).toEqual({});
  });
});
