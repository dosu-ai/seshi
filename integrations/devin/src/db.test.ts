import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readDevinSession, storedDevinSessions } from "./db";
import { embeddedDevinSessions } from "./embedded";
import { devinDataDir } from "./paths";
import {
  addDevinNodes,
  type DevinNode,
  devinExport,
  devinFixture,
  devinMessage,
  writeDevinDb,
} from "./testing";

type Step = Record<string, unknown> & { observation?: { results: Record<string, unknown>[] } };

let home: string;
const host = () => ({ env: {}, home, platform: "darwin" as const });
const database = () => join(devinDataDir(host()), "sessions.db");
const KEY = "dawn-lilac.0123abcd";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-devin-"));
  writeDevinDb(database(), [devinFixture("dawn-lilac")]);
  writeFileSync(join(devinDataDir(host()), "installation_id"), "0123abcd-1111-2222");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const read = () => JSON.parse(readDevinSession(host(), KEY).transcript);

describe("a Devin session rebuilt from its database", () => {
  it("is Devin's own export of it, without the system prefix", () => {
    const ours = read();
    const theirs = devinExport("dawn-lilac") as { steps: Step[] };
    // Devin's export starts with the four parts of its system prompt.
    const prefix = theirs.steps.length - ours.steps.length;
    expect(prefix).toBe(4);
    ours.steps.forEach((step: Step, i: number) => {
      const export_ = theirs.steps[i + prefix] as Step;
      expect(step.source).toBe(export_.source);
      expect(step.message).toBe(export_.message);
      expect(step.reasoning_content).toBe(export_.reasoning_content);
      expect(step.model_name).toBe(export_.model_name);
      expect(step.tool_calls).toEqual(
        (export_.tool_calls as unknown[] | undefined)?.length ? export_.tool_calls : undefined,
      );
      const results = (s: Step) => s.observation?.results.map((r) => [r.source_call_id, r.content]);
      expect(results(step)).toEqual(results(export_));
      expect(step.metrics).toEqual(export_.metrics);
      expect(Date.parse(step.timestamp as string)).toBe(Date.parse(export_.timestamp as string));
    });
    expect(ours).toMatchObject({
      schema_version: "ATIF-v1.7",
      session_id: KEY,
      agent: { name: "devin", version: "3000.16.16", model_name: "swe-2-flash-medium" },
      extra: { devin_session: "dawn-lilac", cwd: "/Users/dev/code/calc" },
    });
  });

  it("embeds the subagent its run_subagent result names, which Devin's export leaves out", () => {
    const ours = read();
    const subagentCall = ours.steps.find((s: Step) =>
      s.observation?.results.some((r) => r.subagent_trajectory_ref),
    );
    expect(subagentCall.observation.results[0].subagent_trajectory_ref).toEqual([
      { trajectory_id: "95c17052" },
    ]);
    expect(ours.subagent_trajectories).toHaveLength(1);
    const [sub] = ours.subagent_trajectories;
    expect(sub.trajectory_id).toBe("95c17052");
    expect(sub.agent).toMatchObject({ name: "devin", model_name: "swe-1-6-slow" });
    expect(sub.steps.map((s: Step) => s.source)).toEqual(["user", "agent", "agent"]);
    expect(sub.steps[0].message).toMatch(/^Read the file \/Users\/dev\/code\/calc\/calc\.py/);
    // A tool's success decides its result's error flag.
    const flags = ours.steps.flatMap((s: Step) =>
      (s.observation?.results ?? []).map((r) => (r.extra as { is_error?: boolean })?.is_error),
    );
    expect(flags).toEqual([false, false, true, false, true, false]);
  });

  it("embeds a subagent's own subagents under it, and names each as the store files it", () => {
    expect(embeddedDevinSessions(readDevinSession(host(), KEY).transcript, KEY)).toEqual([
      `${KEY}/95c17052`,
    ]);
    // Subagent 95c17052 runs a subagent of its own.
    const rows = devinFixture("dawn-lilac");
    const at = 1796774900;
    const node = (id: number, parent: number | null, message: Record<string, unknown>) =>
      ({
        node_id: id,
        parent_node_id: parent,
        chat_message: message,
        metadata: null,
        created_at: at,
      }) as DevinNode;
    writeDevinDb(database(), [
      {
        ...rows,
        session: { ...rows.session, id: "nested-one" },
        message_nodes: [
          ...rows.message_nodes,
          node(200, 47, {
            role: "assistant",
            content: "",
            tool_calls: [{ id: "call-b", name: "run_subagent", arguments: { task: "count" } }],
            metadata: {},
          }),
          node(201, 200, {
            role: "tool",
            content: "Subagent agent_id=b2b2b2b2 completed successfully: two lines",
            tool_call_id: "call-b",
            metadata: { extensions: { "subagent/agent_id": "b2b2b2b2" } },
          }),
          devinMessage(300, null, "user", "Count the lines of calc.py.", at),
          devinMessage(301, 300, "assistant", "Two.", at),
        ],
        subagent_heads: [
          { agent_id: "95c17052", chain_node_id: 201, updated_at: at },
          { agent_id: "b2b2b2b2", chain_node_id: 301, updated_at: at },
        ],
      },
    ]);
    const key = "nested-one.0123abcd";
    const { transcript } = readDevinSession(host(), key);
    const [outer] = JSON.parse(transcript).subagent_trajectories;
    expect(outer.trajectory_id).toBe("95c17052");
    expect(outer.subagent_trajectories).toHaveLength(1);
    expect(outer.subagent_trajectories[0]).toMatchObject({ trajectory_id: "b2b2b2b2" });
    expect(outer.subagent_trajectories[0].steps.map((s: Step) => s.message)).toEqual([
      "Count the lines of calc.py.",
      "Two.",
    ]);
    expect(embeddedDevinSessions(transcript, key)).toEqual([
      `${key}/95c17052`,
      `${key}/95c17052/b2b2b2b2`,
    ]);
  });

  it("joins a tool's result to its call past a message Devin wrote in between", () => {
    const at = 1796775000;
    addDevinNodes(database(), "dawn-lilac", [
      {
        node_id: 400,
        parent_node_id: 69,
        chat_message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call-x", name: "exec", arguments: { command: "ls" } }],
          metadata: {},
        },
        metadata: null,
        created_at: at,
      },
      devinMessage(401, 400, "user", "Also check the tests.", at),
      {
        node_id: 402,
        parent_node_id: 401,
        chat_message: { role: "tool", content: "calc.py", tool_call_id: "call-x", metadata: {} },
        metadata: null,
        created_at: at,
      },
      devinMessage(403, 402, "assistant", "Done.", at),
    ]);
    const calling = read().steps.find((s: Step) =>
      (s.tool_calls as { tool_call_id: string }[] | undefined)?.some(
        (c) => c.tool_call_id === "call-x",
      ),
    ) as Step;
    expect(calling.observation?.results).toEqual([
      { source_call_id: "call-x", content: "calc.py" },
    ]);
  });

  it("keeps what a compaction summarized, and the words the person typed for a skill", () => {
    // Recorded live: /session-capture status, a turn, then /compact, which leaves only the
    // summary on the head's own path.
    writeDevinDb(database(), [devinFixture("sustaining-vanadium")]);
    const steps = JSON.parse(readDevinSession(host(), "sustaining-vanadium").transcript)
      .steps as Step[];
    const said = steps.filter((s) => s.source !== "system").map((s) => [s.source, s.message]);
    expect(said).toEqual([
      // Devin put the skill's instructions in place of what was typed.
      ["user", "/session-capture status"],
      ["agent", ""],
      ["agent", ""],
      ["agent", expect.stringMatching(/^Session Capture is on/)],
      ["user", "Reply with only the word ready.\n/compact"],
      ["agent", "ready"],
    ]);
    expect(steps.at(-1)).toMatchObject({
      source: "system",
      message: expect.stringMatching(/^You are continuing work from a previous conversation/),
    });
  });

  it("follows the head Devin moved to, leaving out a branch it left", () => {
    const before = read().steps.length;
    // A rewind: a new user message under the first prompt's reply, then a reply to it.
    addDevinNodes(database(), "dawn-lilac", [
      devinMessage(100, 57, "user", "Start over: only list the files.", 1796774900),
      devinMessage(101, 100, "assistant", "calc.py is the only file.", 1796774901),
    ]);
    const steps = read().steps as Step[];
    expect(steps.slice(-2).map((s) => s.message)).toEqual([
      "Start over: only list the files.",
      "calc.py is the only file.",
    ]);
    // The resumed turn after node 57 is on the branch left behind.
    expect(steps.some((s) => String(s.message).startsWith("Now add multiply"))).toBe(false);
    expect(steps.length).toBeLessThan(before);
  });

  it("names the release that ran the session, else the one installed", () => {
    const versions = join(devinDataDir(host()), "_versions");
    mkdirSync(join(versions, "3000.17.16"), { recursive: true });
    symlinkSync("3000.17.16", join(versions, "current"));
    // Run before an upgrade: its skill list names the release's docs folder.
    expect(read().agent.version).toBe("3000.16.16");
    expect(read().subagent_trajectories[0].agent.version).toBe("3000.16.16");
    // A user message naming such a folder is not Devin's own.
    const quiet = {
      session: { ...devinFixture("dawn-lilac").session, id: "quiet-otter", main_chain_id: 2 },
      message_nodes: [
        devinMessage(1, null, "user", "See /x/3000.1.0/share/devin/docs", 1796774900),
        devinMessage(2, 1, "assistant", "Seen.", 1796774901),
      ],
      subagent_heads: [],
    };
    writeDevinDb(database(), [quiet]);
    const plain = JSON.parse(readDevinSession(host(), "quiet-otter.0123abcd").transcript);
    expect(plain.agent.version).toBe("3000.17.16");
  });

  it("reads the database where DEVIN_SESSIONS_DIR moved it, in its cli folder as Devin does", () => {
    const moved = join(home, "elsewhere");
    writeDevinDb(join(moved, "cli", "sessions.db"), [
      {
        ...devinFixture("dawn-lilac"),
        session: { ...devinFixture("dawn-lilac").session, id: "moved-one" },
      },
    ]);
    const env = { DEVIN_SESSIONS_DIR: moved };
    const moved_ = readDevinSession({ ...host(), env }, "moved-one.0123abcd");
    expect(JSON.parse(moved_.transcript).extra.devin_session).toBe("moved-one");
    // A relative one is Devin's from the folder it runs in.
    const relative = { DEVIN_SESSIONS_DIR: "elsewhere", DEVIN_PROJECT_DIR: home };
    const fromProject = readDevinSession({ ...host(), env: relative }, "moved-one.0123abcd");
    expect(JSON.parse(fromProject.transcript).extra.devin_session).toBe("moved-one");
  });

  it("refuses a database without Devin's tables, saying which", () => {
    const other = join(home, "other");
    mkdirSync(join(other, "cli"), { recursive: true });
    writeFileSync(join(other, "cli", "sessions.db"), "");
    expect(() => readDevinSession({ ...host(), env: { DEVIN_SESSIONS_DIR: other } }, KEY)).toThrow(
      /not a Devin CLI session database seshi can read \(no sessions\.id/,
    );
    expect(() => readDevinSession(host(), "no-such-session")).toThrow(/no Devin session/);
    // A release without a column every read needs says which.
    const db = new Database(database());
    db.run("ALTER TABLE sessions DROP COLUMN workspace_dirs");
    db.close();
    expect(() => readDevinSession(host(), KEY)).toThrow(/\(no sessions\.workspace_dirs\)/);
  });
});

