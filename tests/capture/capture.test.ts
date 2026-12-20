/** Capture end to end (F9): `seshi hook` spools, `seshi daemon` uploads to a seshi server served
 * on 127.0.0.1 over its own Instance and temporary folder store, signed in with the org key; a
 * session turned off is retracted with its secret (F9.7); the status line reads only local
 * state (B1.6); `seshi capture` installs into temporary home folders; `seshi upload` sends by
 * hand. Nothing touches the real home folder, keychain or network, and no uploader process is
 * started: the Machine records what would have been spawned, and the test runs the uploader's
 * passes itself (`seshi daemon --once`). */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireUploaderLock, capturePaths, placeKeys, placeOf, updateState } from "@seshi/capture";
import { HttpSeshi } from "@seshi/client";
import {
  addDevinNodes,
  type DevinSessionRows,
  devinFixture,
  devinMessage,
  writeDevinDb,
} from "@seshi/integration-devin/testing";
import {
  addOpencodeTurn,
  type OpencodeExport,
  opencodeSessionAt,
  writeOpencodeDb,
  writeOpencodeDbV2,
} from "@seshi/integration-opencode/testing";
import { commandLine } from "@seshi/kit";
import { VERSION } from "@seshi/model";
import { getSession } from "@seshi/pipeline";
import { compileRuleSet, validatePack } from "@seshi/redact";
import { archiveId, ensureLayout, FsStore, keys, readChanges } from "@seshi/store";
import { credentialFor } from "seshi/account";
import { INTEGRATIONS } from "seshi/integrations";
import { main } from "seshi/main";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Machine, startServer, type TestServer } from "../tooling/cli";
import { transcript } from "../tooling/testdata";

const OWNER = "alice@acme.com";
/** Sessions `seshi upload` sends between cancel checks (its BATCH). */
const BATCH = 10;
const SESSION = "1f2e3d4c-5b6a-4789-9abc-def012345678";

/** A Claude Code transcript long enough to pass the session filter. */
const HEAD = `${transcript("claude-basic.claude-code.jsonl").trim()}\n${JSON.stringify({
  type: "assistant",
  uuid: "a3",
  timestamp: "2026-09-01T00:00:08.000Z",
  sessionId: "sess1",
  message: {
    role: "assistant",
    model: "claude-x",
    content: [{ type: "text", text: `The auth flow: ${"details ".repeat(400)}` }],
  },
})}\n`;
/** A short, agent-only tail: the session filter must never judge it (the known gotcha). */
const TAIL = `${JSON.stringify({
  type: "assistant",
  uuid: "a4",
  timestamp: "2026-09-01T00:00:09.000Z",
  sessionId: "sess1",
  message: { role: "assistant", model: "claude-x", content: [{ type: "text", text: "Done." }] },
})}\n`;

let server: TestServer;
let machine: Machine;
let orgKey: string;
let project: string;
let file: string;

async function signIn(m: Machine, url: string, key: string, user = OWNER) {
  const login = await m.seshi(["login", "--server", url, "--key", "-", "--user", user], {
    stdin: key,
  });
  expect(login.code, login.err).toBe(0);
}

beforeEach(async () => {
  server = await startServer();
  orgKey = (await server.auth.initAdmin({ owner: "ops" })).org_key?.token as string;
  machine = new Machine();
  await signIn(machine, server.url, orgKey);
  project = join(machine.dir, "code", "app");
  mkdirSync(project, { recursive: true });
  file = join(machine.dir, ".claude", "projects", "-code-app", `${SESSION}.jsonl`);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, HEAD);
});
afterEach(async () => {
  await server.stop();
  machine.cleanup();
});

const stateDir = (m = machine) => join(m.dir, ".local", "state", "seshi");
const state = (m = machine) => JSON.parse(readFileSync(join(stateDir(m), "state.json"), "utf8"));
/** A stale rebuild waits a random time within a day (26): move its time to now, as if that had
 * passed, keeping what the uploader decided otherwise. */
const rebuildDueNow = (key: string, m = machine) => {
  const s = state(m);
  const rebuild = s.sessions[key].rebuild;
  expect(Date.parse(rebuild.not_before)).toBeGreaterThan(Date.now() - 60_000);
  rebuild.not_before = new Date(0).toISOString();
  writeFileSync(join(stateDir(m), "state.json"), JSON.stringify(s), { mode: 0o600 });
};
const spooled = (m = machine) => {
  try {
    return readdirSync(join(stateDir(m), "spool")).filter((n) => n.endsWith(".json")).length;
  } catch {
    return 0;
  }
};

function hook(event = "Stop", extra: Record<string, unknown> = {}, m = machine) {
  return m.seshi(["hook", "claude-code", event], {
    stdin: JSON.stringify({
      session_id: SESSION,
      transcript_path: file,
      cwd: project,
      hook_event_name: event,
      ...extra,
    }),
  });
}

async function daemon(m = machine) {
  const run = await m.seshi(["daemon", "--once", "--json"]);
  return { ...run, summary: run.out ? JSON.parse(run.out) : undefined };
}

const stored = (id = SESSION, owner = OWNER, s = server) =>
  getSession(s.instance.store, owner, "claude-code", id);

describe("hooks and the uploader (F9.1)", () => {
  it("spools, starts the uploader, and the uploader stores the session with its retraction hash", async () => {
    const run = await hook();
    expect(run).toEqual({ code: 0, out: "", err: "" });
    expect(spooled()).toBe(1);
    expect(machine.spawned).toEqual([{ words: ["daemon"], self: true }]);

    const { code, summary } = await daemon();
    expect(code).toBe(0);
    expect(summary).toMatchObject({ taken: 1, uploaded: 1, queued: 0 });
    const metadata = await stored();
    const secret = state().sessions[`claude-code:${SESSION}`].secret as string;
    expect(metadata).toMatchObject({
      owner: OWNER,
      owner_basis: "claimed",
      status: "stored",
      project: "app",
      retract_hash: createHash("sha256").update(secret).digest("hex"),
    });
    expect(state().agents["claude-code"]).toBeDefined();
  });

  it("captures once when two copies of the hook run for one event, as a plugin's and install's", async () => {
    const [a, b] = await Promise.all([hook(), hook()]);
    expect([a.code, b.code]).toEqual([0, 0]);
    expect(spooled()).toBe(1);
    expect(readFileSync(join(stateDir(), "capture.log"), "utf8")).toContain(
      "the same call ran moments ago from another copy of seshi's hooks; captured and answered once",
    );
    // The next turn sends the same payload, but the transcript grew: captured again.
    appendFileSync(file, TAIL);
    await hook();
    expect(spooled()).toBe(2);
  });

  it("answers once when two copies of a hook the agent shows run for one call", async () => {
    const said = (runs: { code?: number; out: string }[]) => {
      expect(runs.map((r) => r.code)).toEqual([0, 0]);
      return runs.filter((r) => r.out !== "").map((r) => JSON.parse(r.out).systemMessage);
    };
    const start = () =>
      machine.seshi(["hook", "codex", "SessionStart"], {
        stdin: JSON.stringify({ session_id: "thread-3", cwd: project, source: "startup" }),
      });
    expect(said(await Promise.all([start(), start()]))).toEqual([
      expect.stringMatching(/^Session Capture ◉ · /),
    ]);
    const off = () =>
      machine.seshi(["hook", "codex", "UserPromptSubmit"], {
        stdin: JSON.stringify({
          session_id: "thread-3",
          cwd: project,
          turn_id: "turn-1",
          prompt: "$session-capture off",
        }),
      });
    expect(said(await Promise.all([off(), off()]))).toEqual([
      "Session Capture ⏸ · turned off for this session; nothing of it was uploaded",
    ]);
    expect(state().sessions["codex:thread-3"]).toMatchObject({ toggle: "off" });
  });

  it("answers pi's and OpenCode's /session-capture each time, however soon it is asked again", async () => {
    const status = (agent: string, payload: Record<string, unknown>) =>
      machine.seshi(["hook", agent, "Command"], {
        stdin: JSON.stringify({ session_id: "again", cwd: project, ...payload }),
      });
    for (const [agent, payload] of [
      ["pi", { prompt: "/session-capture status" }],
      ["opencode", { arguments: "status" }],
    ] as const) {
      for (const run of [await status(agent, payload), await status(agent, payload)]) {
        expect(JSON.parse(run.out).message).toMatch(/^Session Capture ◉ · /);
      }
    }
  });

  it("says an agent whose hooks ran lately without install, as from a plugin, is set up", async () => {
    await hook();
    await daemon();
    const human = await machine.seshi(["capture", "status"], { env: { NO_COLOR: "1" } });
    expect(human.out).toMatch(
      /claude-code\s+hooks set up outside seshi capture install \(last ran \d{4}-\d\d-\d\dT/,
    );
    const agentOf = (out: string) =>
      JSON.parse(out).agents.find((a: { agent: string }) => a.agent === "claude-code");
    const hooksAt = state().agents["claude-code"].hooks_at;
    expect(agentOf((await machine.seshi(["capture", "status", "--json"])).out)).toMatchObject({
      installed: false,
      hooks_at: hooksAt,
      hooks_elsewhere: true,
    });
    // Hooks that have not run for weeks, as after the plugin was removed, no longer count.
    const s = state();
    const old = new Date(Date.now() - 30 * 24 * 3600_000).toISOString();
    s.agents["claude-code"].hooks_at = old;
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(s), { mode: 0o600 });
    const stale = await machine.seshi(["capture", "status"], { env: { NO_COLOR: "1" } });
    expect(stale.out).toContain(`claude-code  not installed (hooks last ran ${old})`);
    expect(agentOf((await machine.seshi(["capture", "status", "--json"])).out)).not.toHaveProperty(
      "hooks_elsewhere",
    );
    // The dry run and install warn that each event would run seshi twice; install keeps the time.
    s.agents["claude-code"].hooks_at = hooksAt;
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(s), { mode: 0o600 });
    const dry = await machine.seshi(["capture", "install", "claude-code", "--dry-run", "--json"]);
    expect(JSON.parse(dry.out).agents[0].notes).toContainEqual(
      expect.stringContaining("installing would make each event start seshi twice"),
    );
    const install = await machine.seshi(["capture", "install", "claude-code"]);
    expect(install.out).toContain("each event now starts seshi twice");
    expect(state().agents["claude-code"].hooks_at).toBe(hooksAt);
    const after = await machine.seshi(["capture", "status"], { env: { NO_COLOR: "1" } });
    expect(after.out).toMatch(/claude-code\s+installed \(since /);
  });

  it("claims the git identity of the home the command runs in, not the process's", async () => {
    writeFileSync(
      join(machine.dir, ".gitconfig"),
      "[user]\n\temail = dev@machine.test\n\tname = Machine Dev\n",
    );
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect((await stored())?.claims).toMatchObject({
      git_email: "dev@machine.test",
      git_name: "Machine Dev",
    });
  });

  it("sends a short agent-only tail as a continuation, never filtered", async () => {
    await hook();
    await daemon();
    appendFileSync(file, TAIL);
    await hook();
    const { summary } = await daemon();
    expect(summary.uploaded).toBe(1);
    const metadata = await stored();
    expect(metadata?.traces).toHaveLength(2);
    expect(metadata?.traces[1]?.continuation).toBeDefined();
    expect(state().sessions[`claude-code:${SESSION}`].file_offset).toBe(
      Buffer.byteLength(HEAD + TAIL),
    );
  });

  it("keeps a short session on the machine until it passes the filter", async () => {
    writeFileSync(file, transcript("claude-basic.claude-code.jsonl"));
    await hook();
    await daemon();
    expect(await stored()).toBeNull();
    expect(state().sessions[`claude-code:${SESSION}`]).toMatchObject({
      stored: false,
      last_status: "filtered",
    });
    writeFileSync(file, HEAD);
    await hook();
    await daemon();
    expect((await stored())?.status).toBe("stored");
  });

  it("stores a subagent's transcript, and records nothing for one Claude Code never wrote", async () => {
    // Claude Code stops helper subagents of its own and names transcripts it never writes;
    // recorded, each was a session doctor called lost until the sweep forgot it.
    const subagents = join(file.replace(/\.jsonl$/, ""), "subagents");
    const written = join(subagents, "agent-abc.jsonl");
    mkdirSync(subagents, { recursive: true });
    writeFileSync(written, HEAD);
    const unwritten = join(subagents, "agent-def.jsonl");
    expect(
      (await hook("SubagentStop", { agent_id: "abc", agent_transcript_path: written })).code,
    ).toBe(0);
    expect(
      (await hook("SubagentStop", { agent_id: "def", agent_transcript_path: unwritten })).code,
    ).toBe(0);
    // What the hooks queued: the daemon's sweep would forget a recorded agent-def anyway.
    const spool = join(stateDir(), "spool");
    const queued = readdirSync(spool)
      .filter((n) => n.endsWith(".json"))
      .map((n) => JSON.parse(readFileSync(join(spool, n), "utf8")).session_id);
    expect(queued.sort()).toEqual([SESSION, SESSION, "agent-abc"].sort());
    await daemon();
    expect((await stored("agent-abc"))?.status).toBe("stored");
    expect(await stored("agent-def")).toBeNull();
  });

  it("does not start a second uploader, and says sign in without a credential", async () => {
    const other = new Machine();
    try {
      mkdirSync(join(other.dir, "code"));
      const run = await hook("Stop", { cwd: join(other.dir, "code") }, other);
      expect(run.code).toBe(0);
      const { code, summary } = await daemon(other);
      expect(code).toBe(5);
      expect(summary.signIn).toContain("not signed in");
      const line = await other.seshi(["statusline"], {
        stdin: JSON.stringify({ session_id: SESSION, cwd: join(other.dir, "code") }),
        env: { NO_COLOR: "1" },
      });
      expect(line.out).toBe("Session Capture ◉ · sign in");
    } finally {
      other.cleanup();
    }
  });

  it("never fails the agent: bad input, unknown agents and events go to the log", async () => {
    expect(await machine.seshi(["hook", "claude-code", "Stop"], { stdin: "not json" })).toEqual({
      code: 0,
      out: "",
      err: "",
    });
    expect((await machine.seshi(["hook", "nope", "Stop"], { stdin: "{}" })).code).toBe(0);
    expect((await machine.seshi(["hook", "claude-code", "Other"], { stdin: "{}" })).code).toBe(0);
    expect((await machine.seshi(["hook"], { stdin: "" })).code).toBe(0);
    const log = readFileSync(join(stateDir(), "capture.log"), "utf8");
    expect(log).toContain("not JSON");
    expect(log).toContain("does not capture 'nope'");
    expect(log).toContain("no 'Other' hook");
    expect(spooled()).toBe(0);
  });

  it("takes Codex's payload from its last argument and runs the notify program that was there", async () => {
    const thread = "01a0ff74-a68d-7ad0-83ee-80cf02c29b14";
    const json = JSON.stringify({ type: "agent-turn-complete", "thread-id": thread, cwd: project });
    const run = await machine.seshi([
      "hook",
      "codex",
      "notify",
      "--",
      "notify-send",
      "Codex",
      json,
    ]);
    expect(run.code).toBe(0);
    expect(machine.spawned[0]).toEqual({ words: ["notify-send", "Codex", json], self: false });
    expect(spooled()).toBe(1);
  });

  it("tells Codex on SessionStart whether the session is captured, spooling nothing", async () => {
    const start = (source: string) =>
      machine.seshi(["hook", "codex", "SessionStart"], {
        stdin: JSON.stringify({
          session_id: "thread-1",
          cwd: project,
          source,
          hook_event_name: "SessionStart",
        }),
      });
    const on = await start("startup");
    expect(on.code).toBe(0);
    expect(JSON.parse(on.out).systemMessage).toMatch(
      /^Session Capture ◉ · .*\$session-capture off stops it$/,
    );
    expect(spooled()).toBe(0);
    expect(machine.spawned).toEqual([]);
    await machine.seshi(["capture", "pause", "1h"]);
    expect(JSON.parse((await start("resume")).out).systemMessage).toBe(
      "Session Capture ⏸ · capture is paused: the session stops where it is",
    );
  });

  it("does $session-capture off|on|status typed in Codex itself, outside the agent's sandbox", async () => {
    const say = (prompt: string) =>
      machine.seshi(["hook", "codex", "UserPromptSubmit"], {
        stdin: JSON.stringify({ session_id: "thread-2", cwd: project, prompt }),
      });
    expect(await say("fix the tests")).toEqual({ code: 0, out: "", err: "" });
    const off = await say("$session-capture off");
    expect(JSON.parse(off.out).systemMessage).toBe(
      "Session Capture ⏸ · turned off for this session; nothing of it was uploaded",
    );
    expect(state().sessions["codex:thread-2"]).toMatchObject({ toggle: "off" });
    expect(JSON.parse((await say("$session-capture")).out).systemMessage).toBe(
      "Session Capture ⏸ · turned off for this session",
    );
    const on = await say("$session-capture on");
    expect(JSON.parse(on.out).systemMessage).toMatch(
      /^Session Capture ◉ · turned on for this session/,
    );
    expect(state().sessions["codex:thread-2"]).toMatchObject({ toggle: "on" });
  });

  it("does /session-capture typed in Cursor itself, answering in place of the stopped prompt", async () => {
    let generation = 0;
    const say = (prompt: string) =>
      machine.seshi(["hook", "cursor", "beforeSubmitPrompt"], {
        stdin: JSON.stringify({
          conversation_id: "conv-1",
          generation_id: `gen-${++generation}`,
          workspace_roots: [project],
          prompt,
        }),
      });
    expect(await say("explain this file")).toEqual({ code: 0, out: "", err: "" });
    expect(JSON.parse((await say("/session-capture")).out).user_message).toBe(
      "Session Capture ◉ · this session is uploaded to your team's session store as you work; /session-capture off stops it",
    );
    expect(JSON.parse((await say("/session-capture off")).out)).toEqual({
      continue: false,
      user_message: "Session Capture ⏸ · turned off for this session; nothing of it was uploaded",
    });
    expect(state().sessions["cursor:conv-1"]).toMatchObject({ toggle: "off" });
    // The Cursor CLI's status line reads the same session from its own payload.
    const line = await machine.seshi(["statusline", "--agent", "cursor"], {
      stdin: JSON.stringify({ session_id: "conv-1", cwd: project }),
      env: { NO_COLOR: "1" },
    });
    expect(line.out).toMatch(/^Session Capture ⏸/);
    expect(JSON.parse((await say("/session-capture")).out)).toEqual({
      continue: false,
      user_message: "Session Capture ⏸ · turned off for this session",
    });
    expect(JSON.parse((await say("/session-capture on")).out).user_message).toMatch(
      /^Session Capture ◉ · turned on for this session/,
    );
  });

  it("stops a /session-capture typed in Cursor on both copies of its hook, carrying it out once", async () => {
    const off = () =>
      machine.seshi(["hook", "cursor", "beforeSubmitPrompt"], {
        stdin: JSON.stringify({
          conversation_id: "conv-2",
          generation_id: "gen-1",
          workspace_roots: [project],
          prompt: "/session-capture off",
        }),
      });
    const runs = await Promise.all([off(), off()]);
    const replies = runs.map((r) => JSON.parse(r.out));
    expect(replies.every((r) => r.continue === false)).toBe(true);
    expect(replies.map((r) => r.user_message).sort()).toEqual([
      "Session Capture · done once, by another copy of seshi's hooks",
      "Session Capture ⏸ · turned off for this session; nothing of it was uploaded",
    ]);
    expect(state().sessions["cursor:conv-2"]).toMatchObject({ toggle: "off" });
  });

  it("tells an editor which Cursor conversation its folder is on, and whether it is captured", async () => {
    const prompt = (conversation: string, text: string) =>
      machine.seshi(["hook", "cursor", "beforeSubmitPrompt"], {
        stdin: JSON.stringify({
          conversation_id: conversation,
          workspace_roots: [project],
          prompt: text,
        }),
      });
    const ask = async (...flags: string[]) =>
      JSON.parse(
        (
          await machine.seshi([
            "statusline",
            "--agent",
            "cursor",
            "--json",
            "--folder",
            project,
            ...flags,
          ])
        ).out,
      );
    const none = await ask();
    expect(none).toMatchObject({ session: null, candidates: [], capturing: true });
    expect(none.watch).toEqual([stateDir(), join(stateDir(), "recent"), expect.any(String)]);
    await prompt("conv-a", "fix the tests");
    await prompt("conv-b", "explain this file");
    expect((await ask()).session).toMatchObject({ session_id: "conv-b", by: "prompt" });
    // The editor's own answer wins: the chat with focus, else the only one open.
    expect((await ask("--session", "conv-a", "--selected", "conv-a,conv-b")).session).toEqual({
      session_id: "conv-a",
      by: "focused",
    });
    expect((await ask("--selected", "conv-new")).session).toEqual({
      session_id: "conv-new",
      by: "selected",
    });
    await prompt("conv-a", "/session-capture off");
    const off = await ask("--session", "conv-a");
    expect(off).toMatchObject({ capturing: false, level: "session", attention: null });
    expect(off.session.state).toBe("off");
  });

  it("exports the session for the /session-capture skill on SessionStart", async () => {
    const envFile = join(machine.dir, "claude-env");
    await machine.seshi(["hook", "claude-code", "SessionStart"], {
      stdin: JSON.stringify({ session_id: SESSION, cwd: project }),
      env: { CLAUDE_ENV_FILE: envFile },
    });
    expect(readFileSync(envFile, "utf8")).toBe(
      `export SESHI_SESSION_ID='${SESSION}'\nexport SESHI_AGENT='claude-code'\n`,
    );
    expect(spooled()).toBe(0);
  });

  it("ignores Claude Code hooks that Devin runs, logs why, and still captures Claude Code's", async () => {
    // Devin reads ~/.claude/settings.json by default and runs seshi's Claude Code hooks for its own
    // sessions, with DEVIN_PROJECT_DIR set and no transcript path.
    const env = { DEVIN_PROJECT_DIR: project };
    const devin = await machine.seshi(["hook", "claude-code", "Stop"], {
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "devin-1", prompt_id: "p1" }),
      env,
    });
    expect(devin).toEqual({ code: 0, out: "", err: "" });
    expect(spooled()).toBe(0);
    expect(machine.spawned).toEqual([]);
    expect(readFileSync(join(stateDir(), "capture.log"), "utf8")).toContain(
      "claude-code Stop: ignored a call from Devin",
    );
    // A Claude Code session started from Devin's shell inherits the variable and is still captured.
    const claude = await machine.seshi(["hook", "claude-code", "Stop"], {
      stdin: JSON.stringify({
        session_id: SESSION,
        transcript_path: file,
        cwd: project,
        hook_event_name: "Stop",
      }),
      env,
    });
    expect(claude.code).toBe(0);
    expect(spooled()).toBe(1);
    await daemon();
    expect((await stored())?.status).toBe("stored");
    expect(Object.keys(state().sessions)).toEqual([`claude-code:${SESSION}`]);
  });
});

describe("turning a session off (F9.5, F9.7)", () => {
  it("retracts what was uploaded, then uploads it again as a new session when turned on", async () => {
    await hook();
    await daemon();
    machine.spawned.length = 0;
    // The /session-capture skill runs this inside Claude Code, where SessionStart set the variables.
    const off = await machine.seshi(["capture", "off", "--session"], {
      env: { SESHI_SESSION_ID: SESSION, SESHI_AGENT: "claude-code" },
    });
    expect(off.code, off.err).toBe(0);
    expect(off.out).toContain("being retracted");
    expect(machine.spawned).toEqual([{ words: ["daemon"], self: true }]);
    // Hooks and the sweep send nothing more of it.
    appendFileSync(file, TAIL);
    await hook();
    expect(spooled()).toBe(1); // the retraction itself, waiting for the uploader

    const { summary } = await daemon();
    expect(summary).toMatchObject({ retracted: 1, uploaded: 0 });
    expect((await stored())?.status).toBe("redacted");
    const { entries } = await readChanges(server.instance.store, OWNER);
    expect(entries.at(-1)?.entry).toMatchObject({
      kind: "tombstone",
      reason: "retracted",
      writer: { kind: "person" },
    });

    const line = await machine.seshi(["statusline"], {
      stdin: JSON.stringify({ session_id: SESSION, cwd: project }),
      env: { NO_COLOR: "1" },
    });
    expect(line.out).toBe("Session Capture ⏸");

    const on = await machine.seshi(["capture", "on", "--session", SESSION, "--json"]);
    expect(JSON.parse(on.out)).toMatchObject({ capture: true, fresh: true });
    await daemon();
    expect((await stored(`${SESSION}~1`))?.status).toBe("stored");
  });

  it("covers the session's subagents: retracts what they uploaded and sends nothing more", async () => {
    const sub = join(file.replace(/\.jsonl$/, ""), "subagents", "agent-abc.jsonl");
    mkdirSync(join(sub, ".."), { recursive: true });
    writeFileSync(sub, HEAD);
    const subagentStop = () =>
      hook("SubagentStop", { agent_id: "abc", agent_transcript_path: sub });
    await subagentStop();
    await daemon();
    expect((await stored("agent-abc"))?.status).toBe("stored");

    const off = await machine.seshi(["capture", "off", "--session", SESSION, "--json"]);
    expect(JSON.parse(off.out)).toMatchObject({ capture: false, retracting: true });
    const { summary } = await daemon();
    expect(summary).toMatchObject({ retracted: 2, uploaded: 0 });
    expect((await stored())?.status).toBe("redacted");
    expect((await stored("agent-abc"))?.status).toBe("redacted");

    // A later subagent, and the old one growing: neither hooks nor the sweep send them.
    appendFileSync(sub, TAIL);
    const later = join(sub, "..", "agent-def.jsonl");
    writeFileSync(later, HEAD);
    await subagentStop();
    await hook("SubagentStop", { agent_id: "def", agent_transcript_path: later });
    expect(spooled()).toBe(0);
    // `--once` sweeps too.
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    expect(await stored("agent-def")).toBeNull();
    expect(state().sessions["claude-code:agent-abc"]).toMatchObject({ retract: "done" });
  });

  it("does not call off a retraction still waiting when turned on: it may have landed", async () => {
    // Found by the scenario explorer (33): the tombstone landed but its answer was lost; turned
    // on, the waiting retraction was called off and every later upload met the tombstone
    // (422 redacted) while this machine thought the session live.
    await hook();
    await daemon();
    await machine.seshi(["capture", "off", "--session", SESSION]);
    const on = await machine.seshi(["capture", "on", "--session", SESSION, "--json"]);
    expect(JSON.parse(on.out)).toMatchObject({ capture: true, fresh: true });
    expect(state().sessions[`claude-code:${SESSION}`]).toMatchObject({ retract: "pending" });
    const { summary } = await daemon();
    expect(summary).toMatchObject({ retracted: 1, queued: 1 });
    // The fresh upload goes on the next pass.
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect((await stored())?.status).toBe("redacted");
    expect((await stored(`${SESSION}~1`))?.status).toBe("stored");
  });

  it("records a retraction the server refuses, and the status line says so", async () => {
    await server.stop();
    server = await startServer({ config: "[capture]\nallow_retract = false\n" });
    orgKey = (await server.auth.initAdmin({ owner: "ops" })).org_key?.token as string;
    await signIn(machine, server.url, orgKey);
    await hook();
    await daemon();
    await machine.seshi(["capture", "off", "--session", SESSION]);
    await daemon();
    expect(state().sessions[`claude-code:${SESSION}`]).toMatchObject({ retract: "failed" });
    expect((await stored())?.status).toBe("stored");
    const status = await machine.seshi(["capture", "status", "--session", SESSION]);
    expect(status.out).toContain("retraction refused");
    // Only that session: not the folder, the agents or the other sessions.
    expect(status.out).toContain(`session claude-code ${SESSION}: turned off for this session`);
    expect(status.out).not.toContain("here (");
    expect(status.out).not.toContain("agents:");
    expect(status.out).not.toContain("recent sessions:");
    const all = await machine.seshi(["capture", "status"]);
    expect(all.out).toContain("agents:");
    const line = await machine.seshi(["statusline"], {
      stdin: JSON.stringify({ session_id: SESSION, cwd: project }),
      env: { NO_COLOR: "1" },
    });
    expect(line.out).toBe("Session Capture ⏸ · retraction refused");
    // Turned back on: the refused retraction is called off, capture goes on.
    await machine.seshi(["capture", "on", "--session", SESSION]);
    const after = state().sessions[`claude-code:${SESSION}`];
    expect(after.retract).toBeUndefined();
    expect(after.retract_error).toBeUndefined();
    const on = await machine.seshi(["statusline"], {
      stdin: JSON.stringify({ session_id: SESSION, cwd: project }),
      env: { NO_COLOR: "1" },
    });
    expect(on.out).toBe("Session Capture ◉");
  });

  it("finds the session from the folder when the agent named none, and says when it cannot", async () => {
    await hook();
    await daemon();
    const none = await machine.seshi(["capture", "off", "--session"]);
    // The test runs from the repository, where no session was seen.
    expect(none.code).toBe(2);
    expect(none.err).toContain("which session?");
    const unknown = await machine.seshi(["capture", "off", "--session", "x", "--agent", "vim"]);
    expect(unknown.code).toBe(2);
  });

  it("turns off a session never uploaded without asking the server", async () => {
    const off = await machine.seshi([
      "capture",
      "off",
      "--session",
      "never-seen",
      "--agent",
      "claude-code",
    ]);
    expect(off.out).toContain("Nothing of it was uploaded");
    await daemon();
    expect(state().sessions["claude-code:never-seen"]).toMatchObject({ toggle: "off" });
  });

  it("keeps the transcript of a session turned off before any hook, so a later hook skips it", async () => {
    const off = await machine.seshi(["capture", "off", "--session", SESSION], {
      env: { SESHI_AGENT: "claude-code" },
    });
    expect(off.code, off.err).toBe(0);
    expect(state().sessions[`claude-code:${SESSION}`]).toMatchObject({ toggle: "off", path: file });
    await hook();
    const entries = join(stateDir(), "spool");
    const kinds = readdirSync(entries).map(
      (name) => JSON.parse(readFileSync(join(entries, name), "utf8")).kind,
    );
    expect(kinds.filter((kind) => kind !== "seen")).toEqual(["retract"]);
    await daemon();
    expect(await stored()).toBeNull();
  });
  it("keeps no copy of an OpenCode session turned off, or once OpenCode is uninstalled", async () => {
    // OpenCode keeps no transcript file: its plugin hands seshi the session, which seshi writes
    // to its own folder and must not keep for a session turned off.
    const opencode = (session: string) =>
      machine.seshi(["hook", "opencode", "Stop"], {
        stdin: JSON.stringify({
          session_id: session,
          cwd: join(machine.dir, "code"),
          export: { info: { id: session, directory: join(machine.dir, "code") }, messages: [] },
        }),
      });
    const copy = (session: string) =>
      join(stateDir(), "transcripts", "opencode", `${session}.json`);
    expect((await opencode("ses_a")).code).toBe(0);
    expect((await opencode("ses_b")).code).toBe(0);
    expect(existsSync(copy("ses_a"))).toBe(true);

    const off = await machine.seshi([
      "capture",
      "off",
      "--session",
      "ses_a",
      "--agent",
      "opencode",
    ]);
    expect(off.code, off.err).toBe(0);
    expect(existsSync(copy("ses_a"))).toBe(false);
    // Its next turn is not written either.
    await opencode("ses_a");
    expect(existsSync(copy("ses_a"))).toBe(false);
    expect(existsSync(copy("ses_b"))).toBe(true);

    expect((await machine.seshi(["capture", "uninstall", "opencode"])).code).toBe(0);
    expect(existsSync(join(stateDir(), "transcripts", "opencode"))).toBe(false);
  });
});

