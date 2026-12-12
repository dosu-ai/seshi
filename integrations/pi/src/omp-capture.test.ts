import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CaptureHost } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  identifyOmpSession,
  locateOmpSession,
  OMP_CAPTURE,
  ompAgentDir,
  ompInstaller,
  ompSessionsDir,
} from "./omp-capture";

const TESTDATA = join(import.meta.dirname, "../testdata/omp");
const PARENT = "01a20000-0000-7000-8000-000000000001";
const CHILD = "01a20000-0000-7000-8000-000000000002";
const GRANDCHILD = "01a20000-0000-7000-8000-000000000003";
const FOLDER = "-repo-app";
const STEM = `2026-12-01T09-00-00-000Z_${PARENT}`;

let home: string;
let host: CaptureHost;
let sessions: string;
let parentFile: string;
let childFile: string;
let grandchildFile: string;

/** The fixtures in `~/.omp/agent/sessions`, with each subagent header naming its parent's file
 * where it now is, as omp writes it. */
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-omp-"));
  host = { env: {}, home, platform: "linux" };
  sessions = join(home, ".omp", "agent", "sessions");
  mkdirSync(sessions, { recursive: true });
  cpSync(join(TESTDATA, "sessions"), sessions, { recursive: true });
  parentFile = join(sessions, FOLDER, `${STEM}.jsonl`);
  childFile = join(sessions, FOLDER, STEM, "Review.jsonl");
  grandchildFile = join(sessions, FOLDER, STEM, "Review", "Review.Deep.jsonl");
  for (const [file, parent] of [
    [childFile, parentFile],
    [grandchildFile, childFile],
  ] as const) {
    const text = readFileSync(file, "utf8").replace(
      /"(PARENT|CHILD)_FILE"/,
      JSON.stringify(parent),
    );
    writeFileSync(file, text);
  }
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const head = (file: string) => readFileSync(file, "utf8");

describe("where omp keeps its files", () => {
  it("is ~/.omp/agent, its sessions in sessions/", () => {
    expect(ompAgentDir(host)).toBe(join(home, ".omp", "agent"));
    expect(ompSessionsDir(host)).toBe(sessions);
  });

  it("follows a named profile, which PI_CODING_AGENT_DIR does not move", () => {
    const named = { ...host, env: { OMP_PROFILE: "work", PI_CODING_AGENT_DIR: "/elsewhere" } };
    expect(ompAgentDir(named)).toBe(join(home, ".omp", "profiles", "work", "agent"));
    // PI_PROFILE is read only when OMP_PROFILE is not set; set and empty, it is the default one.
    expect(ompAgentDir({ ...host, env: { PI_PROFILE: "old" } })).toBe(
      join(home, ".omp", "profiles", "old", "agent"),
    );
    expect(ompAgentDir({ ...host, env: { OMP_PROFILE: "", PI_PROFILE: "old" } })).toBe(
      join(home, ".omp", "agent"),
    );
  });

  it("takes a profile named default, in any spacing, as the default profile", () => {
    for (const name of ["default", " default ", "  "]) {
      const env = { OMP_PROFILE: name, PI_CODING_AGENT_DIR: "/elsewhere" };
      expect(ompAgentDir({ ...host, env })).toBe("/elsewhere");
      expect(ompAgentDir({ ...host, env: { PI_PROFILE: name } })).toBe(join(home, ".omp", "agent"));
    }
  });

  it("takes PI_CODING_AGENT_DIR, PI_CONFIG_DIR and PI_CODING_AGENT_SESSION_DIR", () => {
    expect(ompAgentDir({ ...host, env: { PI_CODING_AGENT_DIR: "~/agent" } })).toBe(
      join(home, "agent"),
    );
    expect(ompAgentDir({ ...host, env: { PI_CONFIG_DIR: ".omp-dev" } })).toBe(
      join(home, ".omp-dev", "agent"),
    );
    expect(ompSessionsDir({ ...host, env: { PI_CODING_AGENT_SESSION_DIR: "/s" } })).toBe("/s");
  });

  it("keeps sessions in $XDG_DATA_HOME/omp once omp has moved there, on macOS and Linux", () => {
    const data = join(home, "data");
    const env = { XDG_DATA_HOME: data };
    // Not there yet: the agent folder's.
    expect(ompSessionsDir({ ...host, env })).toBe(sessions);
    mkdirSync(join(data, "omp"), { recursive: true });
    for (const platform of ["linux", "darwin"] as const)
      expect(ompSessionsDir({ ...host, platform, env })).toBe(join(data, "omp", "sessions"));
    expect(ompSessionsDir({ ...host, platform: "win32", env })).toBe(sessions);
    // The extension stays in the agent folder.
    expect(ompAgentDir({ ...host, env })).toBe(join(home, ".omp", "agent"));
    // PI_CODING_AGENT_SESSION_DIR wins; an agent folder moved elsewhere keeps its own.
    const set = { ...env, PI_CODING_AGENT_SESSION_DIR: "/s" };
    expect(ompSessionsDir({ ...host, env: set })).toBe("/s");
    const moved = { ...env, PI_CODING_AGENT_DIR: "/a" };
    expect(ompSessionsDir({ ...host, env: moved })).toBe(join("/a", "sessions"));
    const same = { ...env, PI_CODING_AGENT_DIR: join(home, ".omp", "agent") };
    expect(ompSessionsDir({ ...host, env: same })).toBe(join(data, "omp", "sessions"));
  });

  it("keeps a named profile's sessions in XDG only once its own folder is there", () => {
    const data = join(home, "data");
    mkdirSync(join(data, "omp"), { recursive: true });
    const env = { XDG_DATA_HOME: data, OMP_PROFILE: "work" };
    const profileAgent = join(home, ".omp", "profiles", "work", "agent");
    expect(ompSessionsDir({ ...host, env })).toBe(join(profileAgent, "sessions"));
    mkdirSync(join(data, "omp", "profiles", "work"), { recursive: true });
    expect(ompSessionsDir({ ...host, env })).toBe(
      join(data, "omp", "profiles", "work", "sessions"),
    );
  });
});