describe("a Devin session read for a hook", () => {
  it("needs no rebuild of a copy built from it as it is, and gets one for a turn in the same second", () => {
    const built = readDevinSession(host(), KEY);
    expect(JSON.parse(built.transcript).extra.devin_revision).toMatch(/^\d+:[\w-]{12}:\d+$/);
    expect(readDevinSession(host(), KEY, built.transcript)).toBeUndefined();
    // Written within the second of the last message: the times alone cannot tell it.
    const second = built.changedMs / 1000;
    addDevinNodes(database(), "dawn-lilac", [devinMessage(100, 69, "user", "And divide?", second)]);
    const again = readDevinSession(host(), KEY, built.transcript);
    expect(again?.changedMs).toBe(built.changedMs);
    expect(JSON.parse(again?.transcript ?? "{}").steps.at(-1).message).toBe("And divide?");
    // The newest message rewritten in place, with no new row and no newer activity.
    const db = new Database(database());
    const raw = db
      .query<{ chat_message: string }, []>(
        "SELECT chat_message FROM message_nodes WHERE session_id = 'dawn-lilac' AND node_id = 100",
      )
      .get()?.chat_message as string;
    db.query(
      "UPDATE message_nodes SET chat_message = ? WHERE session_id = 'dawn-lilac' AND node_id = 100",
    ).run(raw.replace("And divide?", "And divide, please?"));
    db.close();
    const edited = readDevinSession(host(), KEY, again?.transcript);
    expect(JSON.parse(edited?.transcript ?? "{}").steps.at(-1).message).toBe("And divide, please?");
    // Rewritten again at the same length.
    const same = new Database(database());
    same
      .query(
        "UPDATE message_nodes SET chat_message = replace(chat_message, 'divide, please', 'modulo, please') WHERE session_id = 'dawn-lilac' AND node_id = 100",
      )
      .run();
    same.close();
    const rewritten = readDevinSession(host(), KEY, edited?.transcript);
    expect(JSON.parse(rewritten?.transcript ?? "{}").steps.at(-1).message).toBe(
      "And modulo, please?",
    );
  });
});

