import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readDevinSession, storedDevinSessions } from "./db";
import { devinDataDir } from "./paths";
import { addDevinNodes, devinExport, devinFixture, devinMessage, writeDevinDb } from "./testing";

type Step = Record<string, unknown> & { observation?: { results: Record<string, unknown>[] } };

let home: string;
const host = () => ({ env: {}, home, platform: "darwin" as const });
const database = () => join(devinDataDir(host()), "sessions.db");
const KEY = "dawn-lilac.0123abcd";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-devin-"));
  writeDevinDb(database(), [devinFixture("dawn-lilac")]);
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
      agent: { name: "devin", version: "unknown", model_name: "swe-2-flash-medium" },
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

  it("names Devin's release when the install says which", () => {
    const versions = join(devinDataDir(host()), "_versions");
    mkdirSync(join(versions, "3000.16.16"), { recursive: true });
    symlinkSync("3000.16.16", join(versions, "current"));
    expect(read().agent.version).toBe("3000.16.16");
  });

  it("reads the database where DEVIN_SESSIONS_DIR moved it", () => {
    const moved = join(home, "elsewhere");
    writeDevinDb(join(moved, "sessions.db"), [
      {
        ...devinFixture("dawn-lilac"),
        session: { ...devinFixture("dawn-lilac").session, id: "moved-one" },
      },
    ]);
    const env = { DEVIN_SESSIONS_DIR: moved };
    const moved_ = readDevinSession({ ...host(), env }, "moved-one.0123abcd");
    expect(JSON.parse(moved_.transcript).extra.devin_session).toBe("moved-one");
  });

  it("refuses a database without Devin's tables, saying which", () => {
    const other = join(home, "other");
    mkdirSync(other);
    writeFileSync(join(other, "sessions.db"), "");
    expect(() => readDevinSession({ ...host(), env: { DEVIN_SESSIONS_DIR: other } }, KEY)).toThrow(
      /not a Devin CLI session database seshi can read \(no sessions\.id/,
    );
    expect(() => readDevinSession(host(), "no-such-session")).toThrow(/no Devin session/);
  });
});

describe("Devin's stored sessions, for the sweep", () => {
  it("lists a session again once a resumed turn changes it, and keeps an unchanged copy", () => {
    const [first] = storedDevinSessions(host(), 0);
    expect(first.info).toMatchObject({ session_id: "dawn-lilac", cwd: "/Users/dev/code/calc" });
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

  it("keys each session by its name and the install's id", () => {
    writeFileSync(
      join(devinDataDir(host()), "installation_id"),
      "3FA2C1D0-1111-2222-3333-444455556666",
    );
    expect(storedDevinSessions(host(), 0)[0].info.session_id).toBe("dawn-lilac.3fa2c1d0");
  });

  it("finds none where Devin keeps no database", () => {
    rmSync(database());
    expect(storedDevinSessions(host(), 0)).toEqual([]);
  });
});