describe("identifying a session file", () => {
  it("reads the header under omp's title line", () => {
    expect(identifyOmpSession(parentFile, head(parentFile))).toEqual({
      session_id: PARENT,
      cwd: "/repo/app",
      started_at: "2026-12-01T09:00:00.000Z",
    });
  });

  it("links a subagent to its parent, even one whose file is not named by its id", () => {
    expect(identifyOmpSession(childFile, head(childFile))?.parent_session_id).toBe(PARENT);
    expect(identifyOmpSession(grandchildFile, head(grandchildFile))).toMatchObject({
      session_id: GRANDCHILD,
      parent_session_id: CHILD,
    });
  });

  it("links a grandchild to its parent by the parent's header, whatever the parent's name", () => {
    // omp keeps `_` in a subagent's name, so the name `explore_code.jsonl` is no session id.
    const renamed = join(sessions, FOLDER, STEM, "explore_code.jsonl");
    renameSync(childFile, renamed);
    const text = readFileSync(grandchildFile, "utf8").replace(
      JSON.stringify(childFile),
      JSON.stringify(renamed),
    );
    writeFileSync(grandchildFile, text);
    expect(identifyOmpSession(grandchildFile, text)?.parent_session_id).toBe(CHILD);
  });

  it("falls back to the parent's name when a top-level parent file is gone", () => {
    rmSync(parentFile);
    expect(identifyOmpSession(childFile, head(childFile))?.parent_session_id).toBe(PARENT);
  });

  it("leaves a missing named subagent parent unknown instead of parsing its name", () => {
    const missing = join(sessions, FOLDER, STEM, "explore_code.jsonl");
    const text = readFileSync(grandchildFile, "utf8").replace(
      JSON.stringify(childFile),
      JSON.stringify(missing),
    );
    writeFileSync(grandchildFile, text);
    expect(identifyOmpSession(grandchildFile, text)?.parent_session_id).toBeUndefined();
  });

  it("leaves out pi's logs and the other JSONL omp keeps beside its sessions", () => {
    const pi = `{"type":"session","version":3,"id":"${PARENT}","timestamp":"t","cwd":"/r"}\n`;
    expect(identifyOmpSession(join(sessions, "x.jsonl"), pi)).toBeNull();
    const evidence = join(sessions, FOLDER, STEM, "TurnEvidence.jsonl");
    expect(identifyOmpSession(evidence, head(evidence))).toBeNull();
    expect(identifyOmpSession(join(sessions, "x.json"), head(parentFile))).toBeNull();
  });
});