describe("the status line (F9.4, B1.6)", () => {
  const status = (env: Record<string, string> = { NO_COLOR: "1" }) =>
    machine.seshi(["statusline"], {
      stdin: JSON.stringify({ session_id: SESSION, cwd: project }),
      env,
    });

  it("says Session Capture with ◉ or ⏸, and what needs action after a separator", async () => {
    expect((await status()).out).toBe("Session Capture ◉");
    await hook();
    expect((await status()).out).toBe("Session Capture ◉");
    const fresh = await machine.seshi(["statusline", "--json"], { stdin: "" });
    expect(JSON.parse(fresh.out).problems).toEqual([]);
    const full = await machine.seshi(["capture", "status", "--json"]);
    expect(JSON.parse(full.out).uploader.queued).toBe(1);
    await daemon();
    expect((await status()).out).toBe("Session Capture ◉");
    await machine.seshi(["capture", "pause", "2h"]);
    expect((await status()).out).toBe("Session Capture ⏸");
    await machine.seshi(["capture", "resume"]);
    const json = JSON.parse((await machine.seshi(["statusline", "--json"], { stdin: "" })).out);
    expect(json).toMatchObject({ capturing: true, level: "global", problems: [] });
  });

  it.skipIf(process.platform === "win32")(
    "runs the status line it was chained to first, with the same payload",
    async () => {
      const chain = join(machine.dir, "chain.json");
      const chained = (command: string) => {
        writeFileSync(chain, JSON.stringify({ statusLine: { type: "command", command } }));
        return machine.seshi(["statusline", "--chain", chain], {
          stdin: JSON.stringify({ session_id: SESSION, cwd: project }),
          env: { NO_COLOR: "1" },
        });
      };
      // Theirs reads the same payload: inline, and as a script file, the usual setup. macOS checks
      // a new executable the first time it runs, which under load can outlast the 1.5 s budget, so
      // the script runs once, untimed, before seshi chains it.
      const theirs = `payload=$(cat); case $payload in *'"cwd"'*) printf 'dosu: "cwd"' ;; esac`;
      expect((await chained(theirs)).out).toBe('dosu: "cwd" · Session Capture ◉');
      const script = join(machine.dir, "their statusline.sh");
      writeFileSync(script, `#!/bin/sh\n${theirs}\n`, { mode: 0o755 });
      expect(Bun.spawnSync([script], { stdin: new TextEncoder().encode("{}") }).exitCode).toBe(0);
      expect((await chained(commandLine([script]))).out).toBe('dosu: "cwd" · Session Capture ◉');
      // Theirs prints nothing, fails, or is gone: seshi's alone.
      expect((await chained("true")).out).toBe("Session Capture ◉");
      expect((await chained("exit 3")).out).toBe("Session Capture ◉");
      expect((await chained("printf 'one\\ntwo'")).out).toBe("one\ntwo\nSession Capture ◉");
      rmSync(chain);
      expect(
        (
          await machine.seshi(["statusline", "--chain", chain], {
            stdin: "{}",
            env: { NO_COLOR: "1" },
          })
        ).out,
      ).toBe("Session Capture ◉");
    },
  );

  it("shows a stuck queue in JSON and paints the glyph and problem, never only colour", async () => {
    await hook();
    // Backdate the hook's file as if the uploader never started.
    const spool = join(stateDir(), "spool");
    const [name] = readdirSync(spool);
    renameSync(join(spool, name), join(spool, name.replace(/^\d+-/, "00000000000000-")));
    const json = await machine.seshi(["statusline", "--json"], { stdin: "" });
    expect(JSON.parse(json.out).problems).toEqual(["1 queued"]);
    const painted = (await status({})).out;
    expect(painted).toContain("\x1b[");
    const sgr = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
    expect(painted.replace(sgr, "")).toBe("Session Capture ◉ · 1 queued");
    expect((await machine.seshi(["statusline", "--no-color"], { stdin: "" })).out).not.toContain(
      "\x1b[",
    );
  });

  it("follows a repo that turns capture off", async () => {
    mkdirSync(join(project, ".git"));
    mkdirSync(join(project, ".seshi"));
    writeFileSync(join(project, ".seshi", "config.toml"), "capture = false\n");
    expect((await status()).out).toBe("Session Capture ⏸");
    machine.spawned.length = 0;
    await hook();
    // Only the folder it was seen in, for the uploader to keep: nothing to upload, so no uploader.
    expect(spooled()).toBe(1);
    expect(machine.spawned).toEqual([]);
    await daemon();
    expect(await stored()).toBeNull();
    // The folder the hook saw it in, and the one its transcript says it started in.
    expect(state().sessions[`claude-code:${SESSION}`]).toMatchObject({
      folders: [project, "/repo/app"],
    });
    const why = JSON.parse(
      (await machine.seshi(["statusline", "--json"], { stdin: JSON.stringify({ cwd: project }) }))
        .out,
    );
    expect(why).toMatchObject({ capturing: false, level: "repo" });
  });
});

describe("capture rules from the CLI (F9.5)", () => {
  it("pauses and resumes; a session started during the pause stays off, unretracted", async () => {
    const pause = await machine.seshi(["capture", "pause", "2h", "--json"]);
    expect(JSON.parse(pause.out)).toMatchObject({ paused: true, until: expect.any(String) });
    expect((await machine.seshi(["capture", "pause", "soon"])).code).toBe(2);
    machine.spawned.length = 0;
    await hook();
    // Handed over to be stopped, not to upload: nothing queued, no uploader started.
    expect(spooled()).toBe(1);
    expect(machine.spawned).toEqual([]);
    expect((await daemon()).summary).toMatchObject({ uploaded: 0, queued: 0 });
    expect(state().sessions[`claude-code:${SESSION}`].frozen).toMatchObject({ offset: 0 });
    const resume = await machine.seshi(["capture", "resume"], { env: { NO_COLOR: "1" } });
    expect(resume.out).toContain("resumed");
    expect(resume.out).toContain("1 session a pause stopped stays stopped");
    expect(state().pauses).toHaveLength(1);
    // Still off after the pause: hooks spool nothing for it, nothing is uploaded or retracted.
    await hook();
    expect(spooled()).toBe(1); // the resume's wake-up only
    expect((await daemon()).summary).toMatchObject({ uploaded: 0, retracted: 0 });
    expect(await stored()).toBeNull();
    const line = await machine.seshi(["statusline", "--json"], {
      stdin: JSON.stringify({ session_id: SESSION, cwd: project }),
    });
    expect(JSON.parse(line.out)).toMatchObject({ capturing: false, level: "pause", frozen_at: 0 });
  });

  it("reports a pause that ran out as over", async () => {
    await machine.seshi(["capture", "pause", "30m"]);
    const st = state();
    st.paused.until = "2026-01-01T00:00:00.000Z";
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(st));
    const human = await machine.seshi(["capture", "status"], { env: { NO_COLOR: "1" } });
    expect(human.out).toContain("Session Capture: capturing");
    expect(human.out).not.toContain("paused");
    const json = JSON.parse((await machine.seshi(["capture", "status", "--json"])).out);
    expect(json.paused).toBeNull();
    await machine.seshi(["capture", "pause"]);
    expect(JSON.parse((await machine.seshi(["capture", "status", "--json"])).out).paused).toEqual({
      at: expect.any(String),
    });
  });

  it("answers the desktop chip's calls with the fields it reads (F9.4)", async () => {
    // integrations/claude-code/plugin/hooks/register.tsx runs exactly these and reads these
    // fields; a change here is a change to the Session Capture chip.
    const ask = async () =>
      JSON.parse(
        (
          await machine.seshi(["statusline", "--json", "--agent", "claude-code"], {
            stdin: JSON.stringify({ session_id: SESSION }),
          })
        ).out,
      );
    const toggle = async (which: "on" | "off") =>
      JSON.parse(
        (
          await machine.seshi([
            "capture",
            which,
            "--session",
            SESSION,
            "--agent",
            "claude-code",
            "--json",
          ])
        ).out,
      );
    expect(await ask()).toMatchObject({
      capturing: true,
      reason: expect.any(String),
      problems: expect.any(Array),
    });
    expect(await toggle("off")).toMatchObject({
      capture: false,
      retracting: expect.any(Boolean),
      fresh: expect.any(Boolean),
      unfrozen: expect.any(Boolean),
    });
    expect(await ask()).toMatchObject({ capturing: false, reason: "turned off for this session" });
    expect(await toggle("on")).toMatchObject({ capture: true });
    expect(await ask()).toMatchObject({ capturing: true, reason: "turned on for this session" });
  });

  it("stops a running session where it is; resume keeps it stopped, capture on uploads all of it", async () => {
    await hook();
    await daemon();
    const pause = await machine.seshi(["capture", "pause", "1h"], { env: { NO_COLOR: "1" } });
    expect(pause.out).toContain("sessions stop where they are until");
    expect(pause.out).toContain("1 session keeps what was uploaded and sends nothing more");
    expect(pause.out).not.toContain("uploaded when the pause ends");
    const key = `claude-code:${SESSION}`;
    expect(state().sessions[key].frozen).toMatchObject({ offset: Buffer.byteLength(HEAD) });
    // Nothing more goes, during the pause or after it.
    appendFileSync(file, TAIL);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    await machine.seshi(["capture", "resume"]);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 0, retracted: 0 });
    expect(state().sessions[key].file_offset).toBe(Buffer.byteLength(HEAD));
    // What it uploaded stays on the server: nothing is retracted.
    expect((await stored())?.status).toBe("stored");
    expect((await stored())?.traces).toHaveLength(1);
    const status = await machine.seshi(["capture", "status", "--session", SESSION], {
      env: { NO_COLOR: "1" },
    });
    expect(status.out).toContain("Session Capture: not capturing");
    expect(status.out).toContain("stopped by a pause");
    expect(JSON.parse((await machine.seshi(["capture", "status", "--json"])).out).stopped).toBe(1);
    const line = await machine.seshi(["statusline"], {
      stdin: JSON.stringify({ session_id: SESSION, cwd: project }),
      env: { NO_COLOR: "1" },
    });
    expect(line.out).toBe("Session Capture ⏸");

    const on = await machine.seshi(["capture", "on", "--session", SESSION, "--json"]);
    expect(JSON.parse(on.out)).toMatchObject({ capture: true, unfrozen: true, fresh: false });
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect((await stored())?.traces).toHaveLength(2);
    expect(state().sessions[key]).toMatchObject({ file_offset: Buffer.byteLength(HEAD + TAIL) });
    expect(state().sessions[key].frozen).toBeUndefined();
  });

  it("sets a folder rule and the global level in the CLI config, keeping the rest", async () => {
    machine.cliConfig(`# mine\nserver = "${server.url}"\nuser = "${OWNER}"\n`);
    const off = await machine.seshi(["capture", "off", "--path", project]);
    expect(off.code, off.err).toBe(0);
    const config = () => readFileSync(join(machine.configDir, "config.toml"), "utf8");
    expect(config()).toBe(
      `# mine\nserver = "${server.url}"\nuser = "${OWNER}"\n\n[[capture.paths]]\npath = "~/code/app"\ncapture = false\n`,
    );
    await hook();
    expect(spooled()).toBe(0);
    await machine.seshi(["capture", "on", "--path", "~/code/app"]);
    expect(config()).toContain("capture = true");
    expect(config().match(/\[\[capture\.paths\]\]/g)).toHaveLength(1);
    await machine.seshi(["capture", "off"]);
    expect(config()).toContain("[capture]\nenabled = false\n\n[[capture.paths]]");
    const json = JSON.parse(
      (
        await machine.seshi(["statusline", "--json"], {
          stdin: JSON.stringify({ cwd: machine.dir }),
        })
      ).out,
    );
    expect(json).toMatchObject({ capturing: false, level: "global" });
    await machine.seshi(["capture", "on"]);
    expect(config()).toContain("[capture]\nenabled = true\n");
  });

  it("never uploads from a place on the org's exclude list, and status names the entry", async () => {
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nexclude = ["# client work", "~/code/app"]\n`,
    );
    await hook();
    await machine.seshi(["capture", "on", "--session", SESSION]);
    await hook();
    await daemon();
    expect(await stored()).toBeNull();
    const status = await machine.seshi(["capture", "status", "--session", SESSION, "--json"]);
    expect(JSON.parse(status.out).session).toMatchObject({
      capture: false,
      level: "org",
      reason: "the org excludes ~/code/app (capture.exclude)",
    });
    const human = await machine.seshi(["capture", "status", "--session", SESSION], {
      env: { NO_COLOR: "1" },
    });
    expect(human.out).toContain("the org excludes ~/code/app (capture.exclude) (org)");

    // The same list from the environment, naming the repo by its remote on any host.
    machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n`);
    mkdirSync(join(project, ".git"));
    writeFileSync(
      join(project, ".git", "config"),
      `[remote "origin"]\n\turl = https://gitlab.example.com/Acme/App.git\n`,
    );
    const line = (env: Record<string, string> = {}) =>
      machine
        .seshi(["statusline", "--json"], { stdin: JSON.stringify({ cwd: project }), env })
        .then((r) => JSON.parse(r.out));
    expect(await line()).toMatchObject({ capturing: true });
    expect(await line({ SESHI_CAPTURE__EXCLUDE: "acme/app" })).toMatchObject({
      capturing: false,
      level: "org",
    });
  });

  it("refuses bad usage", async () => {
    expect((await machine.seshi(["capture"])).code).toBe(2);
    expect((await machine.seshi(["capture", "bogus"])).code).toBe(2);
    expect((await machine.seshi(["capture", "off", "--session", "x", "--path", "/y"])).code).toBe(
      2,
    );
    expect((await machine.seshi(["capture", "off", "--wat"])).code).toBe(2);
  });
});