describe("Devin's stored sessions, for the sweep", () => {
  it("lists a session again once a resumed turn changes it, and keeps an unchanged copy", () => {
    const [first] = storedDevinSessions(host(), 0);
    expect(first.info).toMatchObject({
      session_id: "dawn-lilac.0123abcd",
      cwd: "/Users/dev/code/calc",
    });
    const copy = first.transcript();
    expect(first.transcript(copy)).toBe(copy);
    // Nothing changed since: none listed.
    expect(storedDevinSessions(host(), first.updatedMs + 1)).toEqual([]);
    // A turn added with no hook to say so.
    addDevinNodes(database(), "dawn-lilac", [
      devinMessage(100, 69, "user", "And divide?", 1796775000),
      devinMessage(101, 100, "assistant", "divide(a, b) added.", 1796775001),
    ]);
    const [again] = storedDevinSessions(host(), first.updatedMs + 1);
    expect(again.updatedMs).toBe(1796775001 * 1000);
    const fresh = JSON.parse(again.transcript(copy));
    expect(fresh.steps.at(-1).message).toBe("divide(a, b) added.");
  });

  it("names every workspace a session lists, for the rules to judge it by", () => {
    const db = new Database(database());
    db.run(
      `UPDATE sessions SET workspace_dirs = '["/Users/dev/code/calc","/Users/dev/clients"]' WHERE id = 'dawn-lilac'`,
    );
    db.close();
    expect(storedDevinSessions(host(), 0)[0].info.folders).toEqual([
      "/Users/dev/code/calc",
      "/Users/dev/clients",
    ]);
  });

  it("keys each session by its name and the install's id", () => {
    writeFileSync(
      join(devinDataDir(host()), "installation_id"),
      "3FA2C1D0-1111-2222-3333-444455556666",
    );
    expect(storedDevinSessions(host(), 0)[0].info.session_id).toBe("dawn-lilac.3fa2c1d0");
  });

  it("refuses to key sessions before Devin wrote its install id", () => {
    rmSync(join(devinDataDir(host()), "installation_id"));
    expect(() => storedDevinSessions(host(), 0)).toThrow(/no Devin install id/);
  });

  it("finds none where Devin keeps no database", () => {
    rmSync(database());
    expect(storedDevinSessions(host(), 0)).toEqual([]);
  });
});