describe("finding sessions", () => {
  it("sweeps every session and subagent session below the sessions folder", () => {
    const [path] = OMP_CAPTURE.sweep ?? [];
    expect(path?.resolve?.(host)).toBe(sessions);
    expect(path?.match(`${FOLDER}/${STEM}.jsonl`)).toBe(true);
    expect(path?.match(`${FOLDER}/${STEM}/Review/Review.Deep.jsonl`)).toBe(true);
  });

  it("sweeps subagents' sessions deeper than omp's default recursion allows", () => {
    // task.maxRecursionDepth 3 or more (or -1): a folder per generation below the parent. The
    // sweep reads a file at the depth its path has below the sessions folder.
    const [path] = OMP_CAPTURE.sweep ?? [];
    const generations = Array.from({ length: 12 }, (_, i) => `G${i}`);
    const relative = [FOLDER, STEM, ...generations, "Leaf.jsonl"].join("/");
    expect(path?.depths).toContain(relative.split("/").length);
    expect(path?.match(relative)).toBe(true);
  });

  it("locates a session by the id in its file's name", () => {
    expect(locateOmpSession(PARENT, host)).toBe(parentFile);
    expect(locateOmpSession("../etc", host)).toBeUndefined();
  });

  it("locates a subagent's session, at any depth, by the id in its header", () => {
    expect(locateOmpSession(CHILD, host)).toBe(childFile);
    expect(locateOmpSession(GRANDCHILD, host)).toBe(grandchildFile);
    expect(locateOmpSession("01a20000-0000-7000-8000-0000000000ff", host)).toBeUndefined();
  });
});

describe("installing", () => {
  it("writes pi's extension, named omp, into omp's extensions folder", async () => {
    const context = { ...host, command: ["/usr/local/bin/seshi"] };
    expect(await ompInstaller.detect(host)).toBe(true);
    const report = await ompInstaller.install(context);
    const file = join(home, ".omp", "agent", "extensions", "seshi.ts");
    expect(report.changed).toEqual([file]);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("seshi:omp-extension");
    expect(text).toContain('const AGENT = "omp";');
    expect(report.notes.join("\n")).toContain("restart omp");
    expect((await ompInstaller.status(context)).installed).toBe(true);
    await ompInstaller.uninstall(context);
    expect(existsSync(file)).toBe(false);
  });

  it("finds nothing to install without an omp agent folder", async () => {
    rmSync(join(home, ".omp"), { recursive: true });
    expect(await ompInstaller.detect(host)).toBe(false);
  });
});

describe("hooks", () => {
  it("takes the extension's payloads as omp's", () => {
    const stop = OMP_CAPTURE.hooks.find((h) => h.event === "SessionEnd");
    const parsed = stop?.parse(
      {
        session_id: CHILD,
        transcript_path: childFile,
        cwd: "/repo/app",
        parent_session: parentFile,
      },
      host,
    );
    expect(parsed?.captures).toEqual([
      {
        session_id: CHILD,
        transcript_path: childFile,
        cwd: "/repo/app",
        parent_session_id: PARENT,
        final: true,
      },
    ]);
    expect(() => stop?.parse({}, host)).toThrow(/^omp: /);
  });

  it("names a grandchild's parent from the parent's header, not its file's name", () => {
    const renamed = join(sessions, FOLDER, STEM, "explore_code.jsonl");
    renameSync(childFile, renamed);
    const stop = OMP_CAPTURE.hooks.find((h) => h.event === "Stop");
    const parsed = stop?.parse(
      { session_id: GRANDCHILD, transcript_path: grandchildFile, parent_session: renamed },
      host,
    );
    expect(parsed?.captures[0]?.parent_session_id).toBe(CHILD);
    rmSync(renamed);
    const missing = stop?.parse(
      { session_id: GRANDCHILD, transcript_path: grandchildFile, parent_session: renamed },
      host,
    );
    expect(missing?.captures[0]?.parent_session_id).toBeUndefined();
  });
});