describe("seshi capture install|uninstall|status (F9.6)", () => {
  describe("seshi's entries under another command", () => {
    const claude = () => join(machine.dir, ".claude");
    const settingsFile = () => join(claude(), "settings.json");
    const chainFile = () => join(claude(), "seshi-statusline.json");
    const read = () => JSON.parse(readFileSync(settingsFile(), "utf8"));
    const mine = { type: "command", command: "echo MY-LINE" };
    const commandA = commandLine(["/opt/session tools/wrap-a"]);
    const wrapperB = "/opt/session tools/wrap-b";
    const commandB = commandLine([wrapperB]);
    const install = (...words: string[]) =>
      machine.seshi(["capture", "install", "claude-code", ...words]);
    const programs = () =>
      Object.values(read().hooks ?? {})
        .flat()
        .flatMap((g) => (g as { hooks: { command: string }[] }).hooks.map((h) => h.command))
        .map((c) => c.slice(0, c.lastIndexOf(" hook ")));
    beforeEach(() => mkdirSync(claude(), { recursive: true }));

    it.each(["npx -y seshi", "npx --yes seshi"])(
      "reinstalls hand-edited %s hooks once per event",
      async (launcher) => {
        const audit = { type: "command", command: "env FOO=1 audit seshi hook claude-code Stop" };
        expect((await install()).code).toBe(0);
        const settings = read();
        for (const event of Object.keys(settings.hooks)) {
          const hook = settings.hooks[event][0].hooks[0];
          hook.timeout = 73;
          hook.command = `${launcher} hook claude-code ${event}`;
        }
        settings.hooks.Stop[0].hooks.push(audit);
        writeFileSync(settingsFile(), JSON.stringify(settings));

        expect((await install()).code).toBe(0);
        const hooks = read().hooks;
        for (const event of Object.keys(settings.hooks)) {
          const own = { type: "command", command: `seshi hook claude-code ${event}`, timeout: 73 };
          expect(hooks[event]).toEqual([{ hooks: event === "Stop" ? [own, audit] : [own] }]);
        }
        expect((await machine.seshi(["capture", "uninstall", "claude-code"])).code).toBe(0);
        expect(read().hooks).toEqual({ Stop: [{ hooks: [audit] }] });
      },
    );

    it.each(["--command", "--keep-command"])(
      "places a hand-quoted launcher with %s",
      async (flag) => {
        expect((await install()).code).toBe(0);
        const settings = read();
        const launcher = "'/opt/tools/audit'";
        settings.hooks.Stop[0].hooks[0].command = `${launcher} hook claude-code Stop`;
        writeFileSync(settingsFile(), JSON.stringify(settings));
        const stopped = await install();
        expect(stopped.code).not.toBe(0);
        expect(stopped.out + stopped.err).toContain(launcher);
        const run = await machine.seshi(["capture", "uninstall", "claude-code", flag, launcher]);
        expect(run.code).toBe(0);
        const stop = (read().hooks?.Stop ?? []) as { hooks: { command: string }[] }[];
        expect(stop.flatMap((g) => g.hooks.map((h) => h.command))).toEqual(
          flag === "--command" ? [] : [`${launcher} hook claude-code Stop`],
        );
        expect((await install()).code).toBe(0);
      },
    );

    it("keeps a neighboring shell wildcard distinct from a recorded literal argument", async () => {
      const literal = 'wrap "*"';
      const wildcard = { hooks: [{ type: "command", command: "wrap * hook claude-code Stop" }] };
      expect((await install("--command", literal)).code).toBe(0);
      const settings = read();
      settings.hooks.Stop.push(wildcard);
      writeFileSync(settingsFile(), JSON.stringify(settings));
      expect((await install("--command", literal)).code).toBe(0);
      expect(read().hooks.Stop).toEqual(settings.hooks.Stop);
      expect((await machine.seshi(["capture", "uninstall", "claude-code"])).code).toBe(0);
      expect(read().hooks).toEqual({ Stop: [wildcard] });
    });

    it("keeps current and recorded launcher arguments out of migration output", async () => {
      expect((await install("--command", "env TOKEN=fixture-value wrapper")).code).toBe(0);
      for (const flags of [["--dry-run", "--json"], ["--dry-run"], ["--json"]]) {
        const run = await install("--command", "env TOKEN=new-value wrapper", ...flags);
        expect(run.code).toBe(0);
        expect(run.out + run.err).not.toContain("fixture-value");
        expect(run.out + run.err).not.toContain("new-value");
      }
    });

    it("omits bare environment assignments from ownership diagnostics", async () => {
      expect((await install()).code).toBe(0);
      const settings = read();
      settings.hooks.Stop[0].hooks[0].command = "TOKEN=fixture-value hook claude-code Stop";
      writeFileSync(settingsFile(), JSON.stringify(settings));
      for (const flags of [[], ["--json"]]) {
        const result = await install(...flags);
        expect(result.code).not.toBe(0);
        expect(result.out + result.err).toContain("see settings for the full command");
        expect(result.out + result.err).not.toContain("fixture-value");
      }
      expect(read()).toEqual(settings);
    });

    it("names a one-word launcher as written when it asks about it", async () => {
      expect((await install()).code).toBe(0);
      const settings = read();
      settings.hooks.Stop[0].hooks[0].command = "~/bin/seshi-wrap hook claude-code Stop";
      writeFileSync(settingsFile(), JSON.stringify(settings));
      const result = await install();
      expect(result.code).not.toBe(0);
      expect(result.out + result.err).toContain("cannot tell whether ~/bin/seshi-wrap in");
    });

    it("refuses --command and --keep-command for one program, however it is written", async () => {
      const program = "env T=$X seshi";
      const run = await machine.seshi([
        ...["capture", "uninstall", "claude-code"],
        ...["--command", program, "--keep-command", program],
      ]);
      expect(run.code).not.toBe(0);
      expect(run.out + run.err).toContain("name the same program");
    });

    it("reinstalls and removes a hook with trailing spaces or tabs", async () => {
      expect((await install()).code).toBe(0);
      const original = read();
      const edited = read();
      edited.hooks.Stop[0].hooks[0].command += " \t ";
      writeFileSync(settingsFile(), JSON.stringify(edited));
      expect((await install()).code).toBe(0);
      expect(read()).toEqual(original);
      writeFileSync(settingsFile(), JSON.stringify(edited));
      expect((await machine.seshi(["capture", "uninstall", "claude-code"])).code).toBe(0);
      expect(read()).toEqual({});
    });

    it.each([
      [String.raw`C:\Tools\team-wrapper.exe`, String.raw`C:\Tools\team-wrapper.exe`],
      [
        String.raw`"\\fileserver\Tool Share\wrapper.exe"`,
        String.raw`"\\fileserver\Tool Share\wrapper.exe"`,
      ],
      ['"/opt/R&D tools/team-wrapper"', "'/opt/R&D tools/team-wrapper'"],
      [String.raw`node "C:\Team Tools\wrapper.js"`, String.raw`node "C:\Team Tools\wrapper.js"`],
      [
        String.raw`node "\\server\Tool Share\wrap.js"`,
        String.raw`node "\\server\Tool Share\wrap.js"`,
      ],
      [String.raw`node "C:\Team Tools\\"`, String.raw`node "C:\Team Tools\\"`],
      [String.raw`node "\\server\Team Tools\\"`, String.raw`node "\\server\Team Tools\\"`],
    ])("resolves the literal wrapper %s after its spelling changes", async (installed, edited) => {
      expect((await install("--command", installed)).code).toBe(0);
      const settings = read();
      settings.hooks.Stop[0].hooks[0].command = `${edited} hook claude-code Stop`;
      writeFileSync(settingsFile(), JSON.stringify(settings));
      expect((await install("--command", installed)).code).toBe(0);
      expect(read().hooks.Stop).toHaveLength(1);
      writeFileSync(settingsFile(), JSON.stringify(settings));
      expect(
        (await machine.seshi(["capture", "uninstall", "claude-code", "--command", edited])).code,
      ).toBe(0);
      expect(read()).toEqual({});
    });

    it("records a quoted UNC wrapper as a network path", async () => {
      const unc = String.raw`\\fileserver\Tool Share\wrapper.exe`;
      expect((await install("--command", `"${unc}"`)).code).toBe(0);
      expect(state().agents["claude-code"].command).toEqual([unc]);
      expect(new Set(programs())).toEqual(new Set(['"//fileserver/Tool Share/wrapper.exe"']));
    });

    it("takes back a hand-edited launcher that the status line also names", async () => {
      expect((await install()).code).toBe(0);
      const settings = read();
      const launcher = "env FOO=1 seshi";
      for (const [event, groups] of Object.entries(settings.hooks)) {
        (groups as { hooks: { command: string }[] }[])[0].hooks[0].command =
          `${launcher} hook claude-code ${event}`;
      }
      settings.statusLine.command = `${launcher} statusline`;
      writeFileSync(settingsFile(), JSON.stringify(settings));
      expect((await install()).code).toBe(0);
      expect(programs()).toEqual(Object.keys(settings.hooks).map(() => "seshi"));
      expect(read().statusLine.command).toBe("seshi statusline");
    });

    it.each(["seshi", "/opt/tools/company-wrapper"])(
      "asks before adding a hook beside a hand-edited %s launcher",
      async (program) => {
        expect((await install("--command", program)).code).toBe(0);
        const settings = read();
        const environment = `env FOO=1 ${program}`;
        settings.hooks.Stop[0].hooks[0].command = `${environment} hook claude-code Stop`;
        writeFileSync(settingsFile(), JSON.stringify(settings));
        for (const flags of [["--dry-run"], []]) {
          const run = await install("--command", program, ...flags, "--json");
          expect(run.code).not.toBe(0);
          expect(run.out).toContain("env (see settings for the full command)");
          expect(run.out + run.err).not.toContain("FOO=1");
          expect(read()).toEqual(settings);
        }
        const remove = (...flags: string[]) =>
          machine.seshi(["capture", "uninstall", "claude-code", ...flags]);
        expect((await remove()).code).not.toBe(0);
        expect(read()).toEqual(settings);
        expect((await remove("--command", environment)).code).toBe(0);
        expect(read()).toEqual({});
        expect((await install("--command", program)).code).toBe(0);
        expect(read().hooks.Stop).toHaveLength(1);
      },
    );

    it("keeps a separate profile after one ownership decision", async () => {
      expect((await install()).code).toBe(0);
      const settings = read();
      const profile = "env XDG_STATE_HOME=/other seshi";
      const other = { type: "command", command: `${profile} hook claude-code Stop` };
      settings.hooks.Stop[0].hooks = [other];
      writeFileSync(settingsFile(), JSON.stringify(settings));
      const remove = (...flags: string[]) =>
        machine.seshi(["capture", "uninstall", "claude-code", ...flags]);
      expect((await remove("--keep-command", profile)).code).toBe(0);
      expect(read().hooks.Stop).toEqual([{ hooks: [other] }]);
      expect((await install()).code).toBe(0);
      const together = read();
      expect(together.hooks.Stop).toHaveLength(2);
      expect((await install()).code).toBe(0);
      expect(read()).toEqual(together);
      expect((await remove()).code).toBe(0);
      expect(read().hooks).toEqual({ Stop: [{ hooks: [other] }] });
    });

    it("moves them in place, keeping what someone set on them, as the dry run says", async () => {
      writeFileSync(settingsFile(), JSON.stringify({ statusLine: mine }));
      expect((await install("--command", commandA)).code).toBe(0);
      const tuned = read();
      tuned.hooks.Stop[0].hooks[0].timeout = 73;
      tuned.statusLine.padding = 4;
      writeFileSync(settingsFile(), JSON.stringify(tuned));

      const dry = JSON.parse((await install("--command", commandB, "--dry-run", "--json")).out);
      const plan = dry.agents[0];
      expect(plan.notes[0]).toBe(`seshi's entries move from ${commandA} to ${commandB}`);
      const run = await install("--command", commandB, "--json");
      expect(run.code, run.err).toBe(0);
      const changed = JSON.parse(run.out).installed[0].changed;
      expect(
        plan.files
          .filter((f: { action: string }) => f.action !== "unchanged")
          .map((f: { path: string }) => f.path)
          .sort(),
      ).toEqual([...changed].sort());

      expect(new Set(programs())).toEqual(new Set([commandB]));
      expect(read().hooks.Stop[0].hooks[0].timeout).toBe(73);
      expect(read().statusLine).toMatchObject({ padding: 4 });
      expect(read().statusLine.command).toContain(`${commandB} statusline --chain`);
      expect(JSON.parse(readFileSync(chainFile(), "utf8")).statusLine).toEqual(mine);
      expect(state().agents["claude-code"].command).toEqual([wrapperB]);
    });

    it("plans no saved line where none is made", async () => {
      expect((await install("--command", commandA)).code).toBe(0);
      const dry = JSON.parse((await install("--command", commandB, "--dry-run", "--json")).out);
      expect(dry.agents[0].files.map((f: { path: string }) => f.path)).not.toContain(chainFile());
      expect((await install("--command", commandB)).code).toBe(0);
      expect(existsSync(chainFile())).toBe(false);
      expect(read().statusLine.command).toBe(`${commandB} statusline`);
    });

    it("takes out the recorded command's entries when uninstall is given another", async () => {
      writeFileSync(settingsFile(), JSON.stringify({ statusLine: mine }));
      expect((await install("--command", commandA)).code).toBe(0);
      const run = await machine.seshi([
        "capture",
        "uninstall",
        "claude-code",
        "--command",
        commandB,
      ]);
      expect(run.code, run.err).toBe(0);
      expect(read()).toEqual({ statusLine: mine });
      expect(state().agents["claude-code"]).toBeUndefined();
    });

    it("finds an install made before the command was recorded, by its hooks", async () => {
      writeFileSync(settingsFile(), JSON.stringify({ statusLine: mine }));
      expect((await install("--command", commandA)).code).toBe(0);
      const old = state();
      delete old.agents["claude-code"].command;
      writeFileSync(join(stateDir(), "state.json"), JSON.stringify(old), { mode: 0o600 });
      // And a second Stop hook, as a plain install over it used to add.
      const twice = read();
      twice.hooks.Stop.push({
        hooks: [{ type: "command", command: "seshi hook claude-code Stop" }],
      });
      writeFileSync(settingsFile(), JSON.stringify(twice));

      expect((await install()).code).toBe(0);
      expect(programs().filter((p) => p === "seshi")).toHaveLength(programs().length);
      expect(read().hooks.Stop).toHaveLength(1);
      expect(read().statusLine.command).toContain("seshi statusline --chain");
      expect(JSON.parse(readFileSync(chainFile(), "utf8")).statusLine).toEqual(mine);
      expect((await machine.seshi(["capture", "uninstall", "claude-code"])).code).toBe(0);
      expect(read()).toEqual({ statusLine: mine });
    });

    it("recovers the unrecorded wrapper an older plain reinstall chained and duplicated", async () => {
      expect((await install("--command", commandA)).code).toBe(0);
      const old = state();
      delete old.agents["claude-code"].command;
      writeFileSync(join(stateDir(), "state.json"), JSON.stringify(old));
      const settings = read();
      writeFileSync(chainFile(), JSON.stringify({ statusLine: settings.statusLine }));
      settings.statusLine.command = commandLine(["seshi", "statusline", "--chain", chainFile()]);
      for (const [event, groups] of Object.entries(settings.hooks)) {
        (groups as unknown[]).push({
          hooks: [{ type: "command", command: `seshi hook claude-code ${event}` }],
        });
      }
      writeFileSync(settingsFile(), JSON.stringify(settings));
      const skill = join(claude(), "skills", "session-capture", "SKILL.md");
      writeFileSync(skill, readFileSync(skill, "utf8").replaceAll(commandA, "seshi"));
      expect((await install()).code).toBe(0);
      expect(new Set(programs())).toEqual(new Set(["seshi"]));
      expect(read().statusLine.command).toBe("seshi statusline");
      expect((await machine.seshi(["capture", "uninstall", "claude-code"])).code).toBe(0);
      expect(read()).toEqual({});
    });

    it("recovers an identified legacy wrapper alongside a foreign audit hook", async () => {
      const audit = { hooks: [{ type: "command", command: "/opt/audit hook claude-code Stop" }] };
      const original = { hooks: { Stop: [audit] } };
      writeFileSync(settingsFile(), JSON.stringify(original));
      expect((await install("--command", commandA)).code).toBe(0);
      writeFileSync(join(claude(), "skills", "session-capture", "SKILL.md"), "the user's skill");
      const legacy = state();
      delete legacy.agents["claude-code"].command;
      writeFileSync(join(stateDir(), "state.json"), JSON.stringify(legacy));
      expect((await install()).code).toBe(0);
      expect((await machine.seshi(["capture", "uninstall", "claude-code"])).code).toBe(0);
      expect(read()).toEqual(original);
    });

    it("retains legacy install state until a wrapper without ownership evidence is identified", async () => {
      expect((await install("--command", commandA)).code).toBe(0);
      const legacy = state();
      delete legacy.agents["claude-code"].command;
      writeFileSync(join(stateDir(), "state.json"), JSON.stringify(legacy));
      const settings = read();
      delete settings.statusLine;
      writeFileSync(settingsFile(), JSON.stringify(settings));
      writeFileSync(join(claude(), "skills", "session-capture", "SKILL.md"), "a different skill");
      const plain = await machine.seshi(["capture", "uninstall", "claude-code"]);
      expect(plain.code).not.toBe(0);
      expect(state().agents["claude-code"]).toBeDefined();
      expect(read()).toEqual(settings);
      const named = await machine.seshi([
        "capture",
        "uninstall",
        "claude-code",
        "--command",
        commandA,
      ]);
      expect(named.code).toBe(0);
      expect(read()).toEqual({});
    });

    it("knows an older install's own status line by the program its hooks run", async () => {
      // No line of the person's, so seshi's runs unchained: only the hooks name the wrapper.
      expect((await install("--command", commandA)).code).toBe(0);
      const old = state();
      delete old.agents["claude-code"].command;
      writeFileSync(join(stateDir(), "state.json"), JSON.stringify(old), { mode: 0o600 });
      expect((await install()).code).toBe(0);
      expect(read().statusLine.command).toBe("seshi statusline");
      expect(existsSync(chainFile())).toBe(false);
    });

    it("knows its status line by the recorded command where its hooks are gone", async () => {
      expect((await install("--command", commandA)).code).toBe(0);
      const handEdited = read();
      delete handEdited.hooks;
      writeFileSync(settingsFile(), JSON.stringify(handEdited));
      expect((await install("--command", commandB)).code).toBe(0);
      expect(read().statusLine.command).toBe(`${commandB} statusline`);
      expect(existsSync(chainFile())).toBe(false);

      // And uninstall, given yet another command, still finds it by the recorded one.
      const again = read();
      delete again.hooks;
      writeFileSync(settingsFile(), JSON.stringify(again));
      const run = await machine.seshi([
        "capture",
        "uninstall",
        "claude-code",
        "--command",
        commandA,
      ]);
      expect(run.code, run.err).toBe(0);
      expect(read().statusLine).toBeUndefined();
    });

    it("drops a saved line that is seshi's own, and says the one from before is gone", async () => {
      // What an earlier seshi left after two installs through a wrapper: its own line, saved.
      const line = {
        type: "command",
        command: `${commandA} statusline --chain ${commandLine([chainFile()])}`,
      };
      writeFileSync(settingsFile(), JSON.stringify({ statusLine: line }));
      writeFileSync(chainFile(), JSON.stringify({ statusLine: line }));
      const run = await install("--command", commandA, "--json");
      expect(run.code, run.err).toBe(0);
      expect(JSON.parse(run.out).installed[0].notes).toContainEqual(
        expect.stringContaining("Claude Code's status line from before is gone"),
      );
      expect(read().statusLine.command).toBe(`${commandA} statusline`);
      expect((await machine.seshi(["capture", "uninstall", "claude-code"])).code).toBe(0);
      expect(read().statusLine).toBeUndefined();
      expect(existsSync(chainFile())).toBe(false);
    });
  });

  it("keeps tracking a hand-edited Codex notifier until its nested capture is removed", async () => {
    const dir = join(machine.dir, ".codex");
    mkdirSync(dir, { recursive: true });
    const run = (action: string, ...flags: string[]) =>
      machine.seshi(["capture", action, "codex", ...flags]);
    expect((await run("install")).code).toBe(0);
    const config = join(dir, "config.toml");
    const words = ["hook", "codex", "notify"];
    const outer = ["env", "FOO=1", "seshi"];
    const nested = `notify = ${JSON.stringify([...outer, ...words, "--", "seshi", ...words])}\n`;
    writeFileSync(config, nested);
    for (const action of ["install", "uninstall"]) {
      expect((await run(action)).code).not.toBe(0);
      expect(readFileSync(config, "utf8")).toBe(nested);
    }
    const kept = await run("uninstall", "--keep-command", outer.join(" "));
    expect(kept.code).not.toBe(0);
    // Its lifecycle hooks went: said so, and the agent stays recorded.
    expect(kept.out + kept.err).toContain("partly removed");
    expect(kept.out + kept.err).toContain("hooks.json");
    expect(state().agents.codex).toBeDefined();
    expect((await run("uninstall", "--command", outer.join(" "))).code).toBe(0);
    expect(readFileSync(config, "utf8")).not.toContain("notify");
    expect(state().agents.codex).toBeUndefined();
  });

  it("preserves a hand-edited Droid hook until its launcher is identified", async () => {
    const run = (action: string, ...flags: string[]) =>
      machine.seshi(["capture", action, "droid", ...flags]);
    expect((await run("install")).code).toBe(0);
    const path = join(machine.dir, ".factory", "settings.local.json");
    const settings = JSON.parse(readFileSync(path, "utf8"));
    const launcher = "env FOO=1 seshi";
    settings.hooks.Stop[0].hooks[0].command = `${launcher} hook droid Stop`;
    const edited = JSON.stringify(settings);
    writeFileSync(path, edited);
    expect((await run("install")).code).not.toBe(0);
    expect(readFileSync(path, "utf8")).toBe(edited);
    expect((await run("uninstall", "--command", launcher)).code).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it("preserves a hand-edited Devin hook until its launcher is identified", async () => {
    const run = (action: string, ...flags: string[]) =>
      machine.seshi(["capture", action, "devin", ...flags]);
    expect((await run("install")).code).toBe(0);
    const path = join(machine.dir, "config", "devin", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    const launcher = "env FOO=1 seshi";
    config.hooks.Stop[0].hooks[0].command = `${launcher} hook devin Stop`;
    const edited = JSON.stringify(config);
    writeFileSync(path, edited);
    expect((await run("install")).code).not.toBe(0);
    expect(readFileSync(path, "utf8")).toBe(edited);
    expect((await run("uninstall", "--command", launcher)).code).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).hooks).toBeUndefined();
  });

  it("restores a default notifier chained by a custom Codex launcher", async () => {
    const dir = join(machine.dir, ".codex");
    mkdirSync(dir, { recursive: true });
    const run = (action: string, ...flags: string[]) =>
      machine.seshi(["capture", action, "codex", ...flags]);
    expect((await run("install", "--command", "team-wrapper")).code).toBe(0);
    const config = join(dir, "config.toml");
    const hook = ["hook", "codex", "notify"];
    const inner = ["seshi", ...hook, "--", "audit", ...hook];
    const nested = ["team-wrapper", ...hook, "--", ...inner];
    writeFileSync(config, `notify = ${JSON.stringify(nested)}\n`);
    expect((await run("install", "--command", "team-wrapper")).code).toBe(0);
    expect(Bun.TOML.parse(readFileSync(config, "utf8"))).toMatchObject({ notify: nested });
    const result = await run("uninstall");
    expect(result.code, result.out + result.err).toBe(0);
    expect(result.out).toContain("still runs seshi capture");
    expect(Bun.TOML.parse(readFileSync(config, "utf8"))).toMatchObject({ notify: inner });
    expect(state().agents.codex).toBeUndefined();
    expect((await run("uninstall", "--command", "seshi")).code).toBe(0);
    expect(Bun.TOML.parse(readFileSync(config, "utf8"))).toMatchObject({
      notify: ["audit", ...hook],
    });
  });

  it.each(["missing record", "missing file", "damaged file"])(
    "removes standard hooks and plugins with a %s",
    async (condition) => {
      const agents = ["claude-code", "opencode", "pi"];
      const run = (action: string) => machine.seshi(["capture", action, ...agents, "--json"]);
      const installed = await run("install");
      expect(installed.code, installed.err).toBe(0);
      const file = join(stateDir(), "state.json");
      if (condition === "missing file") unlinkSync(file);
      else if (condition === "damaged file") writeFileSync(file, "{damaged");
      else writeFileSync(file, JSON.stringify({ ...state(), agents: {} }));
      const removed = await run("uninstall");
      expect(removed.code, removed.out + removed.err).toBe(0);
      const reports = JSON.parse(removed.out).uninstalled;
      expect(reports.map((report: { agent: string }) => report.agent).sort()).toEqual(agents);
      for (const report of reports) expect(report.changed.length).toBeGreaterThan(0);
      const settings = JSON.parse(
        readFileSync(join(machine.dir, ".claude", "settings.json"), "utf8"),
      );
      expect(settings.hooks).toBeUndefined();
      for (const report of reports.filter((r: { agent: string }) => r.agent !== "claude-code")) {
        for (const path of report.changed) expect(existsSync(path)).toBe(false);
      }
      if (condition === "damaged file") expect(readFileSync(file, "utf8")).toBe("{damaged");
    },
  );

  it("asks about a hand-edited hook when the install record is missing", async () => {
    const run = (action: string, ...flags: string[]) =>
      machine.seshi(["capture", action, "claude-code", ...flags]);
    expect((await run("install")).code).toBe(0);
    const path = join(machine.dir, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(path, "utf8"));
    const launcher = "env FOO=1 seshi";
    settings.hooks.Stop[0].hooks[0].command = `${launcher} hook claude-code Stop`;
    const edited = JSON.stringify(settings);
    writeFileSync(path, edited);
    const file = join(stateDir(), "state.json");
    writeFileSync(file, JSON.stringify({ ...state(), agents: {} }));
    for (const action of ["install", "uninstall"]) {
      expect((await run(action)).code).not.toBe(0);
      expect(readFileSync(path, "utf8")).toBe(edited);
    }
    expect((await run("uninstall", "--command", launcher)).code).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).hooks).toBeUndefined();
  });

  it("leaves another tool's hook beside seshi's when the install record is missing", async () => {
    const run = (action: string, ...flags: string[]) =>
      machine.seshi(["capture", action, "claude-code", ...flags]);
    expect((await run("install")).code).toBe(0);
    const path = join(machine.dir, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(path, "utf8"));
    const kept = {
      type: "command",
      command: "env FOO=1 seshi hook claude-code SessionStart",
      timeout: 30,
    };
    const other = { type: "command", command: "/opt/audit hook claude-code Stop" };
    settings.hooks.SessionStart[0].hooks[0] = kept;
    settings.hooks.Stop[0].hooks.push(other);
    writeFileSync(path, JSON.stringify(settings));
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify({ ...state(), agents: {} }));
    // Taking seshi's Stop hook out leaves /opt/audit alone there: it was never in question.
    const removed = await run("uninstall", "--keep-command", "env FOO=1 seshi");
    expect(removed.code, removed.out + removed.err).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).hooks).toEqual({
      SessionStart: [{ hooks: [kept] }],
      Stop: [{ hooks: [other] }],
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "removes a wrapper's hooks when the state can't be read, if the status line names it",
    async () => {
      const run = (action: string, ...flags: string[]) =>
        machine.seshi(["capture", action, "claude-code", ...flags]);
      expect((await run("install", "--command", "/opt/wrap-a")).code).toBe(0);
      rmSync(join(machine.dir, ".claude", "skills"), { recursive: true, force: true });
      const file = join(stateDir(), "state.json");
      chmodSync(file, 0o000);
      try {
        const removed = await run("uninstall");
        expect(removed.code, removed.out + removed.err).toBe(0);
      } finally {
        chmodSync(file, 0o600);
      }
      const settings = JSON.parse(
        readFileSync(join(machine.dir, ".claude", "settings.json"), "utf8"),
      );
      expect(settings.hooks).toBeUndefined();
      expect(settings.statusLine).toBeUndefined();
    },
  );

  it("keeps one Codex lifecycle hook per matcher when moving to another command", async () => {
    const dir = join(machine.dir, ".codex");
    mkdirSync(dir, { recursive: true });
    const install = (...flags: string[]) =>
      machine.seshi(["capture", "install", "codex", ...flags]);
    expect((await install("--command", "/opt/wrap-a")).code).toBe(0);
    const path = join(dir, "hooks.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    // An older seshi left its default hooks beside the wrapper's.
    config.hooks.SessionStart.push({
      matcher: "startup|resume",
      hooks: [{ type: "command", command: "seshi hook codex SessionStart", timeout: 5 }],
    });
    config.hooks.UserPromptSubmit.push({
      hooks: [{ type: "command", command: "seshi hook codex UserPromptSubmit", timeout: 20 }],
    });
    // One under a matcher of its own stays, in its own group.
    config.hooks.SessionStart.push({
      matcher: "clear",
      hooks: [{ type: "command", command: "/opt/wrap-a hook codex SessionStart", timeout: 5 }],
    });
    writeFileSync(path, JSON.stringify(config));
    expect((await install("--command", "/opt/wrap-b")).code).toBe(0);
    const hooks = JSON.parse(readFileSync(path, "utf8")).hooks;
    const commands = (event: string) =>
      (hooks[event] as { matcher?: string; hooks: { command: string }[] }[]).map((g) => [
        g.matcher,
        g.hooks.map((h) => h.command),
      ]);
    expect(commands("SessionStart")).toEqual([
      ["startup|resume", ["/opt/wrap-b hook codex SessionStart"]],
      ["clear", ["/opt/wrap-b hook codex SessionStart"]],
    ]);
    expect(commands("UserPromptSubmit")).toEqual([
      [undefined, ["/opt/wrap-b hook codex UserPromptSubmit"]],
    ]);
  });

  it.each([false, true])(
    "places the inner Codex notifier when the outer is identified (keep: %s)",
    async (keep) => {
      const dir = join(machine.dir, ".codex");
      mkdirSync(dir, { recursive: true });
      const run = (action: string, ...flags: string[]) =>
        machine.seshi(["capture", action, "codex", ...flags, "--json"]);
      expect((await run("install")).code).toBe(0);
      const config = join(dir, "config.toml");
      const words = ["hook", "codex", "notify"];
      const outer = ["env", "OUTER=1", "seshi"];
      const inner = ["env", "TOKEN=test-value", "seshi"];
      writeFileSync(
        config,
        `notify = ${JSON.stringify([...outer, ...words, "--", ...inner, ...words])}\n`,
      );
      const result = await run(
        "uninstall",
        "--command",
        outer.join(" "),
        ...(keep ? ["--keep-command", inner.join(" ")] : []),
      );
      expect(result.out).not.toContain("test-value");
      if (!keep) {
        expect(result.code).not.toBe(0);
        expect(state().agents.codex).toBeDefined();
        expect((await run("uninstall", "--keep-command", inner.join(" "))).code).toBe(0);
      } else {
        expect(result.code).toBe(0);
      }
      expect(state().agents.codex).toBeUndefined();
      for (const action of ["install", "uninstall"]) {
        const resolved = await run(action);
        expect(resolved.code).toBe(0);
        expect(resolved.out + resolved.err).not.toContain("test-value");
      }
      expect(Bun.TOML.parse(readFileSync(config, "utf8"))).toMatchObject({
        notify: [...inner, ...words],
      });
    },
  );

  it("keeps legacy tracking until the last confirmed notify-only wrapper is removed", async () => {
    const dir = join(machine.dir, ".codex");
    mkdirSync(dir, { recursive: true });
    const config = join(dir, "config.toml");
    expect((await machine.seshi(["capture", "install", "codex"])).code).toBe(0);
    expect((await machine.seshi(["capture", "uninstall", "codex"])).code).toBe(0);
    const old = state();
    old.agents.codex = { installed_at: new Date().toISOString() };
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(old));
    const hook = ["hook", "codex", "notify"];
    writeFileSync(
      config,
      `notify = ${JSON.stringify(["outer", ...hook, "--", "inner", ...hook])}\n`,
    );
    const uninstall = (cmd: string) =>
      machine.seshi(["capture", "uninstall", "codex", "--command", cmd]);
    expect((await uninstall("wrong-wrapper")).code).not.toBe(0);
    expect(state().agents.codex).toBeDefined();
    const inner = await uninstall("inner");
    expect(inner.code).not.toBe(0);
    expect(state().agents.codex).toBeDefined();
    const outer = await uninstall("outer");
    expect(outer.code).not.toBe(0);
    expect(outer.out + outer.err).toContain("inner");
    expect(state().agents.codex).toBeDefined();
    expect((await uninstall("inner")).code).toBe(0);
    expect(state().agents.codex).toBeUndefined();
    expect(readFileSync(config, "utf8")).not.toContain("notify");
  });

  it("preserves an explicitly identified foreign legacy notifier and clears tracking", async () => {
    mkdirSync(join(machine.dir, ".codex"), { recursive: true });
    expect((await machine.seshi(["capture", "install", "codex"])).code).toBe(0);
    const legacy = state();
    delete legacy.agents.codex.command;
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(legacy));
    const config = join(machine.dir, ".codex", "config.toml");
    const line = 'notify = ["audit", "hook","codex","notify"]\n';
    writeFileSync(
      config,
      'notify = ["audit","hook","codex","notify","--","npx","seshi","hook","codex","notify"]\n',
    );
    const nested = await machine.seshi([
      "capture",
      "uninstall",
      "codex",
      "--keep-command",
      "audit",
    ]);
    expect(nested.code).not.toBe(0);
    expect(state().agents.codex).toBeDefined();
    writeFileSync(config, line);
    const result = await machine.seshi([
      "capture",
      "uninstall",
      "codex",
      "--keep-command",
      "audit",
    ]);
    expect(result.code, result.err).toBe(0);
    expect(readFileSync(config, "utf8")).toBe(line);
    expect(state().agents.codex).toBeUndefined();
  });

  it("says how to go on when install stops, and keeps a program only where it is listed", async () => {
    mkdirSync(join(machine.dir, ".claude"), { recursive: true });
    mkdirSync(join(machine.dir, ".codex"), { recursive: true });
    expect((await machine.seshi(["capture", "install", "claude-code", "codex"])).code).toBe(0);
    const legacy = state();
    delete legacy.agents.codex.command;
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(legacy));
    const config = join(machine.dir, ".codex", "config.toml");
    const line = 'notify = ["audit", "hook", "codex", "notify"]\n';
    writeFileSync(config, line);
    const settings = join(machine.dir, ".claude", "settings.json");
    const installed = readFileSync(settings, "utf8");
    // Both answers are uninstall's, also when install stopped.
    const stopped = await machine.seshi(["capture", "install", "codex"]);
    expect(stopped.code).not.toBe(0);
    expect(stopped.out + stopped.err).toContain(
      "seshi capture uninstall codex --keep-command <program>; then seshi capture install codex again",
    );
    // A program no agent lists is refused before anything is removed.
    const typo = await machine.seshi(["capture", "uninstall", "--keep-command", "audti"]);
    expect(typo.code).toBe(2);
    expect(readFileSync(settings, "utf8")).toBe(installed);
    expect(Object.keys(state().agents).sort()).toEqual(["claude-code", "codex"]);
    // With no agent named, it applies to Codex, which lists it; Claude Code is uninstalled as usual.
    const all = await machine.seshi(["capture", "uninstall", "--keep-command", "audit"]);
    expect(all.code, all.out + all.err).toBe(0);
    expect(readFileSync(settings, "utf8")).not.toContain("hook claude-code");
    expect(readFileSync(config, "utf8")).toBe(line);
    expect(state().agents).toEqual({});
    expect((await machine.seshi(["capture", "install", "codex"])).code).toBe(0);
    expect(readFileSync(config, "utf8")).toContain('"--","audit","hook","codex","notify"');
  });

  it("knows an install through --command by the command it recorded, in status and uninstall", async () => {
    const claude = join(machine.dir, ".claude");
    mkdirSync(claude, { recursive: true });
    const mine = { type: "command", command: "echo MY-LINE" };
    writeFileSync(join(claude, "settings.json"), JSON.stringify({ statusLine: mine }));
    const wrapper = "/opt/session tools/session-wrapper";
    const command = commandLine([wrapper]);
    const install = await machine.seshi([
      "capture",
      "install",
      "claude-code",
      "--command",
      command,
    ]);
    expect(install.code, install.err).toBe(0);
    expect(state().agents["claude-code"].command).toEqual([wrapper]);

    const status = JSON.parse((await machine.seshi(["capture", "status", "--json"])).out);
    const claudeCode = status.agents.find((a: { agent: string }) => a.agent === "claude-code");
    expect(claudeCode.installed).toBe(true);
    expect(JSON.stringify(claudeCode)).not.toContain("someone else's");

    // A dry run says the state changes only for another command.
    const dry = async (...command: string[]) =>
      JSON.parse(
        (
          await machine.seshi([
            "capture",
            "install",
            "claude-code",
            ...command,
            "--dry-run",
            "--json",
          ])
        ).out,
      ).state.action;
    expect(await dry("--command", command)).toBe("unchanged");
    expect(await dry("--command", "/opt/other/seshi")).toBe("modify");

    // No --command: the recorded one finds seshi's hooks and status line.
    const uninstall = await machine.seshi(["capture", "uninstall", "claude-code"]);
    expect(uninstall.code, uninstall.err).toBe(0);
    expect(JSON.parse(readFileSync(join(claude, "settings.json"), "utf8"))).toEqual({
      statusLine: mine,
    });
    expect(state().agents["claude-code"]).toBeUndefined();
  });

  it("installs for the agents found here, reports, and removes only its own", async () => {
    mkdirSync(join(machine.dir, ".cursor"), { recursive: true });
    const install = await machine.seshi(["capture", "install", "--json"]);
    expect(install.code, install.err).toBe(0);
    expect(JSON.parse(install.out).installed.map((r: { agent: string }) => r.agent)).toEqual([
      "claude-code",
      "cursor",
    ]);
    const settings = JSON.parse(
      readFileSync(join(machine.dir, ".claude", "settings.json"), "utf8"),
    );
    expect(settings.hooks.Stop[0].hooks[0].command).toBe("seshi hook claude-code Stop");
    expect(existsSync(join(machine.dir, ".codex"))).toBe(false);

    const status = JSON.parse((await machine.seshi(["capture", "status", "--json"])).out);
    expect(
      status.agents.map((a: { agent: string; installed: boolean }) => [a.agent, a.installed]),
    ).toEqual([
      ["amp", false],
      ["antigravity", false],
      ["claude-code", true],
      ["codex", false],
      ["copilot-cli", false],
      ["cursor", true],
      ["devin", false],
      ["droid", false],
      ["grok", false],
      ["omp", false],
      ["opencode", false],
      ["pi", false],
    ]);
    expect(status.target).toBe(server.url);

    const human = await machine.seshi(["capture", "status"]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("Session Capture: capturing");
    expect(human.out).toMatch(/claude-code\s+installed/);

    const uninstall = await machine.seshi(["capture", "uninstall"]);
    expect(uninstall.code).toBe(0);
    expect(JSON.parse(readFileSync(join(machine.dir, ".claude", "settings.json"), "utf8"))).toEqual(
      {},
    );
    expect(state().agents).toEqual({});
  });

  it("installs the agents it can and reports one whose config it cannot read", async () => {
    mkdirSync(join(machine.dir, ".cursor"));
    writeFileSync(join(machine.dir, ".cursor", "hooks.json"), "{ broken");
    const run = await machine.seshi(["capture", "install", "--json"]);
    expect(run.code).toBe(1);
    const report = JSON.parse(run.out);
    expect(report.installed.map((r: { agent: string }) => r.agent)).toEqual(["claude-code"]);
    expect(report.failed[0]).toMatchObject({ agent: "cursor" });
    expect(report.failed[0].error).toContain("not valid JSON");
    expect(readFileSync(join(machine.dir, ".cursor", "hooks.json"), "utf8")).toBe("{ broken");
  });

  it("uninstalls the agents it can and reports one whose config it cannot read", async () => {
    const install = await machine.seshi(["capture", "install", "claude-code", "codex", "cursor"]);
    expect(install.code, install.err).toBe(0);
    writeFileSync(join(machine.dir, ".cursor", "hooks.json"), "{ broken");
    const run = await machine.seshi(["capture", "uninstall", "--json"]);
    expect(run.code).toBe(1);
    expect(run.err).toBe("");
    const report = JSON.parse(run.out);
    expect(report.uninstalled.map((r: { agent: string }) => r.agent)).toEqual([
      "claude-code",
      "codex",
    ]);
    expect(report.failed).toEqual([
      { agent: "cursor", error: expect.stringContaining("not valid JSON") },
    ]);
    // The agents removed leave the state (the sweep stops); the one that failed stays.
    expect(Object.keys(state().agents)).toEqual(["cursor"]);
    expect(readFileSync(join(machine.dir, ".claude", "settings.json"), "utf8")).not.toContain(
      "seshi hook",
    );
    const human = await machine.seshi(["capture", "uninstall"]);
    expect(human.code).toBe(1);
    expect(human.out).toContain("not removed cursor");
  });

  it("installs a named agent, refuses an unknown one, and says when it finds none", async () => {
    const fresh = new Machine();
    try {
      expect((await fresh.seshi(["capture", "install"])).code).toBe(4);
      expect((await fresh.seshi(["capture", "install", "vim"])).code).toBe(2);
      const codex = await fresh.seshi(["capture", "install", "codex", "--command", "/opt/seshi"]);
      expect(codex.code, codex.err).toBe(0);
      expect(codex.out).toContain("Not signed in yet");
      expect(readFileSync(join(fresh.dir, ".codex", "config.toml"), "utf8")).toContain(
        'notify = ["/opt/seshi","hook","codex","notify"]',
      );
    } finally {
      fresh.cleanup();
    }
  });

  it("adds and removes the service entry through the OS's service manager", async () => {
    const install = await machine.seshi([
      "capture",
      "install",
      "claude-code",
      "--service",
      "--command",
      "/opt/seshi",
    ]);
    expect(install.code, install.err).toBe(0);
    const programs = machine.executed.map((w) => w[0]);
    if (process.platform === "darwin") {
      expect(programs).toContain("launchctl");
      expect(
        readFileSync(
          join(machine.dir, "Library", "LaunchAgents", "dev.seshi.uploader.plist"),
          "utf8",
        ),
      ).toContain("<string>--keep-alive</string>");
    } else if (process.platform === "linux") {
      expect(programs).toContain("systemctl");
      expect(
        readFileSync(
          join(machine.dir, ".config", "systemd", "user", "seshi-uploader.service"),
          "utf8",
        ),
      ).toContain("ExecStart=/opt/seshi daemon --keep-alive");
    }
    const status = JSON.parse((await machine.seshi(["capture", "status", "--json"])).out);
    if (process.platform !== "win32") expect(status.uploader.service).toBe(true);
    expect((await machine.seshi(["capture", "uninstall", "--service"])).code).toBe(0);
  });
});

describe("seshi upload (F8.1)", () => {
  it("sends a transcript by hand, through the same rules and state", async () => {
    const run = await machine.seshi(["upload", file, "--json"]);
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out).sessions).toEqual([
      { path: file, key: `claude-code:${SESSION}`, result: "uploaded" },
    ]);
    expect((await stored())?.status).toBe("stored");
    const again = await machine.seshi(["upload", file]);
    expect(again.out).toContain(`up to date claude-code:${SESSION}`);
    expect(again.out).not.toContain("Collected");
    appendFileSync(file, TAIL);
    const grown = await machine.seshi(["upload", file, "--json"]);
    expect(JSON.parse(grown.out).sessions).toEqual([
      { path: file, key: `claude-code:${SESSION}`, result: "uploaded" },
    ]);
    // It can be retracted like a hooked one.
    await machine.seshi(["capture", "off", "--session", SESSION]);
    await daemon();
    expect((await stored())?.status).toBe("redacted");
  });

  it("labels a session it adds from this environment and the transcript's folder, once", async () => {
    // The fixture's transcript ran in /repo/app.
    const config = join(machine.configDir, "config.toml");
    writeFileSync(
      config,
      `${readFileSync(config, "utf8")}\n[labels]\n"dosu.project" = { env = "DOSU_PROJECT" }\n[[labels.paths]]\npath = "/repo/app"\nfolder = "app"\n`,
    );
    const first = await machine.seshi(["upload", file], {
      env: { DOSU_PROJECT: "github.com/acme/app" },
    });
    expect(first.code, first.err).toBe(0);
    const labels = { "dosu.project": "github.com/acme/app", folder: "app" };
    expect((await stored())?.labels).toEqual(labels);
    expect(state().sessions[`claude-code:${SESSION}`].labels).toEqual(labels);
    // Uploaded again with another environment: the session keeps the labels it has.
    appendFileSync(file, TAIL);
    await machine.seshi(["upload", file], { env: { DOSU_PROJECT: "github.com/acme/other" } });
    expect(state().sessions[`claude-code:${SESSION}`].labels).toEqual(labels);
    expect((await stored())?.labels).toEqual(labels);
  });

  it("judges an Antigravity session by every workspace it mounted, not the first alone", async () => {
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nexclude = ["~/clients"]\n`,
    );
    const clients = join(machine.dir, "clients");
    mkdirSync(clients);
    const id = "5d1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e6";
    const surface = join(machine.dir, ".gemini", "antigravity-cli");
    const log = join(surface, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(join(log, ".."), { recursive: true });
    // agy's summaries name each workspace the conversation mounted; the excluded one second.
    const db = new Database(join(surface, "conversation_summaries.db"));
    db.run(
      "CREATE TABLE conversation_summaries (conversation_id text, workspace_uris text NOT NULL, parent_conversation_id text NOT NULL DEFAULT '')",
    );
    const uris = JSON.stringify([pathToFileURL(project).href, pathToFileURL(clients).href]);
    db.run("INSERT INTO conversation_summaries VALUES (?, ?, ?)", [id, uris, ""]);
    db.close();
    const step = (step_index: number, type: string, more: object) =>
      `${JSON.stringify({ step_index, source: "MODEL", type, status: "DONE", created_at: "2026-11-20T10:00:00Z", ...more })}\n`;
    writeFileSync(
      log,
      step(0, "USER_INPUT", { content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" }) +
        step(1, "PLANNER_RESPONSE", { model: "gemini", content: "Hello." }),
    );
    const run = await machine.seshi(["upload", log, "--json"]);
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out).sessions).toEqual([
      expect.objectContaining({ key: `antigravity:${id}`, result: "skipped" }),
    ]);
    expect(await stored(id)).toBeNull();
  });

  it("records a session it skips by its worktree's checkout, and holds it once the worktree goes", async () => {
    // A worktree elsewhere of a checkout whose folder rule turns capture off.
    const main = join(machine.dir, "payroll");
    const wt = join(machine.dir, "wt");
    mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
    writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
    writeFileSync(join(main, ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/wt\n");
    mkdirSync(wt);
    writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[[capture.paths]]\npath = ${JSON.stringify(main)}\ncapture = false\n`,
    );
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(wt)}`));
    const skipped = async (reason: string) => {
      const run = await machine.seshi(["upload", file, "--json"]);
      expect(run.code, run.err).toBe(0);
      expect(JSON.parse(run.out).sessions).toEqual([
        expect.objectContaining({
          key: `claude-code:${SESSION}`,
          result: "skipped",
          reason: expect.stringContaining(reason),
        }),
      ]);
    };
    await skipped("not captured under");
    expect(state().sessions[`claude-code:${SESSION}`]).toMatchObject({
      left_out: expect.any(String),
      backfill_skipped: expect.any(String),
      denied: { [wt]: { key: expect.any(String), path: main } },
      places: { [wt]: expect.any(String) },
    });
    // The worktree goes: nothing names the checkout now, and the session is still held.
    rmSync(wt, { recursive: true, force: true });
    await skipped(
      `${wt} is gone or no longer in the repo seshi first saw it in, where a repo or folder rule (capture = false) kept this session out, so it stays held`,
    );
    expect(await stored()).toBeNull();
    // The rule lifted, it is held as any other, and released.
    machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n`);
    await skipped("so this session's uploads are held");
    const release = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(release.code, release.err).toBe(0);
    expect(release.out).toContain(`released ${wt}: was in`);
  });

  it("records a repo's denial of a session it skips, and drops it once a run captures it", async () => {
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    const key = `claude-code:${SESSION}`;
    // Skipped with capture off for this user: recorded, no denial.
    const config = `server = "${server.url}"\nuser = "${OWNER}"\n`;
    machine.cliConfig(`${config}[capture]\nenabled = false\n`);
    expect((await machine.seshi(["upload", file])).code).toBe(0);
    expect(state().sessions[key]).toMatchObject({ backfill_skipped: expect.any(String) });
    expect(state().sessions[key]).not.toHaveProperty("denied");
    // Known now, and its repo turns capture off.
    machine.cliConfig(config);
    mkdirSync(join(project, ".seshi"));
    writeFileSync(join(project, ".seshi", "config.toml"), "capture = false\n");
    expect((await machine.seshi(["upload", file])).code).toBe(0);
    expect(state().sessions[key].denied).toEqual({ [project]: { key: expect.any(String) } });
    // And on again.
    rmSync(join(project, ".seshi"), { recursive: true, force: true });
    const run = await machine.seshi(["upload", file, "--json"]);
    expect(JSON.parse(run.out).sessions).toEqual([expect.objectContaining({ result: "uploaded" })]);
    expect(state().sessions[key]).not.toHaveProperty("denied");
    // Held now, it is released as any other.
    renameSync(join(project, ".git"), join(machine.dir, "first-git"));
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    const release = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(release.code, release.err).toBe(0);
    expect(release.out).toContain(`released ${project}: another repo at the same path now`);
  });

  it("releases a held session when asked, judging it where its folder is now", async () => {
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    // Another repo at the same path (a fresh clone): the session is held.
    renameSync(join(project, ".git"), join(machine.dir, "first-git"));
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    appendFileSync(file, TAIL);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    const held = await machine.seshi(["capture", "status", "--session", SESSION]);
    const release = `seshi capture resend --session ${SESSION} --agent claude-code --release`;
    expect(held.out).toContain(release);
    const summary = await machine.seshi(["capture", "status"]);
    expect(summary.out).toContain(
      `held: claude-code:${SESSION}: a folder of it is gone or no longer in the repo seshi first saw it in; ${release} sends the rest`,
    );
    // Asked for: accepted where it is now, and the rest sent, not the turns already up again.
    const run = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(`released ${project}: another repo at the same path now`);
    expect(run.out).not.toContain("resending");
    expect(state().sessions[`claude-code:${SESSION}`].rebuild).toBeUndefined();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect(await stored()).toMatchObject({ status: "stored" });
    expect((await machine.seshi(["capture", "status"])).out).not.toContain("held:");
    // Asked again: nothing is held.
    const again = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(again.out).toContain("Not held: nothing to release.");
    expect(again.out).not.toContain("resending");
    expect(again.code).toBe(6);
  });

  it("says a released session that is turned off stays off", async () => {
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    renameSync(join(project, ".git"), join(machine.dir, "first-git"));
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect((await machine.seshi(["capture", "off", "--session", SESSION])).code).toBe(0);
    const run = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("another repo at the same path now");
    expect(run.out).toContain("not resent, turned off");
    expect(run.out).not.toContain("Its uploads resume");
  });

  /** A session the exclude list kept out in project, a repo with acme/app as its origin. */
  const excludedInRepo = async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(project, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:acme/app.git\n',
    );
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nexclude = ["acme/app"]\n`,
    );
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    await daemon();
    expect(state().sessions[`claude-code:${SESSION}`]).toMatchObject({
      excluded: { entry: "acme/app" },
      places: { [project]: expect.any(String) },
    });
  };

  it.each([
    ["a plain resend, then --release", [[], ["--release"]]],
    ["--release, then a plain resend", [["--release"], []]],
  ])("keeps a held session's exclusion through %s", async (_, steps) => {
    await excludedInRepo();
    // The repo goes: its folder is in no repo now, which no entry names.
    rmSync(join(project, ".git"), { recursive: true, force: true });
    const status = await machine.seshi(["capture", "status", "--session", SESSION]);
    expect(status.out).toContain("excluded earlier: the org excludes acme/app");
    expect(status.out).toContain(`once ${project} is back in the repo seshi first saw it in`);
    expect(status.out).not.toContain("--release");
    for (const step of steps) {
      const run = await machine.seshi(["capture", "resend", "--session", SESSION, ...step]);
      expect(run.code, run.err).toBe(6);
      expect(run.out).toContain(
        `not resent, stays excluded (acme/app): ${project} is gone or no longer in the repo seshi first saw it in`,
      );
      expect(run.out).not.toMatch(/resending|released|Not held/);
    }
    appendFileSync(file, TAIL);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    expect(await stored()).toBeNull();
    expect(state().sessions[`claude-code:${SESSION}`].excluded).toMatchObject({
      entry: "acme/app",
    });
  });

  /** A subagent of SESSION held on tools, a folder recorded in a repo it is no longer in. */
  const heldSubagent = (more: Record<string, unknown> = {}) => {
    const tools = join(machine.dir, "tools");
    mkdirSync(tools, { recursive: true });
    const s = state();
    s.sessions["claude-code:sub-1"] = {
      agent: "claude-code",
      session_id: "sub-1",
      first_seen: new Date().toISOString(),
      parent_session_id: SESSION,
      cwd: tools,
      places: { [tools]: JSON.stringify(["/elsewhere/tools", "1:1", [], null]) },
      ...more,
    };
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(s), { mode: 0o600 });
    return tools;
  };

  it("keeps a subagent its repo kept out held, by name or through its parent's release", async () => {
    const tools = join(machine.dir, "tools");
    for (const folder of [project, tools]) {
      mkdirSync(join(folder, ".git"), { recursive: true });
      writeFileSync(join(folder, ".git", "HEAD"), "ref: refs/heads/main\n");
    }
    mkdirSync(join(tools, ".seshi"));
    writeFileSync(join(tools, ".seshi", "config.toml"), "capture = false\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    await daemon();
    const sub = join(machine.dir, "sub-1.jsonl");
    writeFileSync(sub, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(tools)}`));
    const id = "agent-sub-1";
    await hook("SubagentStop", { agent_id: id, agent_transcript_path: sub });
    await hook("Stop", { session_id: id, transcript_path: sub, cwd: tools });
    await daemon();
    const key = `claude-code:${id}`;
    const original = state().sessions[key].places[tools];
    expect(state().sessions[key]).toMatchObject({
      parent_session_id: SESSION,
      denied: { [tools]: { key: original } },
    });
    for (const folder of [tools, project]) renameSync(join(folder, ".git"), `${folder}-git`);
    appendFileSync(sub, TAIL);
    await daemon();
    const denial = `${tools} is gone or no longer in the repo seshi first saw it in, where a repo or folder rule (capture = false) kept it out`;
    const status = await machine.seshi(["capture", "status"]);
    expect(status.out).toContain(
      `held: ${key}: a folder of it is gone or no longer in the repo seshi first saw it in, where a repo or folder rule (capture = false) kept it out; restoring that folder judges it there again`,
    );
    expect(status.out).not.toContain("--release");
    const one = await machine.seshi(["capture", "status", "--session", id]);
    expect(one.out).toContain("kept this session out, so it stays held");
    expect(one.out).not.toContain("--release");
    const log = readFileSync(join(stateDir(), "capture.log"), "utf8");
    expect(log).toContain(`${key}: ${tools} is gone or no longer in the repo`);
    expect(log).not.toContain("--release");
    // Its parent is released; it is not.
    const parent = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(parent.code, parent.err).toBe(0);
    expect(parent.out).toContain(`${key}: not resent, stays held: ${denial}`);
    expect(state().sessions[key].places[tools]).toBe(original);
    // Named, it stays held, and nothing of its conversation is released.
    const named = await machine.seshi(["capture", "resend", "--session", id, "--release"]);
    expect(named.code).toBe(6);
    expect(named.out).toContain(`${key}: not resent, stays held: ${denial}`);
    expect(named.out).not.toMatch(/released|Not held/);
    expect(state().sessions[key]).toMatchObject({
      denied: { [tools]: { key: original } },
      places: { [tools]: original },
    });
    await daemon();
    expect(await stored(id)).toBeNull();
  });

  it("keeps a subagent held through a parent its repo kept out, saying so", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(project, ".seshi"));
    writeFileSync(join(project, ".seshi", "config.toml"), "capture = false\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    await daemon();
    expect(state().sessions[`claude-code:${SESSION}`].denied).toHaveProperty(project);
    rmSync(join(project, ".git"), { recursive: true, force: true });
    // Held only through its parent's record of project.
    const sub = join(machine.dir, "sub-1.jsonl");
    writeFileSync(sub, HEAD);
    heldSubagent({ places: undefined, path: sub });
    await daemon();
    const above = "a session above it stays held, and so does it";
    expect((await machine.seshi(["capture", "status"])).out).toContain(
      `held: claude-code:sub-1: ${above}; restoring that session's folder resumes it`,
    );
    const status = await machine.seshi(["capture", "status", "--session", "sub-1"]);
    expect(status.out).toContain("a session above this one stays held there, so this one does too");
    for (const said of [
      (await machine.seshi(["capture", "status"])).out,
      status.out,
      readFileSync(join(stateDir(), "capture.log"), "utf8"),
    ]) {
      expect(said).not.toContain("--release");
    }
    const release = await machine.seshi(["capture", "resend", "--session", "sub-1", "--release"]);
    expect(release.code).toBe(6);
    expect(release.out).toContain(
      `claude-code:${SESSION}: not resent, stays held: ${project} is gone or no longer in the repo seshi first saw it in, where a repo or folder rule (capture = false) kept it out`,
    );
    expect(release.out).toContain(
      "claude-code:sub-1: not resent, still held through a session of its conversation that a repo or folder rule kept out",
    );
    expect(release.out).not.toMatch(/Its uploads resume|Not held/);
  });

  it("records no denial by a repo now at a session's folder other than the one it ran in", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    // Another repo at its path, which turns capture off, then lifts that.
    renameSync(join(project, ".git"), join(machine.dir, "first-git"));
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(project, ".seshi"));
    writeFileSync(join(project, ".seshi", "config.toml"), "capture = false\n");
    appendFileSync(file, TAIL);
    await hook();
    await daemon();
    expect(state().sessions[`claude-code:${SESSION}`]).not.toHaveProperty("denied");
    rmSync(join(project, ".seshi"), { recursive: true, force: true });
    const release = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(release.code, release.err).toBe(0);
    expect(release.out).toContain(`released ${project}: another repo at the same path now`);
  });

  it("releases a subagent whose own repo's rule still reads where it ran, which judges it", async () => {
    const tools = join(machine.dir, "tools");
    for (const folder of [project, tools]) {
      mkdirSync(join(folder, ".git"), { recursive: true });
      writeFileSync(join(folder, ".git", "HEAD"), "ref: refs/heads/main\n");
    }
    mkdirSync(join(tools, ".seshi"));
    writeFileSync(join(tools, ".seshi", "config.toml"), "capture = false\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    await daemon();
    const sub = join(machine.dir, "sub-1.jsonl");
    writeFileSync(sub, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(tools)}`));
    const id = "agent-sub-1";
    await hook("SubagentStop", { agent_id: id, agent_transcript_path: sub });
    await hook("Stop", { session_id: id, transcript_path: sub, cwd: tools });
    await daemon();
    expect(state().sessions[`claude-code:${id}`].denied).toHaveProperty(tools);
    // Its parent's folder goes, so it is held; tools is as it was.
    renameSync(join(project, ".git"), `${project}-git`);
    const release = await machine.seshi(["capture", "resend", "--session", id, "--release"]);
    expect(release.code, release.err).toBe(0);
    expect(release.out).not.toContain("not resent");
    const judged = async () =>
      (await machine.seshi(["capture", "status", "--session", id, "--json"])).out;
    expect(JSON.parse(await judged()).session).toMatchObject({ capture: false, level: "repo" });
    // Its repo lifts the rule: captured.
    rmSync(join(tools, ".seshi"), { recursive: true, force: true });
    appendFileSync(sub, TAIL);
    await daemon();
    expect(JSON.parse(await judged()).session).toMatchObject({ capture: true });
    expect(state().sessions[`claude-code:${id}`]).not.toHaveProperty("denied");
  });

  it("records no denial a [[capture.paths]] rule its folder still shows makes", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    const config = `server = "${server.url}"\nuser = "${OWNER}"\n`;
    machine.cliConfig(
      `${config}[[capture.paths]]\npath = ${JSON.stringify(project)}\ncapture = false\n`,
    );
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    await daemon();
    expect(state().sessions[`claude-code:${SESSION}`]).not.toHaveProperty("denied");
    // Released where the rule still names its folder: still kept out by it.
    renameSync(join(project, ".git"), join(machine.dir, "first-git"));
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    const release = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(release.code, release.err).toBe(0);
    await daemon();
    expect(await stored()).toBeNull();
    // Lifted: captured.
    machine.cliConfig(config);
    await daemon();
    expect(await stored()).not.toBeNull();
  });

  it("keeps a held, excluded subagent held when its parent is released", async () => {
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    const sub = join(machine.dir, "sub-1.jsonl");
    const tools = heldSubagent({
      path: sub,
      excluded: {
        at: new Date().toISOString(),
        message: "the org excludes acme/tools (capture.exclude)",
        entry: "acme/tools",
        from: "config",
      },
    });
    writeFileSync(sub, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(tools)}`));
    const release = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(release.out).toContain(
      "claude-code:sub-1: not resent, stays held, excluded (acme/tools)",
    );
    expect(state().sessions["claude-code:sub-1"].places[tools]).toBeDefined();
    const resend = await machine.seshi(["capture", "resend", "--session", "sub-1"]);
    expect(resend.code).toBe(6);
    expect(resend.out).toContain("not resent, stays excluded (acme/tools)");
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    expect(await stored("sub-1")).toBeNull();
  });

  it.each([
    ["a folder of its own", {}],
    ["none of its own", { places: undefined }],
  ])(
    "keeps a held, excluded parent held when its subagent, held on %s, is released",
    async (_, more) => {
      await excludedInRepo();
      rmSync(join(project, ".git"), { recursive: true, force: true });
      heldSubagent(more);
      const key = `claude-code:${SESSION}`;
      const status = await machine.seshi(["capture", "status", "--session", "sub-1"]);
      expect(status.out).toContain("a session above this one stays held there");
      expect(status.out).not.toContain("--release");
      const release = await machine.seshi(["capture", "resend", "--session", "sub-1", "--release"]);
      // Still held, whatever else was released.
      expect(release.code).toBe(6);
      expect(release.out).toContain(`${key}: not resent, stays held, excluded (acme/app)`);
      expect(release.out).toContain(
        "claude-code:sub-1: not resent, still held through an excluded session of its conversation",
      );
      expect(release.out).not.toMatch(/Its uploads resume|Not held/);
      expect(state().sessions[key].places[project]).toBeDefined();
      const resend = await machine.seshi(["capture", "resend", "--session", SESSION]);
      expect(resend.code).toBe(6);
      expect(resend.out).toContain("not resent, stays excluded (acme/app)");
      appendFileSync(file, TAIL);
      await hook();
      expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
      expect(await stored()).toBeNull();
      expect(state().sessions[key].excluded).toMatchObject({ entry: "acme/app" });
    },
  );

  it("releases a parent and its other subagents, an excluded one held through it keeping a copy", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    const key = `claude-code:${SESSION}`;
    const recorded = state().sessions[key].places[project];
    expect(recorded).toBeDefined();
    // sub-1, excluded, recorded nothing of its own; sub-2 recorded project as its parent did.
    const sub = join(machine.dir, "sub-1.jsonl");
    writeFileSync(sub, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    const s = state();
    const child = (id: string, more: Record<string, unknown>) => ({
      agent: "claude-code",
      session_id: id,
      first_seen: new Date().toISOString(),
      parent_session_id: SESSION,
      cwd: project,
      ...more,
    });
    s.sessions["claude-code:sub-1"] = child("sub-1", {
      path: sub,
      excluded: {
        at: new Date().toISOString(),
        message: "the org excludes acme/app (capture.exclude)",
        entry: "acme/app",
        from: "config",
      },
    });
    s.sessions["claude-code:sub-2"] = child("sub-2", { places: { [project]: recorded } });
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(s), { mode: 0o600 });
    // The worktree goes, and the parent goes on there.
    rmSync(join(project, ".git"), { recursive: true, force: true });
    appendFileSync(file, TAIL);
    const release = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(release.code, release.err).toBe(0);
    expect(release.out).toContain(`released ${project}:`);
    expect(release.out).toMatch(/released too, of its conversation: claude-code:sub-2\r?\n/);
    expect(release.out).toContain("Its uploads resume, judged by the rules where it is now.");
    expect(release.out).not.toContain("resending");
    expect(release.out).toContain("claude-code:sub-1: not resent, stays held, excluded (acme/app)");
    expect(release.out).not.toContain("still held");
    const after = state().sessions;
    expect(after[key].places).toBeUndefined();
    expect(after["claude-code:sub-2"].places).toBeUndefined();
    expect(after["claude-code:sub-1"].places).toEqual({ [project]: recorded });
    const resend = await machine.seshi(["capture", "resend", "--session", "sub-1"]);
    expect(resend.code).toBe(6);
    expect(resend.out).toContain("not resent, stays excluded (acme/app)");
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect(await stored("sub-1")).toBeNull();
    expect(state().sessions["claude-code:sub-1"].excluded).toMatchObject({ entry: "acme/app" });
  });

  it("releases a parent as usual when an excluded subagent is held by a folder of its own", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    const tools = heldSubagent({
      excluded: {
        at: new Date().toISOString(),
        message: "the org excludes acme/tools (capture.exclude)",
        entry: "acme/tools",
        from: "config",
      },
    });
    const own = state().sessions["claude-code:sub-1"].places;
    const recorded = state().sessions[`claude-code:${SESSION}`].places[project];
    rmSync(join(project, ".git"), { recursive: true, force: true });
    const release = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(release.code, release.err).toBe(0);
    expect(release.out).toContain(`released ${project}:`);
    expect(release.out).toContain("Its uploads resume, judged by the rules where it is now.");
    expect(release.out).not.toContain("resending");
    expect(release.out).toContain(
      "claude-code:sub-1: not resent, stays held, excluded (acme/tools)",
    );
    expect(release.out).not.toContain("still held");
    // Held by its own record, it keeps a copy of its parent's too.
    expect(Object.keys(own)).toEqual([tools]);
    expect(state().sessions[`claude-code:${SESSION}`].places).toBeUndefined();
    expect(state().sessions["claude-code:sub-1"].places).toEqual({
      ...own,
      [project]: recorded,
    });
  });

  it("keeps an excluded subagent out while its parent's repo is gone, though its own is back", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    // sub-1, excluded, ran in tools, a repo of its own, recorded as it reads.
    const tools = join(machine.dir, "tools");
    mkdirSync(join(tools, ".git"), { recursive: true });
    writeFileSync(join(tools, ".git", "HEAD"), "ref: refs/heads/main\n");
    const sub = join(machine.dir, "sub-1.jsonl");
    writeFileSync(sub, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(tools)}`));
    heldSubagent({
      path: sub,
      places: placeKeys([[tools, placeOf(tools)]]),
      excluded: {
        at: new Date().toISOString(),
        message: "the org excludes acme/tools (capture.exclude)",
        entry: "acme/tools",
        from: "config",
      },
    });
    // Both repos go, and the parent is released.
    renameSync(join(tools, ".git"), join(machine.dir, "tools-git"));
    rmSync(join(project, ".git"), { recursive: true, force: true });
    const release = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(release.code, release.err).toBe(0);
    expect(release.out).toContain(
      "claude-code:sub-1: not resent, stays held, excluded (acme/tools)",
    );
    // Its own repo comes back; its parent's doesn't.
    renameSync(join(machine.dir, "tools-git"), join(tools, ".git"));
    const resend = await machine.seshi(["capture", "resend", "--session", "sub-1"]);
    expect(resend.code).toBe(6);
    expect(resend.out).toContain(
      `not resent, stays excluded (acme/tools): ${project} is gone or no longer in the repo seshi first saw it in`,
    );
    await daemon();
    expect(await stored("sub-1")).toBeNull();
    expect(state().sessions["claude-code:sub-1"].excluded).toMatchObject({ entry: "acme/tools" });
  });

  it("drops the exclusion of a session named while its folder is still in its repo, and judges it again", async () => {
    await excludedInRepo();
    const key = `claude-code:${SESSION}`;
    // The entry still names it: kept out again.
    const again = await machine.seshi(["capture", "resend", "--session", SESSION, "--json"]);
    expect(JSON.parse(again.out)).toEqual({ resending: [key], skipped: [] });
    expect(state().sessions[key].excluded).toBeUndefined();
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    expect(state().sessions[key].excluded).toMatchObject({ entry: "acme/app" });
    // The entry goes: asked for by name, it goes up.
    machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n`);
    const sent = await machine.seshi(["capture", "resend", "--session", SESSION, "--json"]);
    expect(JSON.parse(sent.out)).toEqual({ resending: [key], skipped: [] });
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect((await stored())?.status).toBe("stored");
  });

  it("spools nothing while capture is off, and holds a session captured before once its repo goes", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect((await machine.seshi(["capture", "off"])).code).toBe(0);
    appendFileSync(file, TAIL);
    await hook();
    expect(spooled()).toBe(0);
    rmSync(join(project, ".git"), { recursive: true, force: true });
    expect((await machine.seshi(["capture", "on"])).code).toBe(0);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    const held = await machine.seshi(["capture", "status", "--session", SESSION]);
    expect(held.out).toContain("is gone or no longer in the repo seshi first saw it in");
  });

  it("releases a subagent held on a folder of its own when its parent is named, resending neither", async () => {
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    // A subagent recorded in tools, then a repo other than the one recorded is there.
    const tools = join(machine.dir, "tools");
    mkdirSync(join(tools, ".git"), { recursive: true });
    writeFileSync(join(tools, ".git", "HEAD"), "ref: refs/heads/main\n");
    const s = state();
    s.sessions["claude-code:sub-1"] = {
      agent: "claude-code",
      session_id: "sub-1",
      first_seen: new Date().toISOString(),
      parent_session_id: SESSION,
      places: { [tools]: JSON.stringify(["/elsewhere/tools", "1:1", [], null]) },
    };
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(s), { mode: 0o600 });
    const run = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(`released ${tools}: was in /elsewhere/tools, now in`);
    expect(run.out).toContain("released too, of its conversation: claude-code:sub-1");
    expect(run.out).not.toContain("resending");
    expect(state().sessions[`claude-code:${SESSION}`].rebuild).toBeUndefined();
    const json = await machine.seshi([
      "capture",
      "resend",
      "--session",
      SESSION,
      "--release",
      "--json",
    ]);
    expect(JSON.parse(json.out)).toMatchObject({ released: [], also_released: [] });
  });

  it("resends no parent whose own record of a folder still holds when its subagent's did not", async () => {
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    const s = state();
    expect(s.sessions[`claude-code:${SESSION}`].places?.[project]).toBeDefined();
    s.sessions["claude-code:sub-1"] = {
      agent: "claude-code",
      session_id: "sub-1",
      first_seen: new Date().toISOString(),
      parent_session_id: SESSION,
      places: { [project]: JSON.stringify(["/elsewhere/app", "1:1", [], null]) },
    };
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(s), { mode: 0o600 });
    const run = await machine.seshi(["capture", "resend", "--session", SESSION, "--release"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(`released ${project}: was in /elsewhere/app, now in`);
    expect(run.out).not.toContain("resending");
    expect(state().sessions[`claude-code:${SESSION}`].rebuild).toBeUndefined();
  });

  it("takes --release only with resend --session", async () => {
    const run = await machine.seshi(["capture", "resend", "--all", "--release"]);
    expect(run.code).toBe(2);
    expect(run.err).toContain("--release goes only with resend --session");
  });

  it("holds a session a hook skipped in another repo when a manual upload runs before the uploader", async () => {
    // proj is a repo whose config turns capture off; the session runs in proj/sub.
    const proj = join(machine.dir, "proj");
    const sub = join(proj, "sub");
    mkdirSync(join(proj, ".git"), { recursive: true });
    writeFileSync(join(proj, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(proj, ".seshi"));
    writeFileSync(join(proj, ".seshi", "config.toml"), "capture = false\n");
    mkdirSync(sub);
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(sub)}`));
    expect((await hook("Stop", { cwd: sub })).code).toBe(0);
    // No uploader has run: the hook's record of the repo waits in the spool.
    expect(spooled()).toBe(1);
    // proj/sub becomes a repo of its own, which captures.
    rmSync(join(proj, ".git"), { recursive: true, force: true });
    rmSync(join(proj, ".seshi"), { recursive: true, force: true });
    mkdirSync(join(sub, ".git"));
    writeFileSync(join(sub, ".git", "HEAD"), "ref: refs/heads/main\n");
    const run = await machine.seshi(["upload", file, "--json"]);
    expect(run.code, run.err).toBe(0);
    expect(await stored()).toBeNull();
    // Still recorded in proj's repo, as the hook found it.
    expect(state().sessions[`claude-code:${SESSION}`].places[sub]).toContain(
      JSON.stringify(realpathSync(proj)),
    );
  });

  it("remembers a private manual backfill skipped by the global setting", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nenabled = false\n`);
    const first = await machine.seshi(["upload", file, "--private", "--json"]);
    expect(first.code, first.err).toBe(0);
    expect(state().sessions[`claude-code:${SESSION}`]).toMatchObject({
      places: { [project]: expect.any(String) },
      backfill_skipped: expect.any(String),
      visibility: "owner",
    });
    machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n`);
    await daemon();
    expect(await stored()).toBeNull();
    const next = await machine.seshi(["upload", file, "--json"]);
    expect(next.code, next.err).toBe(0);
    expect(await stored()).toMatchObject({ visibility: "owner" });
  });

  it("leaves a session its repo skipped to a later run, owner-only as asked, once the repo allows it", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(project, ".seshi"));
    writeFileSync(join(project, ".seshi", "config.toml"), "capture = false\n");
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    const first = await machine.seshi(["upload", file, "--private", "--json"]);
    expect(JSON.parse(first.out).sessions).toEqual([
      expect.objectContaining({ result: "skipped" }),
    ]);
    expect(state().sessions[`claude-code:${SESSION}`]).toMatchObject({
      backfill_skipped: expect.any(String),
      visibility: "owner",
    });
    // The repo turns capture on: the uploader does not send the old backfill by itself.
    rmSync(join(project, ".seshi"), { recursive: true, force: true });
    await daemon();
    expect(await stored()).toBeNull();
    // A later run picks it, and it goes owner-only, as the first run was asked.
    const again = await machine.seshi(["upload", file, "--json"]);
    expect(JSON.parse(again.out).sessions).toEqual([
      expect.objectContaining({ result: "uploaded" }),
    ]);
    expect(await stored()).toMatchObject({ status: "stored", visibility: "owner" });
  });

  it("keeps a session out for good when the exclude list skipped its repo, whatever the list says later", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(project, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:acme/app.git\n',
    );
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nexclude = ["acme/app"]\n`,
    );
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await machine.seshi(["upload", file, "--json"]);
    expect(state().sessions[`claude-code:${SESSION}`].excluded).toMatchObject({
      entry: "acme/app",
    });
    machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n`);
    await machine.seshi(["upload", file, "--json"]);
    await daemon();
    expect(await stored()).toBeNull();
  });

  it("keeps out for good a session the exclude list skipped where only the org's repos are captured", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(project, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:acme/app.git\n',
    );
    const config = (exclude: string) =>
      machine.cliConfig(
        `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nremotes = ["github.com/acme"]\n${exclude}`,
      );
    config('exclude = ["acme/app"]\n');
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await machine.seshi(["upload", file, "--json"]);
    expect(state().sessions[`claude-code:${SESSION}`].excluded).toMatchObject({
      entry: "acme/app",
    });
    config("");
    await machine.seshi(["upload", file, "--json"]);
    await daemon();
    expect(await stored()).toBeNull();
  });

  it("sends a session a backfill kept out by its repo once asked for by name", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(project, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:acme/app.git\n',
    );
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nexclude = ["acme/app"]\n`,
    );
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    await machine.seshi(["upload", file, "--json"]);
    machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n`);
    const resend = await machine.seshi(["capture", "resend", "--session", SESSION]);
    expect(resend.code, resend.err).toBe(0);
    await daemon();
    expect((await stored())?.status).toBe("stored");
  });

  it("records a session a rule on its folder skips while that folder is in a repo", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[[capture.paths]]\npath = ${JSON.stringify(project)}\ncapture = false\n`,
    );
    writeFileSync(file, HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`));
    const run = await machine.seshi(["upload", file, "--json"]);
    expect(JSON.parse(run.out).sessions).toEqual([expect.objectContaining({ result: "skipped" })]);
    expect(state().sessions[`claude-code:${SESSION}`]).toMatchObject({
      backfill_skipped: expect.any(String),
      places: { [project]: expect.any(String) },
    });
  });
  it("keeps out for good a session it knew when the exclude list skips it", async () => {
    const first = await machine.seshi(["upload", file, "--json"]);
    expect(first.code, first.err).toBe(0);
    expect((await stored())?.status).toBe("stored");
    appendFileSync(file, TAIL);
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nexclude = ["/repo"]\n`,
    );
    await machine.seshi(["upload", file, "--json"]);
    expect(state().sessions[`claude-code:${SESSION}`].excluded).toMatchObject({ entry: "/repo" });
  });

  it("backfills on purpose with --since, and skips what is not a transcript", async () => {
    const other = join(machine.dir, "notes.json");
    writeFileSync(other, "{}");
    const skipped = await machine.seshi(["upload", other]);
    expect(skipped.code).toBe(0);
    expect(skipped.out).toContain("skipped");
    const backfill = await machine.seshi(["upload", "--since", "3650d", "--agent", "claude-code"]);
    expect(backfill.code, backfill.err).toBe(0);
    expect(backfill.out).toContain("uploaded");
    // B1.3's state word on the success line.
    expect(backfill.out).toContain("Collected 1 session");
    expect((await stored())?.status).toBe("stored");
    expect((await machine.seshi(["upload"])).code).toBe(2);
    expect((await machine.seshi(["upload", "--since", "lots"])).code).toBe(2);
    expect((await machine.seshi(["upload", "--since", "7d", "--all"])).code).toBe(2);
  });

  it("takes a time for --since too: the sessions that started at or after it", async () => {
    const count = async (since: string) =>
      JSON.parse((await machine.seshi(["upload", "--since", since, "--dry-run", "--json"])).out)
        .preview.sessions;
    // The fixture's session started on 2026-09-01.
    expect(await count("2026-08-31T00:00:00Z")).toBe(1);
    expect(await count("2026-09-02")).toBe(0);
    expect((await machine.seshi(["upload", "--since", "soon"])).code).toBe(2);
    // Not July 2001, nor a day in June.
    expect((await machine.seshi(["upload", "--since", "7"])).code).toBe(2);
    expect((await machine.seshi(["upload", "--since", "2026-11-01junk"])).code).toBe(2);
  });

  it("sends only the sessions in a folder with --in, and lists no others", async () => {
    const elsewhere = "4b2e3d4c-5b6a-4789-9abc-def012345678";
    writeFileSync(
      join(file, "..", `${elsewhere}.jsonl`),
      HEAD.replaceAll('"cwd":"/repo/app"', '"cwd":"/elsewhere/tool"'),
    );
    // Only by its text is this one under /repo: it is /other.
    const climbed = "5b2e3d4c-5b6a-4789-9abc-def012345678";
    writeFileSync(
      join(file, "..", `${climbed}.jsonl`),
      HEAD.replaceAll('"cwd":"/repo/app"', '"cwd":"/repo/app/../../other"'),
    );
    // This one's transcript starts in /elsewhere/tool, then works in /repo/app.
    const moved = "6b2e3d4c-5b6a-4789-9abc-def012345678";
    writeFileSync(
      join(file, "..", `${moved}.jsonl`),
      HEAD.replace('"cwd":"/repo/app"', '"cwd":"/elsewhere/tool"'),
    );
    const run = await machine.seshi(["upload", "--since", "3650d", "--in", "/repo", "--json"]);
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out).sessions.map((s: { key: string }) => s.key)).toEqual([
      `claude-code:${SESSION}`,
    ]);
    expect(await stored()).toMatchObject({ status: "stored" });
    expect(state().sessions[`claude-code:${SESSION}`]?.upload_folders).toBeUndefined();
    expect(await stored(elsewhere)).toBeNull();
    expect(await stored(climbed)).toBeNull();
    expect(await stored(moved)).toBeNull();
    // Whole folder names only.
    const partial = await machine.seshi(["upload", "--since", "3650d", "--in", "/rep", "--json"]);
    expect(JSON.parse(partial.out).sessions).toEqual([]);
    // Where `..` after a folder name leads depends on links its text can't show.
    const climbing = ["upload", "--since", "3650d", "--in", "/repo/app/../lib"];
    expect((await machine.seshi(climbing)).code).toBe(2);
    // Joined to its option, as the GitHub Action passes it, a folder may start with `-`.
    const dashed = await machine.seshi(["upload", "--since=3650d", "--in=-repo", "--json"]);
    expect(dashed.code, dashed.err).toBe(0);
    expect(JSON.parse(dashed.out).sessions).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "retains --in across a held uploader lock and retries outside the foreground command",
    async () => {
      const paths = capturePaths({
        home: machine.dir,
        env: machine.env,
        platform: process.platform,
      });
      const lock = acquireUploaderLock(paths);
      if (!lock) throw new Error("test uploader lock unavailable");
      const cwd = join(project, "src");
      const outside = join(machine.dir, "outside");
      mkdirSync(outside);
      writeFileSync(file, HEAD.replaceAll('"/repo/app"', JSON.stringify(cwd)));
      const run = machine.seshi(["upload", file, "--in", project, "--json"]);
      try {
        await vi.waitFor(() =>
          expect(state().sessions[`claude-code:${SESSION}`]?.upload_folders).toContain(project),
        );
        symlinkSync(outside, cwd);
      } finally {
        lock.release();
      }
      await daemon();
      expect(JSON.parse((await run).out).sessions[0].reason).toContain("held by upload --in");
      const resend = await machine.seshi(["capture", "resend", "--session", SESSION]);
      expect(resend.code).toBe(6);
      expect(resend.out).toContain("pending upload --in");
      expect(state().sessions[`claude-code:${SESSION}`]?.rebuild).toBeUndefined();
      expect((await daemon()).summary).toMatchObject({ uploaded: 0, queued: 0 });
      expect(await stored()).toBeNull();
    },
  );

  it.skipIf(process.platform === "win32")(
    "scopes a known session --in frees from a hold, so the background uploader keeps to --in",
    async () => {
      const paths = capturePaths({
        home: machine.dir,
        env: machine.env,
        platform: process.platform,
      });
      const cwd = join(project, "src");
      const outside = join(machine.dir, "outside");
      mkdirSync(outside);
      writeFileSync(file, HEAD.replaceAll('"/repo/app"', JSON.stringify(cwd)));
      const key = `claude-code:${SESSION}`;
      // Known already (a hook saw it), and held: nothing sends it until --in lifts that.
      await updateState(paths, (st) => {
        st.sessions[key] = {
          agent: "claude-code",
          session_id: SESSION,
          path: file,
          held_at_size: statSync(file).size,
          first_seen: new Date().toISOString(),
        };
      });
      const lock = acquireUploaderLock(paths);
      if (!lock) throw new Error("test uploader lock unavailable");
      const run = machine.seshi(["upload", file, "--in", project, "--json"]);
      try {
        await vi.waitFor(() => expect(state().sessions[key]?.upload_folders).toContain(project));
        expect(state().sessions[key]?.held_at_size).toBeUndefined();
        symlinkSync(outside, cwd);
      } finally {
        lock.release();
      }
      await daemon();
      await run;
      await daemon();
      expect(await stored()).toBeNull();
    },
  );

  /** A subagent of the fixture's session, in /repo/app as it is. */
  const subagent = () => {
    const sub = join(file.replace(/\.jsonl$/, ""), "subagents", "agent-abc.jsonl");
    mkdirSync(join(sub, ".."), { recursive: true });
    writeFileSync(sub, HEAD.replaceAll('"sessionId":"sess1"', `"sessionId":"${SESSION}"`));
    return sub;
  };

  it("leaves an in-folder subagent out when the parent worked elsewhere", async () => {
    const sub = subagent();
    writeFileSync(file, HEAD.replaceAll('"/repo/app"', '"/outside"'));
    const run = await machine.seshi(["upload", sub, "--in", "/repo", "--json"]);
    expect(JSON.parse(run.out).sessions).toMatchObject([
      { result: "skipped", reason: "a parent session worked outside the --in folder" },
    ]);
    expect(await stored("agent-abc")).toBeNull();
  });

  it("says --in leaves an in-folder subagent out because its parent is not known", async () => {
    const sub = subagent();
    unlinkSync(file);
    const run = await machine.seshi(["upload", sub, "--in", "/repo", "--json"]);
    expect(JSON.parse(run.out).sessions).toMatchObject([
      { result: "skipped", reason: "its parent session is not known, which --in needs" },
    ]);
    expect(await stored("agent-abc")).toBeNull();
  });

  it("says so when --in leaves out a transcript named on the command line", async () => {
    const elsewhere = "4b2e3d4c-5b6a-4789-9abc-def012345678";
    const other = join(file, "..", `${elsewhere}.jsonl`);
    writeFileSync(other, HEAD.replaceAll('"cwd":"/repo/app"', '"cwd":"/elsewhere/tool"'));
    const run = await machine.seshi(["upload", other, file, "--in", "/repo", "--json"]);
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out).sessions).toEqual([
      {
        path: other,
        key: `claude-code:${elsewhere}`,
        result: "skipped",
        reason: "not only in the --in folder",
      },
      { path: file, key: `claude-code:${SESSION}`, result: "uploaded" },
    ]);
    expect(await stored(elsewhere)).toBeNull();
  });

  it("leaves out with --in a Grok Build session, which names no folder", async () => {
    const name = project.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const dir = join(machine.dir, ".cursor", "projects", name, "agent-transcripts");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "c-1.jsonl"), '{"role":"user","message":{"content":"hi"}}\n');
    const run = await machine.seshi([
      "upload",
      "--since",
      "3650d",
      "--in",
      project,
      "--dry-run",
      "--json",
    ]);
    expect(run.code, run.err).toBe(0);
    const doc = JSON.parse(run.out);
    expect(doc.preview.sessions).toBe(0);
    expect(doc.sessions).toEqual([]);
  });

  it("judges with --in by what hooks queued too, as in CI, where no uploader takes it in first", async () => {
    // A Grok Build session: its transcript names no folder, its queued hook does.
    const name = project.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const dir = join(machine.dir, ".cursor", "projects", name, "agent-transcripts");
    mkdirSync(dir, { recursive: true });
    const grok = join(dir, "c-1.jsonl");
    const line = (role: string, text: string) =>
      `${JSON.stringify({ role, message: { content: [{ type: "text", text }] } })}\n`;
    writeFileSync(
      grok,
      line("user", "<user_query>\nExplain the auth flow\n</user_query>") +
        line("assistant", `The auth flow: ${"details ".repeat(400)}`),
    );
    const stop = await machine.seshi(["hook", "cursor", "stop"], {
      stdin: JSON.stringify({
        conversation_id: "c-1",
        workspace_roots: [project],
        transcript_path: grok,
      }),
    });
    expect(stop.code, stop.err).toBe(0);
    // The fixture's Claude Code session: its transcript is in /repo/app, its queued hook in
    // `project` too.
    expect((await hook()).code).toBe(0);
    expect(spooled()).toBe(2);
    const keys = async (folder: string) => {
      const run = await machine.seshi(["upload", "--since", "3650d", "--in", folder, "--json"]);
      expect(run.code, run.err).toBe(0);
      return JSON.parse(run.out).sessions.map((s: { key: string }) => s.key);
    };
    // Its hook saw it in `project` as well, so it isn't only in /repo.
    expect(await keys("/repo")).toEqual([]);
    expect(await stored()).toBeNull();
    const dry = ["upload", "--since", "3650d", "--in", project, "--dry-run", "--json"];
    expect(JSON.parse((await machine.seshi(dry)).out).preview.sessions).toBe(1);
    expect(await keys(project)).toEqual(["cursor:c-1"]);
    expect(await getSession(server.instance.store, OWNER, "cursor", "c-1")).toMatchObject({
      status: "stored",
    });
  });

  it("backfills every past session with --all, however old", async () => {
    const old = "3a2e3d4c-5b6a-4789-9abc-def012345678";
    const oldFile = join(file, "..", `${old}.jsonl`);
    // Started twenty years before the fixture: past any date range a person would type.
    writeFileSync(oldFile, HEAD.replaceAll('"2026-', '"2006-'));
    const past = new Date("2006-09-01T00:00:00Z");
    utimesSync(oldFile, past, past);
    const ranged = JSON.parse(
      (await machine.seshi(["upload", "--since", "3650d", "--dry-run", "--json"])).out,
    );
    expect(ranged.preview.sessions).toBe(1);
    const preview = JSON.parse(
      (await machine.seshi(["upload", "--all", "--dry-run", "--json"])).out,
    );
    expect(preview.preview).toMatchObject({ sessions: 2, over_limit: 0 });
    const run = await machine.seshi(["upload", "--all", "--agent", "claude-code", "--private"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Collected 2 sessions");
    expect(await stored(old)).toMatchObject({ status: "stored", visibility: "owner" });
    expect(await stored()).toMatchObject({ status: "stored", visibility: "owner" });
  });

  it("previews a backfill with --dry-run, sending and recording nothing", async () => {
    const run = await machine.seshi(["upload", "--since", "3650d", "--dry-run", "--json"]);
    expect(run.code, run.err).toBe(0);
    const doc = JSON.parse(run.out);
    expect(doc.dry_run).toBe(true);
    expect(doc.preview).toMatchObject({
      sessions: 1,
      over_limit: 0,
      already_stored: 0,
      agents: { "claude-code": 1 },
    });
    expect(doc.preview.repos).toHaveLength(1);
    expect(doc.preview.from).toBeDefined();
    expect(existsSync(join(stateDir(), "state.json"))).toBe(false);
    expect(await stored()).toBeNull();
    const text = await machine.seshi(["upload", "--since", "3650d", "--dry-run"]);
    expect(text.out).toContain("Would send 1 session");
  });

  it("stores a backfill owner-only with --private, newest first up to --limit", async () => {
    const older = "2a2e3d4c-5b6a-4789-9abc-def012345678";
    const olderFile = join(file, "..", `${older}.jsonl`);
    writeFileSync(olderFile, HEAD);
    const past = new Date(Date.now() - 3 * 86_400_000);
    utimesSync(olderFile, past, past);
    const preview = JSON.parse(
      (await machine.seshi(["upload", "--since", "3650d", "--limit", "1", "--dry-run", "--json"]))
        .out,
    );
    expect(preview.preview).toMatchObject({ sessions: 1, over_limit: 1 });
    const run = await machine.seshi(["upload", "--since", "3650d", "--limit", "1", "--private"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Left out 1 less recently active");
    expect(await stored()).toMatchObject({ status: "stored", visibility: "owner" });
    expect(await stored(older)).toBeNull();
    expect(state().sessions[`claude-code:${SESSION}`].visibility).toBe("owner");
    // A plain upload leaves the server's default.
    const plain = await machine.seshi(["upload", olderFile]);
    expect(plain.code, plain.err).toBe(0);
    expect((await stored(older))?.visibility).toBe("org");
    expect((await machine.seshi(["upload", "--since", "1d", "--limit", "0"])).code).toBe(2);
  });

  /** A Codex rollout started in `project`, `ageDays` old, that turns to `moved` when given. */
  const rollout = (id: string, o: { ageDays?: number; moved?: string; parent?: string } = {}) => {
    const when = new Date(Date.now() - (o.ageDays ?? 0) * 86_400_000);
    const at = when.toISOString();
    const turn = (cwd: string, text: string) => [
      { type: "turn_context", payload: { cwd, model: "gpt-9-codex" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: `${text}: ${"look at the date helpers. ".repeat(12)}` },
          ],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Done, they handle leap years now. ".repeat(12) }],
        },
      },
    ];
    const rows = [
      {
        type: "session_meta",
        payload: {
          id,
          timestamp: at,
          cwd: project,
          ...(o.parent ? { forked_from_id: o.parent } : {}),
        },
      },
      ...turn(project, "First"),
      ...(o.moved ? turn(o.moved, "Second") : []),
    ];
    const day = at.slice(0, 10).replaceAll("-", "/");
    const log = join(
      machine.dir,
      ".codex",
      "sessions",
      day,
      `rollout-${at.slice(0, 10)}T10-00-00-${id}.jsonl`,
    );
    mkdirSync(join(log, ".."), { recursive: true });
    writeFileSync(
      log,
      rows.map((row) => `${JSON.stringify({ timestamp: at, ...row })}\n`).join(""),
    );
    utimesSync(log, when, when);
    return log;
  };
  const codexBackfill = async (...extra: string[]) => {
    const run = await machine.seshi(["upload", "--agent", "codex", ...extra]);
    expect(run.code, run.err).toBe(0);
    return run;
  };
  const preview = async (...extra: string[]) =>
    JSON.parse((await codexBackfill(...extra, "--dry-run", "--json")).out).preview;
  const config = (rules: string) =>
    machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n${rules}`);

  it("gives no --limit slot to a session whose rollout moved into an excluded folder", async () => {
    config(`[capture]\nexclude = ["~/code/private"]\n`);
    rollout("01a0ff74-0000-7ad0-83ee-0000000000a1", {
      moved: join(machine.dir, "code", "private"),
    });
    rollout("01a0ff74-0000-7ad0-83ee-0000000000a2", { ageDays: 1 });
    expect(await preview("--since", "3650d", "--limit", "1")).toMatchObject({
      sessions: 1,
      over_limit: 0,
    });
  });

  it("judges a session by the folder its rollout moved to, and keeps it for the next backfill", async () => {
    config(
      `[capture]\nenabled = false\n\n[[capture.paths]]\npath = "~/code/optin"\ncapture = true\n`,
    );
    const optin = join(machine.dir, "code", "optin");
    const id = "01a0ff74-0000-7ad0-83ee-0000000000b1";
    const log = rollout(id, { moved: optin });
    expect(await preview("--since", "3650d")).toMatchObject({ sessions: 1 });
    expect((await codexBackfill("--since", "3650d")).out).toContain("uploaded");
    expect(state().sessions[`codex:${id}`]).toMatchObject({ cwd: optin });
    // More of it later: the next backfill still judges it in the opted-in folder and sends it.
    appendFileSync(
      log,
      `${JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Third" }] } })}\n`,
    );
    expect((await codexBackfill("--since", "3650d")).out).toContain("uploaded");
    expect(state().sessions[`codex:${id}`]).toMatchObject({ cwd: optin });
  });

  it("gives no --limit slot to a fork whose parent, outside --since, moved into an excluded folder", async () => {
    config(`[capture]\nexclude = ["~/code/private"]\n`);
    const parent = "01a0ff74-0000-7ad0-83ee-0000000000c0";
    rollout(parent, { ageDays: 90, moved: join(machine.dir, "code", "private") });
    rollout("01a0ff74-0000-7ad0-83ee-0000000000c1", { parent });
    rollout("01a0ff74-0000-7ad0-83ee-0000000000c2", { ageDays: 1 });
    expect(await preview("--since", "30d", "--limit", "1")).toMatchObject({
      sessions: 1,
      over_limit: 0,
    });
  });

  /** A Copilot CLI session log started in `project`, that moves to `moved` when given. */
  const copilotLog = (id: string, moved?: string) => {
    const at = new Date().toISOString();
    let n = 0;
    const event = (type: string, data: object) =>
      `${JSON.stringify({ type, data, id: `e${++n}`, timestamp: at, parentId: null })}\n`;
    const turn = (text: string) =>
      event("user.message", { content: `${text}: ${"look at the date helpers. ".repeat(12)}` }) +
      event("assistant.message", {
        messageId: `a${n}`,
        content: "Done, they handle leap years now. ".repeat(12),
        toolRequests: [],
      });
    const log = join(machine.dir, ".copilot", "session-state", id, "events.jsonl");
    mkdirSync(join(log, ".."), { recursive: true });
    writeFileSync(
      log,
      event("session.start", { sessionId: id, startTime: at, context: { cwd: project } }) +
        turn("First") +
        (moved ? event("session.context_changed", { cwd: moved }) + turn("Second") : ""),
    );
    return log;
  };

  it("judges a Copilot session by the folder it moved to, not only where it started", async () => {
    config(`[capture]\nexclude = ["~/code/private"]\n`);
    const moved = "3c1d9e2f-0000-4a5b-8c6d-0000000000d1";
    copilotLog(moved, join(machine.dir, "code", "private"));
    copilotLog("3c1d9e2f-0000-4a5b-8c6d-0000000000d2");
    const upload = (...extra: string[]) =>
      machine.seshi(["upload", "--agent", "copilot-cli", "--since", "3650d", ...extra]);
    const dry = await upload("--dry-run", "--json");
    expect(dry.code, dry.err).toBe(0);
    expect(JSON.parse(dry.out).preview).toMatchObject({ sessions: 1 });
    const run = await upload("--json");
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out).sessions).toContainEqual(
      expect.objectContaining({ key: `copilot-cli:${moved}`, result: "skipped" }),
    );
    expect(await stored(moved)).toBeNull();
  });

  it("captures a Droid session and its subagent through Droid's hooks, the subagent linked", async () => {
    const main = "601ab5bf-c2ff-4805-8f1d-a33c1b66bc28";
    const sub = "4e61eb71-a405-4b43-b323-e13e3866a53e";
    const folder = join(machine.dir, ".factory", "sessions", project.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(folder, { recursive: true });
    const log = (id: string, fixture: string) => {
      const path = join(folder, `${id}.jsonl`);
      writeFileSync(path, transcript(fixture).replaceAll("/repo/calc", project));
      return path;
    };
    const mainLog = log(main, "droid-session.droid.jsonl");
    const subLog = log(sub, "droid-subagent.droid.jsonl");
    const droid = (event: string, payload: Record<string, unknown>) =>
      machine.seshi(["hook", "droid", event], {
        stdin: JSON.stringify({ cwd: project, hook_event_name: event, ...payload }),
      });
    // As Droid 1.29 ran them: the subagent's turn ends in its own session, then both end.
    for (const [event, payload] of [
      ["SubagentStop", { session_id: sub, transcript_path: subLog, calling_session_id: main }],
      ["SessionEnd", { session_id: sub, transcript_path: subLog }],
      ["Stop", { session_id: main, transcript_path: mainLog }],
      ["SessionEnd", { session_id: main, transcript_path: mainLog }],
    ] as const) {
      const run = await droid(event, payload);
      expect(run.code, run.err).toBe(0);
    }
    expect((await daemon()).summary).toMatchObject({ uploaded: 2 });
    const storedDroid = (id: string) => getSession(server.instance.store, OWNER, "droid", id);
    expect(await storedDroid(main)).toMatchObject({ status: "stored", project: "app" });
    expect(await storedDroid(sub)).toMatchObject({ status: "stored", parent_session_id: main });
  });

  /** Oh My Pi's recorded session, with `id` and the header's `more`; without its title line, a
   * pi session's. */
  const ompLog = (id: string, more: Record<string, unknown> = {}, titled = true) => {
    const [title = "", header = "", ...rest] = transcript("omp-read.omp.jsonl")
      .replaceAll("/repo/app", project)
      .trim()
      .split("\n");
    const session = JSON.stringify({ ...JSON.parse(header), id, ...more });
    return `${[...(titled ? [title] : []), session, ...rest].join("\n")}\n`;
  };

  /** An Oh My Pi session, started now, with a subagent and the subagent's own: each subagent's
   * file named for its agent, in a folder beside its parent's. */
  const nestedOmp = () => {
    const [root, child, grandchild] = ["f0", "f1", "f2"].map(
      (n) => `01a27b72-0000-7000-8000-0000000000${n}`,
    ) as [string, string, string];
    const folder = join(machine.dir, ".omp", "agent", "sessions", "-code-app");
    const rootLog = join(folder, `2026-12-15T20-43-50-950Z_${root}.jsonl`);
    const childLog = join(rootLog.slice(0, -".jsonl".length), "explore.jsonl");
    const grandchildLog = join(childLog.slice(0, -".jsonl".length), "deeper.jsonl");
    mkdirSync(dirname(grandchildLog), { recursive: true });
    const timestamp = new Date().toISOString();
    writeFileSync(rootLog, ompLog(root, { timestamp }));
    writeFileSync(childLog, ompLog(child, { timestamp, parentSession: rootLog }));
    writeFileSync(grandchildLog, ompLog(grandchild, { timestamp, parentSession: childLog }));
    return { ids: [root, child, grandchild], rootLog };
  };
  const storedOmp = (id: string) => getSession(server.instance.store, OWNER, "omp", id);

  it("keeps an Oh My Pi session's subagents, and theirs, off with the session", async () => {
    mkdirSync(join(machine.dir, ".omp", "agent"), { recursive: true });
    expect((await machine.seshi(["capture", "install", "omp"])).code).toBe(0);
    const { ids, rootLog } = nestedOmp();
    const off = await machine.seshi(["hook", "omp", "Command"], {
      stdin: JSON.stringify({
        session_id: ids[0],
        transcript_path: rootLog,
        cwd: project,
        prompt: "/session-capture off",
      }),
    });
    expect(off.code, off.err).toBe(0);
    // The uploader's sweep finds the subagents, which no hook handed over.
    expect((await daemon()).summary).toMatchObject({ uploaded: 0, failed: 0 });
    for (const id of ids) expect(await storedOmp(id)).toBeNull();
  });

  it("keeps an Oh My Pi session's subagents, and theirs, stopped with the session a pause stopped", async () => {
    const { ids, rootLog } = nestedOmp();
    await machine.seshi(["capture", "pause"]);
    await machine.seshi(["upload", rootLog, "--json"]);
    await machine.seshi(["capture", "resume"]);
    const run = await machine.seshi(["upload", "--since", "3650d", "--json"]);
    expect(run.code, run.err).toBe(0);
    const results = JSON.parse(run.out).sessions as { key: string; result: string }[];
    const omps = results.filter((r) => r.key.startsWith("omp:"));
    expect(omps.sort((a, b) => a.key.localeCompare(b.key))).toEqual(
      ids.map((id) =>
        expect.objectContaining({
          key: `omp:${id}`,
          result: "skipped",
          reason: expect.stringContaining("pause"),
        }),
      ),
    );
    for (const id of ids) expect(await storedOmp(id)).toBeNull();
  });

  it("files the sessions Oh My Pi writes in pi's folder, through pi's extension, as pi's, a fork linked", async () => {
    // Oh My Pi pointed at pi's folder (PI_CODING_AGENT_DIR) writes its files there, title line
    // and all, and runs pi's extension.
    const folder = join(machine.dir, ".pi", "agent", "sessions", "--code-app--");
    mkdirSync(folder, { recursive: true });
    const parent = "01a27b72-0000-7000-8000-0000000000a1";
    const fork = "01a27b72-0000-7000-8000-0000000000a2";
    const parentLog = join(folder, `2026-12-15T20-43-50-950Z_${parent}.jsonl`);
    const forkLog = join(folder, `2026-12-15T20-44-10-000Z_${fork}.jsonl`);
    writeFileSync(parentLog, ompLog(parent));
    writeFileSync(forkLog, ompLog(fork, { parentSession: parentLog }));
    for (const [id, path, more] of [
      [parent, parentLog, {}],
      [fork, forkLog, { parent_session: parentLog }],
    ] as const) {
      const run = await machine.seshi(["hook", "pi", "Stop"], {
        stdin: JSON.stringify({ session_id: id, transcript_path: path, cwd: project, ...more }),
      });
      expect(run.code, run.err).toBe(0);
    }
    expect((await daemon()).summary).toMatchObject({ uploaded: 2 });
    const storedPi = (id: string) => getSession(server.instance.store, OWNER, "pi", id);
    expect(await storedPi(parent)).toMatchObject({ status: "stored", project: "app" });
    expect(await storedPi(fork)).toMatchObject({ status: "stored", parent_session_id: parent });
  });

  it("sweeps a session folder pi and Oh My Pi share once, each agent taking its own files", async () => {
    const shared = join(machine.dir, "pi-sessions");
    mkdirSync(shared);
    const omp = "01a27b72-0000-7000-8000-0000000000b1";
    const pi = "01a27b72-0000-7000-8000-0000000000b2";
    writeFileSync(join(shared, `2026-12-15T20-43-50-950Z_${omp}.jsonl`), ompLog(omp));
    writeFileSync(join(shared, `2026-12-15T20-44-10-000Z_${pi}.jsonl`), ompLog(pi, {}, false));
    const run = await machine.seshi(["upload", "--since", "3650d", "--json"], {
      env: { PI_CODING_AGENT_SESSION_DIR: shared },
    });
    expect(run.code, run.err).toBe(0);
    const keys = (JSON.parse(run.out).sessions as { key: string }[])
      .map((s) => s.key)
      .filter((key) => key.startsWith("pi:") || key.startsWith("omp:"));
    expect(keys.sort()).toEqual([`omp:${omp}`, `pi:${pi}`]);
    // Nor does uploading it by hand as Oh My Pi's make pi's file omp's.
    const piLog = join(shared, `2026-12-15T20-44-10-000Z_${pi}.jsonl`);
    const asOmp = await machine.seshi(["upload", piLog, "--agent", "omp", "--json"], {
      env: { PI_CODING_AGENT_SESSION_DIR: shared },
    });
    expect(asOmp.code, asOmp.err).toBe(0);
    expect(JSON.parse(asOmp.out).sessions).toEqual([
      expect.objectContaining({ path: piLog, result: "skipped" }),
    ]);
  });

  it.each([
    ["omp", "pi", false],
    ["pi", "omp", true],
  ] as const)(
    "turning %s off covers a later %s discovery of the same file",
    async (hookAgent, sweepAgent, titled) => {
      const id = "01a27b72-0000-7000-8000-0000000000f1";
      const env = { PI_CODING_AGENT_SESSION_DIR: join(machine.dir, "pi-sessions") };
      mkdirSync(env.PI_CODING_AGENT_SESSION_DIR);
      const log = join(env.PI_CODING_AGENT_SESSION_DIR, `2026-12-15T20-44-10-000Z_${id}.jsonl`);
      writeFileSync(log, ompLog(id, {}, titled));
      const command = (action: string) =>
        machine.seshi(["hook", hookAgent, "Command"], {
          env,
          stdin: JSON.stringify({
            session_id: id,
            transcript_path: log,
            cwd: project,
            prompt: `/session-capture ${action}`,
          }),
        });
      const upload = () => machine.seshi(["upload", log, "--json"], { env });
      expect((await command("off")).code).toBe(0);
      const status = await machine.seshi(
        ["capture", "status", "--session", id, "--agent", sweepAgent, "--json"],
        { env },
      );
      expect(JSON.parse(status.out).session.capture).toBe(false);
      const before = state();
      const stale = state();
      stale.sessions[`${sweepAgent}:${id}`] = {
        agent: sweepAgent,
        session_id: id,
        first_seen: new Date().toISOString(),
        path: join(machine.dir, "old", `${id}.jsonl`),
      };
      writeFileSync(join(stateDir(), "state.json"), JSON.stringify(stale));
      const line = await machine.seshi(["statusline", "--agent", sweepAgent, "--json"], {
        env,
        stdin: JSON.stringify({ session_id: id, cwd: project }),
      });
      expect(JSON.parse(line.out).capturing).toBe(false);
      writeFileSync(join(stateDir(), "state.json"), JSON.stringify(before));
      await upload();
      const storedAs = (name: string) => getSession(server.instance.store, OWNER, name, id);
      expect(await storedAs(sweepAgent)).toBeNull();
      await command("on");
      await upload();
      expect((await storedAs(sweepAgent))?.status).toBe("stored");
      await machine.seshi(["hook", hookAgent, "Stop"], {
        env,
        stdin: JSON.stringify({ session_id: id, transcript_path: log, cwd: project }),
      });
      await machine.seshi(["daemon", "--once", "--json"], { env });
      expect((await storedAs(hookAgent))?.status).toBe("stored");
      if (hookAgent === "pi") {
        // The sweep knows the new path. The previous pi hook still names
        // the old location until the user issues the command.
        const st = state();
        st.sessions[`pi:${id}`].path = join(machine.dir, "previous", `${id}.jsonl`);
        writeFileSync(join(stateDir(), "state.json"), JSON.stringify(st));
      }
      await command("off");
      expect(state().sessions[`${hookAgent}:${id}`].path).toBe(log);
      for (const name of [hookAgent, sweepAgent])
        expect(state().sessions[`${name}:${id}`]).toMatchObject({
          toggle: "off",
          retract: "pending",
        });
      await machine.seshi(["daemon", "--once", "--json"], { env });
      for (const name of [hookAgent, sweepAgent])
        expect((await storedAs(name))?.status).toBe("redacted");
    },
  );

  it.each([
    [false, false],
    [true, false],
    [false, true],
  ])(
    "retracts an omp child whose matching parent was filed only by pi (stub %s, named by id %s)",
    async (stub, byId) => {
      const env = { PI_CODING_AGENT_SESSION_DIR: join(machine.dir, "shared") };
      mkdirSync(env.PI_CODING_AGENT_SESSION_DIR);
      const root = "01a27b72-0000-7000-8000-0000000000f5";
      const child = "01a27b72-0000-7000-8000-0000000000f6";
      const path = (id: string) =>
        join(env.PI_CODING_AGENT_SESSION_DIR, `2026-12-15T20-44-10-000Z_${id}.jsonl`);
      writeFileSync(path(root), ompLog(root, {}, false));
      // Oh My Pi names a parent by its file or by its id.
      const parentSession = byId ? root : path(root);
      writeFileSync(path(child), ompLog(child, { parentSession }));
      const run = await machine.seshi(["upload", path(root), path(child), "--json"], { env });
      expect(run.code, run.err).toBe(0);
      expect(state().sessions[`pi:${root}`]?.sent).toBeTruthy();
      expect(state().sessions[`omp:${root}`]).toBeUndefined();
      expect((await storedOmp(child))?.status).toBe("stored");
      if (stub) {
        const st = state();
        st.sessions[`omp:${root}`] = {
          agent: "omp",
          session_id: root,
          first_seen: new Date().toISOString(),
        };
        writeFileSync(join(stateDir(), "state.json"), JSON.stringify(st));
      }
      const off = await machine.seshi(["capture", "off", "--session", root, "--agent", "pi"], {
        env,
      });
      expect(off.code, off.err).toBe(0);
      expect(state().sessions[`omp:${child}`]?.retract).toBe("pending");
      // A fork of the root started since, not seen yet: off wherever it is asked about.
      const fork = "01a27b72-0000-7000-8000-0000000000f7";
      writeFileSync(path(fork), ompLog(fork, { parentSession }));
      for (const id of [child, fork]) {
        const status = await machine.seshi(
          ["capture", "status", "--session", id, "--agent", "omp", "--json"],
          { env },
        );
        expect(JSON.parse(status.out).session.capture).toBe(false);
        const line = await machine.seshi(["statusline", "--agent", "omp", "--json"], {
          env,
          stdin: JSON.stringify({ session_id: id, cwd: project }),
        });
        expect(JSON.parse(line.out).capturing).toBe(false);
        const asked = await machine.seshi(["hook", "omp", "Command"], {
          env,
          stdin: JSON.stringify({
            session_id: id,
            transcript_path: path(id),
            cwd: project,
            parent_session: path(root),
            prompt: "/session-capture status",
          }),
        });
        expect(JSON.parse(asked.out).message).toMatch(/^Session Capture ⏸/);
        const doctor = await machine.seshi(
          ["doctor", "--session", id, "--agent", "omp", "--json"],
          { env },
        );
        expect(JSON.parse(doctor.out).sessions[0].evidence.decision.capture).toBe(false);
      }
      const pass = await machine.seshi(["daemon", "--once", "--json"], { env });
      expect(JSON.parse(pass.out).queued).toBe(0);
      expect((await storedOmp(child))?.status).toBe("redacted");
      expect(await storedOmp(fork)).toBeNull();
      if (stub)
        expect(state().sessions[`omp:${root}`]).toMatchObject({ path: path(root), toggle: "off" });
      else expect(state().sessions[`omp:${root}`]).toBeUndefined();
    },
  );

  it("says a pi fork is held while its parent's log cannot be read, wherever it is asked", async () => {
    const folder = join(machine.dir, ".pi", "agent", "sessions", "--app--");
    mkdirSync(folder, { recursive: true });
    const root = "01a27b72-0000-7000-8000-0000000000e8";
    const fork = "01a27b72-0000-7000-8000-0000000000e9";
    const path = (id: string) => join(folder, `2026-12-15T20-44-10-000Z_${id}.jsonl`);
    // Nothing written in it yet: whose it is, and so its parent, is not known.
    writeFileSync(path(root), "");
    writeFileSync(path(fork), ompLog(fork, { parentSession: path(root) }, false));
    const hook = (event: string, more: Record<string, string> = {}) =>
      machine.seshi(["hook", "pi", event], {
        stdin: JSON.stringify({
          session_id: fork,
          transcript_path: path(fork),
          cwd: project,
          parent_session: path(root),
          ...more,
        }),
      });
    await hook("Stop");
    const pass = await machine.seshi(["daemon", "--once", "--json"]);
    expect(JSON.parse(pass.out)).toMatchObject({ uploaded: 0, queued: 0 });
    expect(readFileSync(join(stateDir(), "capture.log"), "utf8")).toContain(
      `pi:${fork}: held until a log it is judged by can be read`,
    );
    const held = /^held until a parent's log can be read$/;
    const status = await machine.seshi([
      "capture",
      "status",
      "--session",
      fork,
      "--agent",
      "pi",
      "--json",
    ]);
    expect(JSON.parse(status.out).session).toMatchObject({ capture: false, reason: held });
    const line = await machine.seshi(["statusline", "--agent", "pi", "--json"], {
      stdin: JSON.stringify({ session_id: fork, cwd: project }),
    });
    expect(JSON.parse(line.out)).toMatchObject({ capturing: false, reason: held });
    const asked = await hook("Command", { prompt: "/session-capture status" });
    expect(JSON.parse(asked.out).message).toBe(
      "Session Capture ⏸ · held until a parent's log can be read",
    );
    const doctor = () => machine.seshi(["doctor", "--session", fork, "--agent", "pi", "--json"]);
    expect(JSON.parse((await doctor()).out).sessions[0].evidence.decision.reason).toMatch(held);
    // Turned off, it is off first.
    await machine.seshi(["capture", "off", "--session", fork, "--agent", "pi"]);
    const off = "turned off for this session";
    const after = await machine.seshi([
      "capture",
      "status",
      "--session",
      fork,
      "--agent",
      "pi",
      "--json",
    ]);
    expect(JSON.parse(after.out).session.reason).toBe(off);
    const footer = await machine.seshi(["statusline", "--agent", "pi", "--json"], {
      stdin: JSON.stringify({ session_id: fork, cwd: project }),
    });
    expect(JSON.parse(footer.out).reason).toBe(off);
    const told = await hook("Command", { prompt: "/session-capture status" });
    expect(JSON.parse(told.out).message).toBe(`Session Capture ⏸ · ${off}`);
    expect(JSON.parse((await doctor()).out).sessions[0].evidence.decision.reason).toBe(off);
  });

  it("captures an older Oh My Pi session its hook hands over in a folder it shares with pi as omp's", async () => {
    const id = "01a27b72-0000-7000-8000-0000000000e3";
    const env = { PI_CODING_AGENT_SESSION_DIR: join(machine.dir, "pi-sessions") };
    mkdirSync(env.PI_CODING_AGENT_SESSION_DIR);
    // No title line: pi's sweep would take it as pi's.
    const log = join(env.PI_CODING_AGENT_SESSION_DIR, `2026-05-01T09-00-00-000Z_${id}.jsonl`);
    writeFileSync(log, ompLog(id, {}, false));
    const stop = await machine.seshi(["hook", "omp", "Stop"], {
      stdin: JSON.stringify({ session_id: id, transcript_path: log, cwd: project }),
      env,
    });
    expect(stop.code, stop.err).toBe(0);
    const flush = await machine.seshi(["daemon", "--once", "--json"], { env });
    expect(JSON.parse(flush.out)).toMatchObject({ uploaded: 1, failed: 0 });
    expect(await storedOmp(id)).toMatchObject({ status: "stored" });
  });

  it("captures a session pi's hook hands over from an .omp folder as pi's", async () => {
    const id = "01a27b72-0000-7000-8000-0000000000e4";
    // pi pointed at Oh My Pi's folder writes its files there: Oh My Pi's sweep would take them.
    const env = { PI_CODING_AGENT_DIR: join(machine.dir, ".omp", "agent") };
    const folder = join(env.PI_CODING_AGENT_DIR, "sessions", "--code-app--");
    mkdirSync(folder, { recursive: true });
    const log = join(folder, `2026-12-15T20-43-50-950Z_${id}.jsonl`);
    writeFileSync(log, ompLog(id, {}, false));
    const stop = await machine.seshi(["hook", "pi", "Stop"], {
      stdin: JSON.stringify({ session_id: id, transcript_path: log, cwd: project }),
      env,
    });
    expect(stop.code, stop.err).toBe(0);
    const flush = await machine.seshi(["daemon", "--once", "--json"], { env });
    expect(JSON.parse(flush.out)).toMatchObject({ uploaded: 1, failed: 0 });
    expect(await getSession(server.instance.store, OWNER, "pi", id)).toMatchObject({
      status: "stored",
    });
  });

  it("uploads by hand a session in pi's folder as pi's, as its hooks file it, and Oh My Pi's own as omp's", async () => {
    // Oh My Pi pointed at pi's folder writes its files there, title line and all.
    const pis = join(machine.dir, ".pi", "agent", "sessions", "--code-app--");
    const omps = join(machine.dir, ".omp", "agent", "sessions", "-code-app");
    mkdirSync(pis, { recursive: true });
    mkdirSync(omps, { recursive: true });
    const [inPi, alsoInPi, inOmp] = ["c1", "c2", "c3"].map(
      (n) => `01a27b72-0000-7000-8000-0000000000${n}`,
    ) as [string, string, string];
    const one = join(pis, `2026-12-15T20-43-50-950Z_${inPi}.jsonl`);
    writeFileSync(one, ompLog(inPi));
    writeFileSync(join(pis, `2026-12-15T20-44-10-000Z_${alsoInPi}.jsonl`), ompLog(alsoInPi));
    const own = join(omps, `2026-12-15T20-45-00-000Z_${inOmp}.jsonl`);
    writeFileSync(own, ompLog(inOmp));
    const keys = async (...args: string[]) => {
      const run = await machine.seshi(["upload", ...args, "--json"]);
      expect(run.code, run.err).toBe(0);
      return (JSON.parse(run.out).sessions as { key: string }[])
        .map((s) => s.key)
        .filter((key) => key.startsWith("pi:") || key.startsWith("omp:"))
        .sort();
    };
    expect(await keys(one)).toEqual([`pi:${inPi}`]);
    expect(await keys(own)).toEqual([`omp:${inOmp}`]);
    expect(await keys(join(machine.dir, ".pi", "agent", "sessions"), "--since", "3650d")).toEqual([
      `omp:${inOmp}`,
      `pi:${inPi}`,
      `pi:${alsoInPi}`,
    ]);
  });

  it("captures an older Oh My Pi session, with no title line, outside .omp", async () => {
    // Oh My Pi's folder renamed (PI_CONFIG_DIR), with files from before it wrote a title line.
    const env = { PI_CONFIG_DIR: ".work-omp" };
    const folder = join(machine.dir, ".work-omp", "agent", "sessions", "-code-app");
    mkdirSync(folder, { recursive: true });
    const hooked = "01a27b72-0000-7000-8000-0000000000d1";
    const swept = "01a27b72-0000-7000-8000-0000000000d2";
    const log = join(folder, `2026-05-01T09-00-00-000Z_${hooked}.jsonl`);
    writeFileSync(log, ompLog(hooked, {}, false));
    writeFileSync(
      join(folder, `2026-05-01T09-05-00-000Z_${swept}.jsonl`),
      ompLog(swept, {}, false),
    );
    const stop = await machine.seshi(["hook", "omp", "Stop"], {
      stdin: JSON.stringify({ session_id: hooked, transcript_path: log, cwd: project }),
      env,
    });
    expect(stop.code, stop.err).toBe(0);
    const flush = await machine.seshi(["daemon", "--once", "--json"], { env });
    expect(JSON.parse(flush.out)).toMatchObject({ uploaded: 1, failed: 0 });
    const storedOmp = (id: string) => getSession(server.instance.store, OWNER, "omp", id);
    expect(await storedOmp(hooked)).toMatchObject({ status: "stored" });
    // And the sweep finds one no hook handed over.
    const run = await machine.seshi(["upload", "--since", "3650d", "--json"], { env });
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out).sessions).toContainEqual(
      expect.objectContaining({ key: `omp:${swept}`, result: "uploaded" }),
    );
  });

  it("captures a Devin session and its subagent from Devin's database, and a turn no hook announced", async () => {
    const data = join(machine.dir, ".local", "share", "devin", "cli");
    const db = join(data, "sessions.db");
    const rows = JSON.parse(
      JSON.stringify(devinFixture("dawn-lilac")).replaceAll("/Users/dev/code/calc", project),
    ) as DevinSessionRows;
    // The recording, moved to an hour ago: `upload --since 1d` below counts from its start.
    const shift = Math.floor(Date.now() / 1000) - 3600 - rows.session.created_at;
    rows.session.created_at += shift;
    rows.session.last_activity_at += shift;
    for (const node of rows.message_nodes) node.created_at += shift;
    for (const head of rows.subagent_heads) head.updated_at += shift;
    writeDevinDb(db, [rows]);
    writeFileSync(join(data, "installation_id"), "3fa2c1d0-0000-4000-8000-000000000000");
    const key = "dawn-lilac.3fa2c1d0";
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const env = { DEVIN_PROJECT_DIR: project, DEVIN_TRACEPARENT: traceparent };
    const devin = (event: string, payload: Record<string, unknown>) =>
      machine.seshi(["hook", "devin", event], {
        stdin: JSON.stringify({ hook_event_name: event, session_id: "dawn-lilac", ...payload }),
        env,
      });
    for (const [event, payload] of [
      ["SessionStart", { source: "startup" }],
      ["Stop", { stop_hook_active: false }],
      ["SessionEnd", { reason: "other" }],
    ] as const) {
      const run = await devin(event, payload);
      expect(run.code, run.err).toBe(0);
    }
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    const storedDevin = (id: string) => getSession(server.instance.store, OWNER, "devin", id);
    expect(await storedDevin(key)).toMatchObject({ status: "stored", project: "app" });
    expect(await storedDevin(`${key}/95c17052`)).toMatchObject({
      status: "stored",
      parent_session_id: key,
    });
    // A command Devin runs, from Claude Code's shell, finds Devin's session by the run's trace.
    const status = await machine.seshi(["capture", "status", "--session", "--agent", "devin"], {
      env: { DEVIN_TRACEPARENT: traceparent, SESHI_SESSION_ID: "s9", SESHI_AGENT: "claude-code" },
    });
    expect(status.out).toContain(`session devin ${key}: capture is on`);
    // A resumed turn whose hooks did not run: the sweep sends it, once.
    const now = Math.floor(Date.now() / 1000);
    addDevinNodes(db, "dawn-lilac", [
      devinMessage(100, 69, "user", "And divide?", now),
      devinMessage(101, 100, "assistant", "divide(a, b) added.", now),
    ]);
    const sweep = () => machine.seshi(["upload", "--since", "1d", "--agent", "devin"]);
    const first = await sweep();
    expect(first.code, first.err).toBe(0);
    expect(first.out).toContain(`uploaded devin:${key}`);
    const second = await sweep();
    expect(second.out).toContain(`up to date devin:${key}`);
    const exported = await machine.seshi(["sessions", "export", `devin/${key}`]);
    const prompts = (JSON.parse(exported.out).records as { role: string; content: unknown }[])
      .filter((r) => r.role === "user")
      .map((r) => r.content);
    expect(prompts.filter((p) => p === "And divide?")).toHaveLength(1);
  });

  it("keeps --private for a session a hook recorded but did not send yet", async () => {
    // As a hook's spool entry leaves it once taken in: known, with nothing sent.
    mkdirSync(stateDir(), { recursive: true });
    const key = `claude-code:${SESSION}`;
    writeFileSync(
      join(stateDir(), "state.json"),
      JSON.stringify({
        schema: "seshi/capture-state/1",
        agents: {},
        sessions: {
          [key]: {
            agent: "claude-code",
            session_id: SESSION,
            path: file,
            first_seen: new Date().toISOString(),
          },
        },
      }),
    );
    const run = await machine.seshi(["upload", "--since", "3650d", "--private"]);
    expect(run.code, run.err).toBe(0);
    expect(await stored()).toMatchObject({ status: "stored", visibility: "owner" });
  });

  it("cancels on Ctrl-C after the batch being sent, forgetting the sessions not sent", async () => {
    const ids = Array.from(
      { length: BATCH + 2 },
      (_, i) => `${String(i).padStart(8, "0")}-5b6a-4789-9abc-def012345678`,
    );
    for (const id of ids) writeFileSync(join(file, "..", `${id}.jsonl`), HEAD);
    const out: string[] = [];
    const code = await main(["upload", "--since", "3650d", "--agent", "claude-code"], {
      env: machine.env,
      stdout: (line) => out.push(line),
      stderr: (line) => {
        // Ctrl-C once the first batch is sent: the handler `seshi upload` added is the newest.
        if (line.startsWith(`seshi: ${BATCH} of `))
          (process.listeners("SIGINT").at(-1) as () => void)();
      },
      integrations: async () => INTEGRATIONS,
      secrets: machine.secrets,
      spawn: async () => {},
      exec: async () => ({ code: 0, output: "" }),
    });
    expect(code).toBe(130);
    const text = out.join("\n");
    expect(text).toContain(`Collected ${BATCH} sessions`);
    expect(text).toContain("Cancelled: 3 sessions not sent and forgotten");
    const left = Object.values(state().sessions) as { stored?: boolean }[];
    expect(left).toHaveLength(BATCH);
    expect(left.every((s) => s.stored)).toBe(true);
    expect(process.listeners("SIGINT").length).toBeLessThanOrEqual(1);
  });

  it("leaves sessions a backfill skipped to a later run again when a run picking them is cancelled", async () => {
    // Every session ran in a repo that turned capture off: a first backfill skips them all.
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(project, ".seshi"));
    writeFileSync(join(project, ".seshi", "config.toml"), "capture = false\n");
    const head = HEAD.replace('"cwd":"/repo/app"', `"cwd":${JSON.stringify(project)}`);
    writeFileSync(file, head);
    const ids = Array.from(
      { length: BATCH + 2 },
      (_, i) => `${String(i).padStart(8, "0")}-5b6a-4789-9abc-def012345678`,
    );
    for (const id of ids) writeFileSync(join(file, "..", `${id}.jsonl`), head);
    const first = await machine.seshi(["upload", "--since", "3650d", "--agent", "claude-code"]);
    expect(first.code, first.err).toBe(0);
    const skipped = () =>
      (Object.values(state().sessions) as { backfill_skipped?: string }[]).filter(
        (s) => s.backfill_skipped,
      ).length;
    expect(skipped()).toBe(BATCH + 3);
    // The repo allows it now; a second backfill picks them, and is cancelled after a batch.
    rmSync(join(project, ".seshi"), { recursive: true, force: true });
    const out: string[] = [];
    const code = await main(["upload", "--since", "3650d", "--agent", "claude-code"], {
      env: machine.env,
      stdout: (line) => out.push(line),
      stderr: (line) => {
        if (line.startsWith(`seshi: ${BATCH} of `))
          (process.listeners("SIGINT").at(-1) as () => void)();
      },
      integrations: async () => INTEGRATIONS,
      secrets: machine.secrets,
      spawn: async () => {},
      exec: async () => ({ code: 0, output: "" }),
    });
    expect(code).toBe(130);
    expect(out.join("\n")).toContain("3 previously skipped sessions were left for a later run");
    // Those it did not send wait for a later run again: the uploader leaves them alone.
    expect(skipped()).toBe(3);
    await daemon();
    expect(skipped()).toBe(3);
  });

  it("stops a session it is handed during a pause, as a hook would", async () => {
    await machine.seshi(["capture", "pause"]);
    const during = await machine.seshi(["upload", file, "--json"]);
    expect(JSON.parse(during.out).sessions).toEqual([
      expect.objectContaining({ result: "skipped", reason: expect.stringContaining("paused") }),
    ]);
    expect(state().sessions[`claude-code:${SESSION}`].frozen).toMatchObject({ offset: 0 });
    await machine.seshi(["capture", "resume"]);
    const after = await machine.seshi(["upload", file, "--json"]);
    expect(JSON.parse(after.out).sessions).toEqual([
      expect.objectContaining({ result: "skipped", reason: expect.stringContaining("pause") }),
    ]);
    expect(await stored()).toBeNull();
  });

  it("exits 5 when not signed in", async () => {
    const other = new Machine();
    try {
      const run = await other.seshi(["upload", file]);
      expect(run.code).toBe(5);
      expect(run.out).toContain("sign in");
    } finally {
      other.cleanup();
    }
  });
});

describe("seshi upload --since and the sweep, from OpenCode's database", () => {
  const DAY = 86_400_000;
  const EXPORT = JSON.parse(transcript("opencode-export.opencode.json")) as OpencodeExport;
  const database = () => join(machine.dir, ".local", "share", "opencode", "opencode.db");
  const copy = (id: string) => join(stateDir(), "transcripts", "opencode", `${id}.json`);
  /** The fixture session as `id`, started at `created`, run in the test's project, with an answer
   * long enough to pass the session filter. */
  const session = (id: string, created: number): OpencodeExport => {
    const doc = opencodeSessionAt(EXPORT, id, created);
    const last = doc.messages.at(-1) as OpencodeExport["messages"][number];
    last.parts = last.parts.map((part) =>
      part.type === "text" ? { ...part, text: `The auth flow: ${"details ".repeat(400)}` } : part,
    );
    return { ...doc, info: { ...doc.info, directory: project } };
  };
  const turn = (at: number): OpencodeExport["messages"][number] => ({
    info: { id: `msg_more_${at}`, role: "assistant", time: { created: at, completed: at } },
    parts: [{ id: `prt_more_${at}`, type: "text", text: "One more thing about auth." }],
  });
  const upload = async (...more: string[]) => {
    const run = await machine.seshi([
      "upload",
      "--since",
      "30d",
      "--agent",
      "opencode",
      "--json",
      ...more,
    ]);
    expect(run.code, run.err).toBe(0);
    return JSON.parse(run.out).sessions as { key?: string; result: string; reason?: string }[];
  };
  const storedOpencode = (id: string) => getSession(server.instance.store, OWNER, "opencode", id);

  it("finds sessions from before install within the cutoff, and a later turn", async () => {
    const now = Date.now();
    writeOpencodeDb(database(), [
      session("ses_before", now - 2 * DAY),
      session("ses_ancient", now - 400 * DAY),
    ]);
    expect(await upload()).toEqual([
      { path: copy("ses_before"), key: "opencode:ses_before", result: "uploaded" },
    ]);
    expect((await storedOpencode("ses_before"))?.status).toBe("stored");
    expect(await storedOpencode("ses_ancient")).toBeNull();
    expect(JSON.parse(readFileSync(copy("ses_before"), "utf8")).messages).toHaveLength(3);

    expect(await upload()).toEqual([expect.objectContaining({ result: "up to date" })]);
    addOpencodeTurn(database(), "ses_before", turn(now));
    expect(await upload()).toEqual([
      { path: copy("ses_before"), key: "opencode:ses_before", result: "uploaded" },
    ]);
    expect(JSON.parse(readFileSync(copy("ses_before"), "utf8")).messages).toHaveLength(4);
  });

  it("uploads once a session the plugin handed over that the database also holds", async () => {
    const both = session("ses_both", Date.now() - DAY);
    const handed = await machine.seshi(["hook", "opencode", "Stop"], {
      stdin: JSON.stringify({ session_id: "ses_both", cwd: project, export: both }),
    });
    expect(handed.code, handed.err).toBe(0);
    const plugin = readFileSync(copy("ses_both"), "utf8");
    writeOpencodeDb(database(), [both]);
    expect(await upload()).toEqual([
      { path: copy("ses_both"), key: "opencode:ses_both", result: "uploaded" },
    ]);
    // The plugin's copy was as new as the database: it is what went.
    expect(readFileSync(copy("ses_both"), "utf8")).toBe(plugin);
    expect(await upload()).toEqual([expect.objectContaining({ result: "up to date" })]);
    // A turn the plugin did not hand over (it did not load): the database's is newer.
    addOpencodeTurn(database(), "ses_both", turn(Date.now() + 1000));
    expect(await upload()).toEqual([expect.objectContaining({ result: "uploaded" })]);
    expect(JSON.parse(readFileSync(copy("ses_both"), "utf8")).messages).toHaveLength(4);
  });

  it("skips a saved exclusion before exporting from OpenCode or counting a backfill slot", async () => {
    const now = Date.now();
    writeOpencodeDb(database(), [
      session("ses_excluded", now - DAY),
      session("ses_eligible", now - 60 * DAY),
    ]);
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nexclude = [${JSON.stringify(project)}]\n`,
    );
    expect(await upload()).toEqual([expect.objectContaining({ result: "skipped" })]);
    machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n`);
    const args = ["upload", "--all", "--agent", "opencode", "--limit", "1", "--json"];
    const preview = await machine.seshi([...args, "--dry-run"]);
    expect(JSON.parse(preview.out).preview).toMatchObject({ sessions: 1, over_limit: 0 });
    const run = await machine.seshi(args);
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out).sessions).toEqual([
      expect.objectContaining({ key: "opencode:ses_excluded", result: "skipped" }),
      expect.objectContaining({ key: "opencode:ses_eligible", result: "uploaded" }),
    ]);
    expect(existsSync(copy("ses_excluded"))).toBe(false);
    expect(await storedOpencode("ses_excluded")).toBeNull();
    const stop = await machine.seshi(["hook", "opencode", "Stop"], {
      stdin: JSON.stringify({
        session_id: "ses_excluded",
        cwd: project,
        export: session("ses_excluded", now - DAY),
      }),
    });
    expect(stop.code, stop.err).toBe(0);
    expect(existsSync(copy("ses_excluded"))).toBe(false);
  });

  /** `--release` of ses_held, a chat only in the database a backfill skipped in project, capture
   * off there for this user or by the repo's own rule, then held by another repo there. */
  const heldInDatabase = async (skippedBy: "user" | "repo") => {
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    const config = `server = "${server.url}"\nuser = "${OWNER}"\n`;
    if (skippedBy === "user") machine.cliConfig(`${config}[capture]\nenabled = false\n`);
    else {
      mkdirSync(join(project, ".seshi"));
      writeFileSync(join(project, ".seshi", "config.toml"), "capture = false\n");
    }
    writeOpencodeDb(database(), [session("ses_held", Date.now() - DAY)]);
    expect(await upload()).toEqual([expect.objectContaining({ result: "skipped" })]);
    machine.cliConfig(config);
    renameSync(join(project, ".git"), join(machine.dir, "first-git"));
    rmSync(join(project, ".seshi"), { recursive: true, force: true });
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(await upload()).toEqual([expect.objectContaining({ result: "skipped" })]);
    expect(existsSync(copy("ses_held"))).toBe(false);
    return machine.seshi([
      "capture",
      "resend",
      "--session",
      "ses_held",
      "--agent",
      "opencode",
      "--release",
    ]);
  };

  it("releases a held chat only in the database that a backfill skipped, for the next backfill to send", async () => {
    const run = await heldInDatabase("user");
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("another repo at the same path now");
    expect(run.out).toContain("seshi upload --all --agent opencode sends it");
    expect(run.out).not.toContain("not resent");
    expect(await upload()).toEqual([expect.objectContaining({ result: "uploaded" })]);
    expect((await storedOpencode("ses_held"))?.status).toBe("stored");
  });

  it("keeps a held chat only in the database its repo kept out held on --release", async () => {
    const run = await heldInDatabase("repo");
    expect(run.code).toBe(6);
    expect(run.out).toContain(
      `opencode:ses_held: not resent, stays held: ${project} is gone or no longer in the repo seshi first saw it in, where a repo or folder rule (capture = false) kept it out`,
    );
    expect(run.out).not.toMatch(/released|sends it|Not held/);
    expect(await upload()).toEqual([expect.objectContaining({ result: "skipped" })]);
    expect(await storedOpencode("ses_held")).toBeNull();
  });

  it("releases a chat only in the database when asked for by name, owner-only until the next backfill sends it", async () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(project, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:acme/app.git\n',
    );
    const config = (more: string) =>
      machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n${more}`);
    config('[capture]\nexclude = ["acme/app"]\n');
    writeOpencodeDb(database(), [session("ses_x", Date.now() - DAY)]);
    const all = async (...more: string[]) => {
      const run = await machine.seshi([
        "upload",
        "--all",
        "--agent",
        "opencode",
        "--json",
        ...more,
      ]);
      expect(run.code, run.err).toBe(0);
      return JSON.parse(run.out).sessions as { result: string }[];
    };
    // Backfilled owner-only, and kept out by the exclude list.
    expect(await all("--private")).toEqual([expect.objectContaining({ result: "skipped" })]);
    expect(state().sessions["opencode:ses_x"]).toMatchObject({
      excluded: expect.any(Object),
      visibility: "owner",
    });
    expect(state().sessions["opencode:ses_x"].path).toBeUndefined();
    config("");
    const resend = await machine.seshi([
      "capture",
      "resend",
      "--session",
      "ses_x",
      "--agent",
      "opencode",
    ]);
    expect(resend.code, resend.err).toBe(0);
    expect(resend.out).toContain("store only");
    // Released, it keeps its record, owner-only with it, through the daemon's passes.
    expect(state().sessions["opencode:ses_x"].excluded).toBeUndefined();
    expect(state().sessions["opencode:ses_x"]).toMatchObject({
      backfill_skipped: expect.any(String),
      visibility: "owner",
    });
    await daemon();
    expect(state().sessions["opencode:ses_x"]?.visibility).toBe("owner");
    // The next backfill, not owner-only itself, sends it owner-only.
    expect(await all()).toEqual([expect.objectContaining({ result: "uploaded" })]);
    expect(await storedOpencode("ses_x")).toMatchObject({ status: "stored", visibility: "owner" });
  });

  it.each([false, true])(
    "resends an excluded chat after its export was removed (previously uploaded: %s)",
    async (sent) => {
      const id = "ses_removed";
      const doc = session(id, Date.now() - DAY);
      writeOpencodeDb(database(), [doc]);
      // A later turn's export has more in it: the same call moments later is a copy of the hook.
      const stop = (more: OpencodeExport["messages"] = []) =>
        machine.seshi(["hook", "opencode", "Stop"], {
          stdin: JSON.stringify({
            session_id: id,
            cwd: project,
            export: { ...doc, messages: [...doc.messages, ...more] },
          }),
        });
      expect((await stop()).code).toBe(0);
      expect(existsSync(copy(id))).toBe(true);
      if (sent) expect((await daemon()).summary.uploaded).toBe(1);
      machine.cliConfig(
        `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nexclude = [${JSON.stringify(project)}]\n`,
      );
      expect((await stop([turn(Date.now())])).code).toBe(0);
      expect(existsSync(copy(id))).toBe(false);
      await daemon();
      expect(state().sessions[`opencode:${id}`]?.excluded?.entry).toBe(project);
      machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n`);
      const resend = await machine.seshi([
        "capture",
        "resend",
        "--agent",
        "opencode",
        "--session",
        id,
      ]);
      expect(resend.code, resend.out + resend.err).toBe(0);
      expect(resend.out).toContain("store only");
      expect(Boolean(state().sessions[`opencode:${id}`].rebuild)).toBe(sent);
      await upload();
      expect(await storedOpencode(id)).toMatchObject({ status: "stored" });
      expect(state().sessions[`opencode:${id}`].rebuild).toBeUndefined();
    },
  );

  it("keeps the record of a chat the server refused once the hook removes its export", async () => {
    const id = "ses_refused";
    const key = `opencode:${id}`;
    const doc = session(id, Date.now() - DAY);
    writeOpencodeDb(database(), [doc]);
    // A later turn's export has more in it: the same call moments later is a copy of the hook.
    const stop = (more: OpencodeExport["messages"] = []) =>
      machine.seshi(["hook", "opencode", "Stop"], {
        stdin: JSON.stringify({
          session_id: id,
          cwd: project,
          export: { ...doc, messages: [...doc.messages, ...more] },
        }),
      });
    expect((await stop()).code).toBe(0);
    expect((await daemon()).summary.uploaded).toBe(1);
    // The server refuses it as excluded (no entry), and its record is older than a day.
    const st = state();
    st.sessions[key].excluded = { at: "2026-01-01T00:00:00Z", message: "excluded" };
    st.sessions[key].first_seen = "2026-01-01T00:00:00Z";
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(st), { mode: 0o600 });
    expect((await stop([turn(Date.now())])).code).toBe(0);
    expect(existsSync(copy(id))).toBe(false);
    await daemon();
    expect(state().sessions[key]).toMatchObject({ excluded: { message: "excluded" } });
    expect(state().sessions[key].path).toBeUndefined();
    // Forgotten, the next sweep would find the chat as new and send it again.
    expect((await daemon()).summary.uploaded).toBe(0);
  });

  it("forgets a skipped backfill's record of a chat the database no longer has", async () => {
    // The project's repo turns capture off.
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(project, ".seshi"));
    writeFileSync(join(project, ".seshi", "config.toml"), "capture = false\n");
    const all = async () => {
      const run = await machine.seshi(["upload", "--all", "--agent", "opencode", "--json"]);
      expect(run.code, run.err).toBe(0);
    };
    writeOpencodeDb(database(), [session("ses_skip", Date.now() - DAY)]);
    await all();
    expect(state().sessions["opencode:ses_skip"]).toMatchObject({
      backfill_skipped: expect.any(String),
    });
    expect(state().sessions["opencode:ses_skip"].path).toBeUndefined();
    // Deleted in OpenCode: the next backfill reads the whole database and forgets it.
    for (const end of ["", "-wal", "-shm"]) rmSync(`${database()}${end}`, { force: true });
    writeOpencodeDb(database(), []);
    await all();
    expect(state().sessions["opencode:ses_skip"]).toBeUndefined();
  });

  it("keeps a session turned off after its upload, so later sweeps send it no more", async () => {
    writeOpencodeDb(database(), [session("ses_gone", Date.now() - DAY)]);
    expect(await upload()).toEqual([expect.objectContaining({ result: "uploaded" })]);
    const off = await machine.seshi([
      "capture",
      "off",
      "--session",
      "ses_gone",
      "--agent",
      "opencode",
    ]);
    expect(off.code, off.err).toBe(0);
    expect((await daemon()).summary).toMatchObject({ retracted: 1 });
    expect((await storedOpencode("ses_gone"))?.status).toBe("redacted");
    // A pass whose sweep would forget it, then a sweep of the database that would find it again.
    expect((await daemon()).code).toBe(0);
    expect(await upload()).toEqual([expect.objectContaining({ result: "skipped" })]);
    expect((await storedOpencode("ses_gone"))?.status).toBe("redacted");
    const state = JSON.parse(readFileSync(join(stateDir(), "state.json"), "utf8"));
    expect(state.sessions["opencode:ses_gone"]).toMatchObject({ toggle: "off", retract: "done" });
  });

  it("writes no copy of a session that is not captured", async () => {
    writeOpencodeDb(database(), [session("ses_off", Date.now() - DAY)]);
    await machine.seshi(["capture", "off", "--session", "ses_off", "--agent", "opencode"]);
    expect(await upload()).toEqual([expect.objectContaining({ result: "skipped" })]);
    expect(existsSync(copy("ses_off"))).toBe(false);
  });

  it("finds nothing quietly without a database, and says why it skips one it cannot read", async () => {
    expect(await upload()).toEqual([]);
    mkdirSync(join(database(), ".."), { recursive: true });
    writeFileSync(database(), "");
    const { Database } = await import("bun:sqlite");
    const other = new Database(database());
    other.run("CREATE TABLE session_v2 (id text PRIMARY KEY)");
    other.close();
    expect(await upload()).toEqual([
      {
        path: "opencode",
        result: "skipped",
        reason: expect.stringContaining("not an OpenCode database seshi can read"),
      },
    ]);
  });

  it("takes an OpenCode 2.x session its plugin only names, from the database, once captured", async () => {
    const at = Date.now() - 60_000;
    const v2 = (id: string) => ({
      session: { id, directory: project, time: { created: at, updated: at + 2000 } },
      rows: [
        {
          id: `msg_${id}_1`,
          type: "user",
          time: at + 100,
          data: { text: "How does auth work?", time: { created: at + 100 } },
        },
        {
          id: `msg_${id}_2`,
          type: "assistant",
          time: at + 1000,
          data: {
            agent: "build",
            model: { id: "fake-1", providerID: "fake" },
            content: [{ type: "text", text: `The auth flow: ${"details ".repeat(400)}` }],
            time: { created: at + 1000, completed: at + 2000 },
          },
        },
      ],
    });
    writeOpencodeDbV2(database(), [v2("ses_two"), v2("ses_quiet")]);
    const stop = (session: string) =>
      machine.seshi(["hook", "opencode", "Stop"], {
        stdin: JSON.stringify({ session_id: session, cwd: project, opencode_channel: "latest" }),
      });
    expect((await stop("ses_two")).code).toBe(0);
    const doc = JSON.parse(readFileSync(copy("ses_two"), "utf8"));
    expect(doc.info.id).toBe("ses_two");
    expect(doc.messages.map((m: { info: { role: string } }) => m.info.role)).toEqual([
      "user",
      "assistant",
    ]);
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect((await storedOpencode("ses_two"))?.status).toBe("stored");

    // OpenCode then marks the run idle and totals the session: the sweep reads it again and
    // finds nothing new to send.
    const idle = Date.now() + 1000;
    const { Database } = await import("bun:sqlite");
    const write = new Database(database());
    write
      .query(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
           VALUES ('msg_ses_two_idle', 'ses_two', 'idle', 2, ?1, ?1, ?2)`,
      )
      .run(idle, JSON.stringify({ outcome: "succeeded", time: { created: idle } }));
    write
      .query(
        `UPDATE session_v2 SET time_updated = ?1, time_idle = ?1, idle_outcome = 'succeeded',
           cost = 0.01, tokens_input = 50 WHERE id = 'ses_two'`,
      )
      .run(idle);
    write.close();
    const kept = readFileSync(copy("ses_two"), "utf8");
    const s = state();
    delete s.uploader.last_sweep;
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(s), { mode: 0o600 });
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    expect(statSync(copy("ses_two")).mtimeMs).toBe(idle);
    expect(readFileSync(copy("ses_two"), "utf8")).toBe(kept);

    // Turned off: seshi neither reads it nor keeps a copy.
    await machine.seshi(["capture", "off", "--session", "ses_quiet", "--agent", "opencode"]);
    expect((await stop("ses_quiet")).code).toBe(0);
    expect(existsSync(copy("ses_quiet"))).toBe(false);
  });

  it("the uploader's sweep catches up a session whose turn its 2.x hook could not read", async () => {
    // The plugin handing one session over records OpenCode as installed now.
    const first = session("ses_first", Date.now() - 1000);
    await machine.seshi(["hook", "opencode", "Stop"], {
      stdin: JSON.stringify({ session_id: "ses_first", cwd: project, export: first }),
    });
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    // A session started before that, resumed, whose turn was not in the database yet when the
    // hook ran.
    const at = Date.now() + 1000;
    const late = {
      session: {
        id: "ses_late",
        directory: project,
        time: { created: at - 60 * DAY, updated: at + 2000 },
      },
      rows: [
        {
          id: "msg_late_1",
          type: "user",
          time: at + 100,
          data: { text: "How does auth work?", time: { created: at + 100 } },
        },
        {
          id: "msg_late_2",
          type: "assistant",
          time: at + 1000,
          data: {
            agent: "build",
            model: { id: "fake-1", providerID: "fake" },
            content: [{ type: "text", text: `The auth flow: ${"details ".repeat(400)}` }],
            time: { created: at + 1000, completed: at + 2000 },
          },
        },
      ],
    };
    writeOpencodeDbV2(database(), []);
    const stop = await machine.seshi(["hook", "opencode", "Stop"], {
      stdin: JSON.stringify({ session_id: "ses_late", cwd: project, opencode_channel: "latest" }),
    });
    expect(stop.code).toBe(0);
    expect(existsSync(copy("ses_late"))).toBe(false);
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    // The turn lands in the database; the next sweep reads it, though it started before install.
    for (const file of [database(), `${database()}-wal`, `${database()}-shm`]) {
      rmSync(file, { force: true });
    }
    writeOpencodeDbV2(database(), [late]);
    const s = state();
    delete s.uploader.last_sweep;
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(s), { mode: 0o600 });
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect((await storedOpencode("ses_late"))?.status).toBe("stored");
  });

  it("the uploader's sweep finds a session the plugin never handed over", async () => {
    // The plugin handing one session over records OpenCode as installed now.
    const handed = session("ses_handed", Date.now() - 1000);
    await machine.seshi(["hook", "opencode", "Stop"], {
      stdin: JSON.stringify({ session_id: "ses_handed", cwd: project, export: handed }),
    });
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    writeOpencodeDb(database(), [handed, session("ses_missed", Date.now())]);
    const s = state();
    delete s.uploader.last_sweep;
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(s), { mode: 0o600 });
    expect((await daemon()).summary).toMatchObject({ found: 1, uploaded: 1 });
    expect((await storedOpencode("ses_missed"))?.status).toBe("stored");
    expect(existsSync(copy("ses_missed"))).toBe(true);
  });
});

describe("serverless mode, by its old name [local] (F11)", () => {
  it("uploads to your own bucket and retracts there", async () => {
    const local = new Machine();
    try {
      const toml = join(local.dir, "seshi.toml");
      writeFileSync(toml, `[store]\nurl = "file://${join(local.dir, "bucket")}"\n`, {
        mode: 0o600,
      });
      local.cliConfig(`[local]\nconfig = "${toml}"\nowner = "me"\n`);
      await ensureLayout(new FsStore(join(local.dir, "bucket")), {
        createdBy: "test",
        mode: "serverless",
      });
      const code = join(local.dir, "code");
      mkdirSync(code);
      const localFile = join(local.dir, "l1.jsonl");
      writeFileSync(localFile, HEAD);
      await local.seshi(["hook", "claude-code", "Stop"], {
        stdin: JSON.stringify({ session_id: "l1", transcript_path: localFile, cwd: code }),
      });
      const { summary } = await daemon(local);
      expect(summary).toMatchObject({ uploaded: 1 });
      const ls = await local.seshi(["sessions", "ls"]);
      expect(ls.out).toContain("claude-code/l1");

      // Stale in the bucket (no format version recorded): the uploader resends it (X4.9).
      const bucket = new FsStore(join(local.dir, "bucket"));
      const metadata = (await getSession(bucket, "me", "claude-code", "l1")) as NonNullable<
        Awaited<ReturnType<typeof getSession>>
      >;
      const { format_version: _gone, ...normalizer } = metadata.normalizer ?? {
        name: "x",
        version: "0",
      };
      await bucket.put(
        keys.metadata("me", archiveId("me", "claude-code", "l1")),
        new TextEncoder().encode(JSON.stringify({ ...metadata, normalizer })),
      );
      const localState = join(stateDir(local), "state.json");
      const s = state(local);
      delete s.uploader.last_stale_check;
      writeFileSync(localState, JSON.stringify(s), { mode: 0o600 });
      await daemon(local);
      expect(state(local).sessions["claude-code:l1"].rebuild).toBeDefined();
      // It waits its turn within the day (26), then goes.
      expect((await daemon(local)).summary).toMatchObject({ uploaded: 0 });
      rebuildDueNow("claude-code:l1", local);
      expect((await daemon(local)).summary).toMatchObject({ uploaded: 1, failed: 0 });
      expect(
        (await getSession(bucket, "me", "claude-code", "l1"))?.normalizer?.format_version,
      ).toBeDefined();

      await local.seshi(["capture", "off", "--session", "l1"]);
      expect((await daemon(local)).summary).toMatchObject({ retracted: 1 });
      const show = await local.seshi(["sessions", "show", "claude-code/l1", "--json"]);
      expect(JSON.parse(show.out).status).toBe("redacted");
    } finally {
      local.cleanup();
    }
  });
});

describe("the org's exclude list in serverless mode", () => {
  it("applies the bucket's [capture] exclude before anything is written, and names it", async () => {
    const local = new Machine();
    try {
      const code = join(local.dir, "code");
      const payroll = join(local.dir, "payroll");
      mkdirSync(code);
      mkdirSync(payroll);
      const toml = join(local.dir, "seshi.toml");
      writeFileSync(
        toml,
        `[store]\nurl = "file://${join(local.dir, "bucket")}"\n[capture]\nexclude = ["${payroll}"]\n`,
        { mode: 0o600 },
      );
      local.cliConfig(`[local]\nconfig = "${toml}"\nowner = "me"\n`);
      await ensureLayout(new FsStore(join(local.dir, "bucket")), {
        createdBy: "test",
        mode: "serverless",
      });
      for (const [id, cwd] of [
        ["x1", payroll],
        ["x2", code],
      ] as const) {
        const file = join(local.dir, `${id}.jsonl`);
        writeFileSync(file, HEAD);
        await local.seshi(["hook", "claude-code", "Stop"], {
          stdin: JSON.stringify({ session_id: id, transcript_path: file, cwd }),
        });
      }
      const { summary } = await daemon(local);
      expect(summary).toMatchObject({ uploaded: 1 });
      const ls = await local.seshi(["sessions", "ls"]);
      expect(ls.out).toContain("claude-code/x2");
      expect(ls.out).not.toContain("claude-code/x1");

      const status = await local.seshi([
        "capture",
        "status",
        "--session",
        "x1",
        "--agent",
        "claude-code",
        "--json",
      ]);
      expect(JSON.parse(status.out).session).toMatchObject({
        capture: false,
        level: "org",
        excluded: { entry: payroll, from: "server" },
        // Kept on this machine for good.
        state: "excluded",
      });
    } finally {
      local.cleanup();
    }
  });
});

describe("pre-redaction before upload (F2.4)", () => {
  const acme = compileRuleSet({
    packs: [
      validatePack(
        { id: "acme", rules: [{ id: "acme-key", pattern: "ACME-\\d{4}" }] },
        { source: "acme.toml" },
      ),
    ],
  });
  const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
  /** A head with an org-rule secret in a prompt and a call reading `.env`, whose result only
   * comes in the next piece. */
  const head = `${HEAD}${line({
    type: "user",
    uuid: "u9",
    parentUuid: "a3",
    timestamp: "2026-09-01T00:00:08.500Z",
    sessionId: "sess1",
    message: { role: "user", content: "deploy with ACME-1234 please" },
  })}${line({
    type: "assistant",
    uuid: "a9",
    parentUuid: "u9",
    timestamp: "2026-09-01T00:00:08.600Z",
    sessionId: "sess1",
    message: {
      role: "assistant",
      model: "claude-x",
      content: [{ type: "tool_use", id: "toolu_env", name: "Read", input: { file_path: ".env" } }],
    },
  })}`;
  const tail = `${line({
    type: "user",
    uuid: "u10",
    parentUuid: "a9",
    timestamp: "2026-09-01T00:00:09.000Z",
    sessionId: "sess1",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_env", content: "API_PASS=hunter2hunter2" },
      ],
    },
  })}${line({
    type: "assistant",
    uuid: "a10",
    parentUuid: "u10",
    timestamp: "2026-09-01T00:00:09.500Z",
    sessionId: "sess1",
    message: { role: "assistant", model: "claude-x", content: "Rotated ACME-5678 too." },
  })}`;

  const uploads = () =>
    server.requests.filter((r) => r.method === "POST" && r.path === "/v1/sessions");
  const rulesFetches = () => server.requests.filter((r) => r.path === "/v1/redaction/rules");

  it("redacts every piece with the org's rules before it leaves, and fetches them again only when changed", async () => {
    await server.stop();
    server = await startServer({ redaction: acme });
    orgKey = (await server.auth.initAdmin({ owner: "ops" })).org_key?.token as string;
    await signIn(machine, server.url, orgKey);
    writeFileSync(file, head);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });

    const first = uploads()[0];
    expect(first?.body).not.toContain("ACME-1234");
    expect(first?.body).toContain("[redacted:acme-key]");
    expect(rulesFetches()).toMatchObject([{ status: 200 }]);
    expect(rulesFetches()[0]?.headers["if-none-match"]).toBeUndefined();
    // The uploader names itself as the CLI does, not as the client library's default.
    expect(first?.headers["user-agent"]).toBe(`seshi/${VERSION}`);
    expect(rulesFetches()[0]?.headers["user-agent"]).toBe(`seshi/${VERSION}`);
    expect(existsSync(join(stateDir(), "redaction-rules.json"))).toBe(true);
    // The withheld call stays with the session for the next piece, and the server's offset is
    // counted in redacted bytes.
    const key = `claude-code:${SESSION}`;
    expect(state().sessions[key]).toMatchObject({
      carried: { toolu_env: "sensitive-file" },
      aligned: false,
      file_offset: Buffer.byteLength(head),
    });
    // The server found nothing more of the org's rules to take out: the client already had.
    const metadata = await stored();
    expect(metadata?.redaction?.rule_set).toBe(acme.hash);
    expect(metadata?.redaction?.counts["acme-key"]).toBeUndefined();

    // The next run asks with the ETag (304), and the chunk withholds the .env call's result.
    appendFileSync(file, tail);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect(rulesFetches().map((r) => r.status)).toEqual([200, 304]);
    expect(rulesFetches()[1]?.headers["if-none-match"]).toBe(`"${acme.hash}"`);
    const chunk = JSON.parse(uploads()[1]?.body ?? "{}");
    expect(chunk.offset).toBe(Buffer.byteLength(JSON.parse(first?.body ?? "{}").transcript));
    expect(chunk.transcript).not.toContain("hunter2");
    expect(chunk.transcript).not.toContain("ACME-5678");
    const after = await stored();
    expect(after?.traces).toHaveLength(2);
    expect(after?.traces[1]?.continuation).toBeDefined();
    expect(state().sessions[key].file_offset).toBe(Buffer.byteLength(head + tail));
  });

  it("redacts tool calls first in a place the org lists, then the org's rules, chunk by chunk and on resend (capture.redact_tool_calls)", async () => {
    await server.stop();
    server = await startServer({ redaction: acme });
    orgKey = (await server.auth.initAdmin({ owner: "ops" })).org_key?.token as string;
    await signIn(machine, server.url, orgKey);
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nredact_tool_calls = ["~/code/app"]\n`,
    );
    const call = line({
      type: "assistant",
      uuid: "a11",
      parentUuid: "a9",
      timestamp: "2026-09-01T00:00:08.700Z",
      sessionId: "sess1",
      message: {
        role: "assistant",
        model: "claude-x",
        content: [
          {
            type: "tool_use",
            id: "toolu_sh",
            name: "Bash",
            input: { command: "deploy ACME-9999" },
          },
        ],
      },
    });
    writeFileSync(file, head + call);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });

    const first = JSON.parse(uploads()[0]?.body ?? "{}");
    // The tools' input and output went first...
    for (const gone of ["/repo/app/auth.ts", "export const KEY", "ACME-9999", ".env"]) {
      expect(first.transcript).not.toContain(gone);
    }
    expect(first.transcript).toContain('"id":"toolu_01AbCdEfGhJkLmNpQr","name":"Read"');
    expect(first.transcript).toContain('"id":"toolu_sh","name":"Bash"');
    expect(first.transcript).toContain("[redacted:tool-call]");
    // ...then the org's rules ran on what was left: the prompt keeps its words, not its key.
    expect(first.transcript).toContain("How does auth work?");
    expect(first.transcript).toContain("deploy with [redacted:acme-key] please");
    const key = `claude-code:${SESSION}`;
    expect(state().sessions[key]).toMatchObject({
      aligned: false,
      file_offset: Buffer.byteLength(head + call),
    });

    const status = await machine.seshi(["capture", "status", "--session", SESSION, "--json"]);
    expect(JSON.parse(status.out).session).toMatchObject({
      capture: true,
      redact_tool_calls: "the org redacts tool calls in ~/code/app (capture.redact_tool_calls)",
    });
    const human = await machine.seshi(["capture", "status", "--session", SESSION], {
      env: { NO_COLOR: "1" },
    });
    expect(human.out).toContain(
      "tool calls: redacted, the org redacts tool calls in ~/code/app (capture.redact_tool_calls)",
    );

    // The next piece goes at the server's offset, in redacted bytes, redacted the same way.
    appendFileSync(file, tail);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    const chunk = JSON.parse(uploads()[1]?.body ?? "{}");
    expect(chunk.offset).toBe(Buffer.byteLength(first.transcript));
    expect(chunk.transcript).not.toContain("hunter2");
    expect(chunk.transcript).toContain(
      '"tool_use_id":"toolu_env","content":"[redacted:tool-call]"',
    );
    expect(chunk.transcript).toContain("Rotated [redacted:acme-key] too.");
    expect((await stored())?.traces).toHaveLength(2);

    // Sent again whole, the log is byte for byte the pieces the server holds.
    await machine.seshi(["capture", "resend", "--session", SESSION]);
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    const resent = JSON.parse(uploads()[2]?.body ?? "{}");
    expect(resent).toMatchObject({ rebuild: true, offset: 0 });
    expect(resent.transcript).toBe(first.transcript + chunk.transcript);
    expect(state().sessions[key].rebuild).toBeUndefined();
  });

  it("fetches a server's rules once per run, and none in local mode (the Instance redacts)", async () => {
    await hook();
    await daemon();
    expect(rulesFetches()).toHaveLength(1);
    const local = new Machine();
    try {
      const toml = join(local.dir, "seshi.toml");
      writeFileSync(toml, `[store]\nurl = "file://${join(local.dir, "bucket")}"\n`);
      local.cliConfig(`[local]\nconfig = "${toml}"\nowner = "me"\n`);
      await ensureLayout(new FsStore(join(local.dir, "bucket")), {
        createdBy: "test",
        mode: "serverless",
      });
      const localFile = join(local.dir, "l1.jsonl");
      writeFileSync(localFile, head);
      await local.seshi(["hook", "claude-code", "Stop"], {
        stdin: JSON.stringify({ session_id: "l1", transcript_path: localFile, cwd: local.dir }),
      });
      expect((await daemon(local)).summary).toMatchObject({ uploaded: 1 });
      expect(existsSync(join(stateDir(local), "redaction-rules.json"))).toBe(false);
    } finally {
      local.cleanup();
    }
  });

  /** The served instance behind a proxy that answers the rules route itself when told to: a
   * server from before the route (404), or one that cannot serve it for now (503). */
  async function behindProxy() {
    const mode: { rules: "pass" | 404 | 503; seen: number[] } = { rules: "pass", seen: [] };
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/v1/redaction/rules" && mode.rules !== "pass") {
          mode.seen.push(mode.rules);
          return Response.json({ error: { code: "x", message: "no" } }, { status: mode.rules });
        }
        const body = ["GET", "HEAD"].includes(request.method)
          ? undefined
          : await request.arrayBuffer();
        const answer = await fetch(`${server.url}${url.pathname}${url.search}`, {
          method: request.method,
          headers: request.headers,
          body,
        });
        if (url.pathname === "/v1/redaction/rules") mode.seen.push(answer.status);
        return answer;
      },
    });
    await server.stop();
    server = await startServer({ redaction: acme });
    orgKey = (await server.auth.initAdmin({ owner: "ops" })).org_key?.token as string;
    await signIn(machine, `http://127.0.0.1:${proxy.port}`, orgKey);
    return { mode, stop: () => proxy.stop(true) };
  }

  it("pre-redacts with the built-in pack against a server without the rules route", async () => {
    const proxy = await behindProxy();
    try {
      proxy.mode.rules = 404;
      writeFileSync(file, head);
      await hook();
      expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
      // The built-in pack withheld the .env call; the org's own rule was not known here.
      expect(state().sessions[`claude-code:${SESSION}`].carried).toEqual({
        toolu_env: "sensitive-file",
      });
      expect(uploads()[0]?.body).toContain("ACME-1234");
      expect(existsSync(join(stateDir(), "redaction-rules.json"))).toBe(false);
    } finally {
      proxy.stop();
    }
  });

  it("uses the rules fetched before when the server cannot serve them, and waits with none", async () => {
    const proxy = await behindProxy();
    try {
      proxy.mode.rules = 503;
      writeFileSync(file, head);
      await hook();
      // No rules yet and none kept: nothing is sent, as when an upload fails for a while.
      expect((await daemon()).summary).toMatchObject({ uploaded: 0, failed: 1 });
      expect(uploads()).toHaveLength(0);
      expect(state().sessions[`claude-code:${SESSION}`].failures).toBe(1);

      // Fetched once, then unavailable: the next run redacts with the kept document.
      const other = join(machine.dir, ".claude", "projects", "-code-app", "s2.jsonl");
      writeFileSync(other, head.replaceAll("sess1", "s2"));
      await hook("Stop", { session_id: "s2", transcript_path: other });
      proxy.mode.rules = "pass";
      expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
      proxy.mode.rules = 503;
      appendFileSync(other, tail.replaceAll("sess1", "s2"));
      await hook("Stop", { session_id: "s2", transcript_path: other });
      expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
      expect(proxy.mode.seen).toEqual([503, 200, 503]);
      const chunk = JSON.parse(uploads()[1]?.body ?? "{}");
      expect(chunk.session_id).toBe("s2");
      expect(chunk.transcript).not.toContain("ACME-5678");
      expect(chunk.transcript).not.toContain("hunter2");
    } finally {
      proxy.stop();
    }
  });
});

describe("resending uploaded sessions (X4.9)", () => {
  const KEY = `claude-code:${SESSION}`;
  /** The server's session as an older normalizer left it: no format version recorded. */
  async function makeStale(id = SESSION) {
    const store = server.instance.store;
    const metadata = (await stored(id)) as NonNullable<Awaited<ReturnType<typeof stored>>>;
    const { format_version: _gone, ...normalizer } = metadata.normalizer ?? {
      name: "x",
      version: "0",
    };
    await store.put(
      keys.metadata(OWNER, archiveId(OWNER, "claude-code", id)),
      new TextEncoder().encode(JSON.stringify({ ...metadata, normalizer })),
    );
  }
  /** As if the uploader last asked the server more than an hour ago. */
  function forgetStaleCheck() {
    const path = join(stateDir(), "state.json");
    const s = state();
    delete s.uploader.last_stale_check;
    writeFileSync(path, JSON.stringify(s), { mode: 0o600 });
  }

  it("resends a session the server marks stale by itself, once, rebuilt from the whole log", async () => {
    await hook();
    await daemon();
    appendFileSync(file, TAIL);
    await hook();
    await daemon();
    expect((await stored())?.traces).toHaveLength(2);
    expect((await stored())?.normalizer?.format_version).toMatch(/^\d+\+trajectory\./);
    await makeStale();
    forgetStaleCheck();
    // One pass learns it is stale; the next sends it whole with rebuild (the org key proves
    // the machine with the retraction secret).
    await daemon();
    expect(state().sessions[KEY].rebuild).toMatchObject({ key: expect.any(String) });
    // It waits its turn within the day (26): nothing goes until then.
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    rebuildDueNow(KEY);
    const { summary } = await daemon();
    expect(summary).toMatchObject({ uploaded: 1, failed: 0 });
    const rebuilt = await stored();
    expect(rebuilt?.normalizer?.format_version).toMatch(/^\d+\+trajectory\./);
    // Built again whole: one trace in place of the head and its continuation.
    expect(rebuilt?.traces).toHaveLength(1);
    const { entries } = await readChanges(server.instance.store, OWNER);
    expect(entries.at(-1)?.entry).toMatchObject({ kind: "published", replace: true });
    // No longer stale; nothing more is sent.
    forgetStaleCheck();
    await daemon();
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    expect(state().sessions[KEY].rebuild).toBeUndefined();
  });

  it("resends one session by hand with --session", async () => {
    await hook();
    await daemon();
    const before = (await readChanges(server.instance.store, OWNER)).entries.length;
    machine.spawned.length = 0;
    const run = await machine.seshi(["capture", "resend", "--session", SESSION, "--json"]);
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out)).toEqual({ resending: [KEY], skipped: [] });
    expect(machine.spawned).toEqual([{ words: ["daemon"], self: true }]);
    const status = await machine.seshi(["capture", "status", "--session", SESSION, "--json"]);
    expect(JSON.parse(status.out).session.state).toBe("resending");
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    // The log only repeats what is stored, yet it was built and reviewed again: no `unchanged`.
    expect(state().sessions[KEY].last_status).toBe("duplicate");
    expect(state().sessions[KEY].rebuild).toBeUndefined();
    const after = await stored();
    expect(after?.applied?.at(-1)?.idempotency_key).toMatch(/^rebuild-/);
    expect((await readChanges(server.instance.store, OWNER)).entries.length).toBe(before);
  });

  it("resends every session uploaded from here with --all, but never one turned off", async () => {
    const second = "2a3b4c5d-6e7f-4089-9abc-def012345678";
    const other = join(file, "..", `${second}.jsonl`);
    writeFileSync(other, HEAD);
    await hook();
    await hook("Stop", { session_id: second, transcript_path: other });
    // Seen but never uploaded: nothing to resend.
    await hook("Stop", {
      session_id: "never-sent",
      transcript_path: join(file, "..", "nope.jsonl"),
    });
    await daemon();
    expect((await stored(second))?.status).toBe("stored");
    await machine.seshi(["capture", "off", "--session", second]);

    const run = await machine.seshi(["capture", "resend", "--all", "--json"]);
    expect(run.code, run.err).toBe(0);
    const answer = JSON.parse(run.out);
    expect(answer.resending).toEqual([KEY]);
    expect(answer.skipped).toEqual(
      expect.arrayContaining([{ key: `claude-code:${second}`, reason: "turned off" }]),
    );
    const { summary } = await daemon();
    expect(summary).toMatchObject({ uploaded: 1, retracted: 1 });
    expect((await stored(second))?.status).toBe("redacted");
    expect(state().sessions[`claude-code:${second}`].rebuild).toBeUndefined();

    const text = await machine.seshi(["capture", "resend", "--all"]);
    expect(text.out).toContain("1 session(s)");
    expect(text.out).toContain("not resent, turned off");
  });

  it("keeps a session an entry excluded off after the entry goes, until it is asked for by name", async () => {
    machine.cliConfig(
      `server = "${server.url}"\nuser = "${OWNER}"\n[capture]\nexclude = ["${project}"]\n`,
    );
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    expect(state().sessions[KEY].excluded).toMatchObject({ entry: project, from: "config" });

    // The entry goes: the session stays off, and resend --all passes it over.
    machine.cliConfig(`server = "${server.url}"\nuser = "${OWNER}"\n`);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 0 });
    const status = await machine.seshi(["capture", "status", "--session", SESSION]);
    expect(status.out).toContain("not capturing");
    expect(status.out).toContain("seshi capture resend --session");
    const all = JSON.parse((await machine.seshi(["capture", "resend", "--all", "--json"])).out);
    expect(all.skipped).toEqual([{ key: KEY, reason: `excluded (${project})` }]);

    // Asked for by name: its first upload goes.
    const one = await machine.seshi(["capture", "resend", "--session", SESSION, "--json"]);
    expect(JSON.parse(one.out)).toEqual({ resending: [KEY], skipped: [] });
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    expect((await stored())?.status).toBe("stored");
  });

  it("resends a session the server excluded only when asked for by name", async () => {
    await hook();
    await daemon();
    const st = state();
    st.sessions[KEY].excluded = { at: "2026-11-01T00:00:00Z", message: "excluded" };
    writeFileSync(join(stateDir(), "state.json"), JSON.stringify(st), { mode: 0o600 });
    const all = JSON.parse((await machine.seshi(["capture", "resend", "--all", "--json"])).out);
    expect(all).toEqual({
      resending: [],
      skipped: [{ key: KEY, reason: "excluded by the server" }],
    });
    const one = await machine.seshi(["capture", "resend", "--session", SESSION, "--json"]);
    expect(JSON.parse(one.out)).toEqual({ resending: [KEY], skipped: [] });
    expect(state().sessions[KEY].excluded).toBeUndefined();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
  });

  it("refuses bad usage, a session it has not seen, and one turned off", async () => {
    expect((await machine.seshi(["capture", "resend"])).code).toBe(2);
    expect((await machine.seshi(["capture", "resend", "--all", "--session", "x"])).code).toBe(2);
    expect((await machine.seshi(["capture", "resend", "--all", "--path", "/y"])).code).toBe(2);
    expect((await machine.seshi(["capture", "resend", "--all", "extra"])).code).toBe(2);
    const unseen = await machine.seshi([
      "capture",
      "resend",
      "--session",
      "nope",
      "--agent",
      "claude-code",
    ]);
    expect(unseen.code).toBe(4);
    await hook();
    await daemon();
    await machine.seshi(["capture", "off", "--session", SESSION]);
    const off = await machine.seshi(["capture", "resend", "--session", SESSION]);
    expect(off.code).toBe(6);
    expect(off.out).toContain("turned off");
    expect(state().sessions[KEY].rebuild).toBeUndefined();
  });
});

describe("the server's [capture] redact_tool_calls", () => {
  const uploads = () =>
    server.requests.filter((r) => r.method === "POST" && r.path === "/v1/sessions");

  it("reaches a laptop with no list of its own, which redacts before upload and says whose list it is", async () => {
    await server.stop();
    server = await startServer({ config: `[capture]\nredact_tool_calls = ["${project}"]\n` });
    orgKey = (await server.auth.initAdmin({ owner: "ops" })).org_key?.token as string;
    await signIn(machine, server.url, orgKey);
    await hook();
    expect((await daemon()).summary).toMatchObject({ uploaded: 1 });
    const sent = JSON.parse(uploads()[0]?.body ?? "{}").transcript as string;
    expect(sent).not.toContain("/repo/app/auth.ts");
    expect(sent).not.toContain("export const KEY");
    expect(sent).toContain('"id":"toolu_01AbCdEfGhJkLmNpQr","name":"Read"');
    expect(sent).toContain("How does auth work?");

    const status = await machine.seshi(["capture", "status", "--session", SESSION, "--json"]);
    expect(JSON.parse(status.out).session).toMatchObject({
      capture: true,
      redacted: { entry: project, from: "server", server: server.url },
    });
    const human = await machine.seshi(["capture", "status", "--session", SESSION], {
      env: { NO_COLOR: "1" },
    });
    expect(human.out).toContain(`(${server.url}'s [capture] redact_tool_calls)`);
  });

  it("redacts an upload whose repo it names, from a client that did not (an older laptop)", async () => {
    await server.stop();
    server = await startServer({ config: `[capture]\nredact_tool_calls = ["acme/research"]\n` });
    orgKey = (await server.auth.initAdmin({ owner: "ops" })).org_key?.token as string;
    await signIn(machine, server.url, orgKey);
    const credential = await credentialFor(
      { logins: machine.logins, env: machine.env },
      server.url,
      "upload",
    );
    // The org key states its user, as the CLI signed in above.
    const db = new HttpSeshi({ server: server.url, token: credential.token, user: OWNER });
    for (const [id, repo] of [
      ["old-1", "github.com/acme/research"],
      ["old-2", "github.com/acme/web"],
    ] as const) {
      await db.ingest({ format: "claude-code", session_id: id, transcript: HEAD, repo });
    }
    const records = async (id: string) => {
      const out = await machine.seshi(["sessions", "export", "claude-code", id]);
      expect(out.code, out.err).toBe(0);
      return out.out;
    };
    expect(await records("old-1")).not.toContain("export const KEY");
    expect(await records("old-1")).toContain("[redacted:tool-call]");
    const show = await machine.seshi(["sessions", "show", "claude-code", "old-1", "--json"]);
    expect(JSON.parse(show.out).redaction.counts["tool-call"]).toBe(2);
    expect(await records("old-2")).toContain("export const KEY");
  });
});
