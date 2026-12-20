import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type CaptureAgent, type CaptureHost, hookHandler } from "@seshi/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extensionPath,
  identifyOmpSession,
  identifyPiSession,
  locateOmpSession,
  locatePiSession,
  OMP_CAPTURE,
  ompExtensionPath,
  ompInstaller,
  ompSessionsDir,
  PI_CAPTURE,
  piInstaller,
  piSessionsDir,
  sessionIdOfFile,
  UNKNOWN_COMMAND,
} from "./capture";
import {
  EXTENSION_MARKER,
  type ExtensionHost,
  OMP_EXTENSION_MARKER,
  OMP_HOST,
  PI_HOST,
  piExtension,
} from "./extension";

// These waits cover a real child process, which can take over a second to start on a Windows runner.
const SPAWNED = { timeout: 10_000 };
const TESTDATA = join(import.meta.dirname, "../testdata");
const payload = (name: string) =>
  JSON.parse(readFileSync(join(TESTDATA, "hooks", `${name}.json`), "utf8"));
const PARENT = "01a1ea89-0000-7000-8000-000000000001";
const FORK = "01a1ea8a-0000-7000-8000-000000000002";
const parentFile = join(
  TESTDATA,
  "sessions",
  "--repo-app--",
  `2026-11-17T09-00-00-000Z_${PARENT}.jsonl`,
);
const forkFile = join(
  TESTDATA,
  "sessions",
  "--repo-app--",
  `2026-11-17T09-05-00-000Z_${FORK}.jsonl`,
);

let home: string;
let host: CaptureHost;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seshi-pi-"));
  host = { env: {}, home, platform: "linux" };
});
// agent_end starts seshi without waiting for it, so a fake seshi can still be exiting when a
// test ends, and on Windows a running process holds its folder: wait for every one that
// logged a call (each logs its pid) to exit before removing the folder.
afterEach(async () => {
  const log = join(home, "calls.jsonl");
  const pids = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { pid?: number }).pid)
    : [];
  const running = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  await vi.waitFor(() => {
    expect(pids.filter((pid) => pid !== undefined && running(pid))).toEqual([]);
  }, 10_000);
  // Windows can hold the folder for a moment after pi's last process exits: removing it then
  // throws EBUSY, so try again for a few seconds.
  await vi.waitFor(() => rmSync(home, { recursive: true, force: true }), {
    timeout: 5_000,
    interval: 100,
  });
});

describe("pi's hooks, from seshi's extension (F9.2)", () => {
  it("captures the session after each agent run, with the parent a fork names", () => {
    expect(hookHandler(PI_CAPTURE, "Stop")?.parse(payload("Stop"), host)).toEqual({
      captures: [
        {
          session_id: FORK,
          transcript_path: payload("Stop").transcript_path,
          cwd: "/repo/app",
          parent_session_id: PARENT,
        },
      ],
    });
  });

  it("takes a parent named by its id, as Oh My Pi can name one", () => {
    const stop = { ...payload("Stop"), parent_session: PARENT };
    expect(hookHandler(PI_CAPTURE, "Stop")?.parse(stop, host)?.captures[0]).toMatchObject({
      session_id: FORK,
      parent_session_id: PARENT,
    });
    const odd = { ...payload("Stop"), parent_session: "/sessions/no-id-here.jsonl" };
    expect(hookHandler(PI_CAPTURE, "Stop")?.parse(odd, host)?.captures[0]).not.toHaveProperty(
      "parent_session_id",
    );
  });

  it("ends the session at SessionEnd, and needs a session id", () => {
    const end = hookHandler(PI_CAPTURE, "SessionEnd")?.parse(payload("Stop"), host);
    expect(end?.captures[0]).toMatchObject({ session_id: FORK, final: true });
    expect(() => hookHandler(PI_CAPTURE, "Stop")?.parse({ cwd: "/x" }, host)).toThrow("session_id");
  });

  it("turns /session-capture into a request, a status into an announcement", () => {
    const command = (prompt: string) =>
      hookHandler(PI_CAPTURE, "Command")?.parse({ session_id: "s1", cwd: "/w", prompt }, host);
    const which = { session_id: "s1", cwd: "/w" };
    expect(command("/session-capture off")).toEqual({
      captures: [],
      request: { action: "off", session: which },
    });
    expect(command("/session-capture on")?.request?.action).toBe("on");
    expect(command("/session-capture share")).toEqual({
      captures: [],
      request: { action: "share", session: which },
    });
    expect(command("/session-capture unshare")?.request?.action).toBe("unshare");
    expect(command("/session-capture")).toEqual({ captures: [], announce: which });
    // An argument it does not know changes nothing, and says so.
    expect(command("/session-capture pause 2h")).toEqual({ captures: [], say: UNKNOWN_COMMAND });
    expect(command("/session-capture of")?.say).toBe(UNKNOWN_COMMAND);
    expect(command("/session-capture status")).toEqual({ captures: [], announce: which });
    // An extension written before the rename sends its old name: only the words after it count.
    expect(command("/seshi off")?.request?.action).toBe("off");
    expect(hookHandler(PI_CAPTURE, "Command")?.reply?.("hi")).toEqual({ message: "hi" });
    // The extension asks and shows the answer itself, so a second ask moments later is answered.
    expect(hookHandler(PI_CAPTURE, "Command")?.repeatable).toBe(true);
    expect(hookHandler(OMP_CAPTURE, "Command")?.repeatable).toBe(true);
  });
});

describe("pi's session files", () => {
  it("are known by their header: id, folder, start, and a fork's parent", () => {
    expect(identifyPiSession(parentFile, readFileSync(parentFile, "utf8"))).toEqual({
      session_id: PARENT,
      cwd: "/repo/app",
      started_at: "2026-11-17T09:00:00.000Z",
    });
    expect(identifyPiSession(forkFile, readFileSync(forkFile, "utf8"))).toMatchObject({
      session_id: FORK,
      parent_session_id: PARENT,
    });
    expect(identifyPiSession("x.jsonl", '{"type":"message"}\n')).toBeNull();
    expect(identifyPiSession("x.jsonl", "not json")).toBeNull();
    expect(identifyPiSession("x.json", readFileSync(parentFile, "utf8"))).toBeNull();
    expect(sessionIdOfFile(parentFile)).toBe(PARENT);
    // A parent named by a file written on Windows, read anywhere; a subagent's task name is none.
    const windows = `C:\\Users\\me\\.pi\\agent\\sessions\\--C--app--\\2026-11-17T09-00-00-000Z_${PARENT}.jsonl`;
    expect(sessionIdOfFile(windows)).toBe(PARENT);
    expect(
      sessionIdOfFile(`C:\\s\\2026-11-17T09-00-00-000Z_${PARENT}\\audit_auth.jsonl`),
    ).toBeUndefined();
    const fork = JSON.stringify({
      type: "session",
      id: FORK,
      cwd: "/repo/app",
      parentSession: windows,
    });
    expect(identifyPiSession(forkFile, `${fork}\n`)).toMatchObject({ parent_session_id: PARENT });
  });

  it("leave Oh My Pi's in .omp to omp, and take its titled ones elsewhere, as Oh My Pi hands them over", () => {
    const title = JSON.stringify({ type: "title", title: "Fix the login", titleSource: "auto" });
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: FORK,
      timestamp: "2026-11-17T09:05:00.000Z",
      cwd: "/repo/app",
      parentSession: PARENT,
    });
    const head = `${title.padEnd(255)}\n${header}\n{"type":"message"}\n`;
    expect(identifyOmpSession(`x_${FORK}.jsonl`, head)).toEqual({
      session_id: FORK,
      cwd: "/repo/app",
      started_at: "2026-11-17T09:05:00.000Z",
      parent_session_id: PARENT,
    });
    // Only a first line can be the title: a title line further down is no header.
    expect(identifyOmpSession("x.jsonl", `{"type":"message"}\n${title}\n${header}\n`)).toBeNull();
    expect(identifyOmpSession("x.jsonl", `${title}\n{"type":"message"}\n`)).toBeNull();

    // Oh My Pi pointed at pi's folder runs pi's extension, whose hooks hand its files over as pi's;
    // in its own folder, they are only omp's.
    const own = join(home, ".omp", "agent", "sessions", "-repo-app");
    const pis = join(home, ".pi", "agent", "sessions", "--repo-app--");
    const files: [string, string, string[]][] = [
      [forkFile, readFileSync(forkFile, "utf8"), ["pi"]],
      [join(pis, `a_${FORK}.jsonl`), head, ["omp", "pi"]],
      [join(own, `a_${FORK}.jsonl`), head, ["omp"]],
      [join(own, `a_${FORK}.jsonl`), `${header}\n`, ["omp"]],
    ];
    for (const [path, text, agents] of files) {
      const takers = [PI_CAPTURE, OMP_CAPTURE].filter((a) => a.identify(path, text));
      expect(takers.map((a) => a.name).sort()).toEqual(agents);
    }
  });

  it("are found by id, where PI_CODING_AGENT_DIR or PI_CODING_AGENT_SESSION_DIR puts them", () => {
    const agentDir = join(home, "agent");
    cpSync(join(TESTDATA, "sessions"), join(agentDir, "sessions"), { recursive: true });
    const moved = { ...host, env: { PI_CODING_AGENT_DIR: agentDir } };
    expect(piSessionsDir(moved)).toBe(join(agentDir, "sessions"));
    expect(locatePiSession(FORK, moved)).toBe(
      join(agentDir, "sessions", "--repo-app--", `2026-11-17T09-05-00-000Z_${FORK}.jsonl`),
    );
    expect(locatePiSession("missing", moved)).toBeUndefined();
    expect(locatePiSession("../x", moved)).toBeUndefined();
    const sessions = { ...host, env: { PI_CODING_AGENT_SESSION_DIR: join(agentDir, "sessions") } };
    expect(locatePiSession(PARENT, sessions)).toContain(PARENT);
    expect(piSessionsDir(host)).toBe(join(home, ".pi", "agent", "sessions"));
  });

  it("are found in the session folder pi's settings name, where pi writes them flat", () => {
    const notes = join(home, "notes-pi");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    mkdirSync(notes);
    cpSync(forkFile, join(notes, `2026-11-17T09-05-00-000Z_${FORK}.jsonl`));
    writeFileSync(join(home, ".pi", "agent", "settings.json"), '{"sessionDir": "~/notes-pi"}');
    expect(piSessionsDir(host)).toBe(notes);
    expect(locatePiSession(FORK, host)).toBe(join(notes, `2026-11-17T09-05-00-000Z_${FORK}.jsonl`));
    // A relative one is per project (from each session's folder): not one place to look.
    writeFileSync(join(home, ".pi", "agent", "settings.json"), '{"sessionDir": "sessions"}');
    expect(piSessionsDir(host)).toBe(join(home, ".pi", "agent", "sessions"));
    writeFileSync(join(home, ".pi", "agent", "settings.json"), "{ broken");
    expect(piSessionsDir(host)).toBe(join(home, ".pi", "agent", "sessions"));
  });

  it("are what the sweep matches: in a folder per project, or flat in a folder set", () => {
    const [path] = PI_CAPTURE.sweep;
    expect(path?.match(`--repo-app--/2026-11-17T09-00-00-000Z_${PARENT}.jsonl`)).toBe(true);
    expect(path?.match(`2026-11-17T09-00-00-000Z_${PARENT}.jsonl`)).toBe(true);
    expect(path?.match("--repo-app--/notes.jsonl")).toBe(false);
    expect(path?.match(`a/b/2026-11-17T09-00-00-000Z_${PARENT}.jsonl`)).toBe(false);
    expect(PI_CAPTURE).toMatchObject({ encoding: "jsonl", chunkable: true, format: "pi" });
  });
});

describe("seshi capture install pi", () => {
  const context = () => ({ ...host, command: ["/opt/seshi/bin/seshi"] });

  it("writes the extension once, replaces only its own, and removes it", async () => {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    expect(piInstaller.detect(host)).toBe(true);
    const path = extensionPath(host);
    expect(await piInstaller.install(context())).toMatchObject({ changed: [path] });
    const text = readFileSync(path, "utf8");
    expect(text.startsWith(`// ${EXTENSION_MARKER} v4`)).toBe(true);
    expect(text).toContain('const SESHI = ["/opt/seshi/bin/seshi"];');
    expect(await piInstaller.install(context())).toEqual({ changed: [], notes: [] });
    expect(await piInstaller.status(context())).toMatchObject({ installed: true, notes: [] });

    const moved = { ...context(), command: ["/usr/local/bin/seshi"] };
    expect((await piInstaller.status(moved)).notes[0]).toContain("out of date");
    expect((await piInstaller.install(moved)).changed).toEqual([path]);

    expect(await piInstaller.uninstall(moved)).toEqual({ changed: [path], notes: [] });
    expect(existsSync(path)).toBe(false);
    expect(await piInstaller.status(moved)).toMatchObject({ installed: false });
  });

  it("leaves a seshi.ts that is someone else's alone", async () => {
    const path = extensionPath(host);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "export default function () {}\n");
    const report = await piInstaller.install(context());
    expect(report.changed).toEqual([]);
    expect(report.notes[0]).toContain("not seshi's");
    expect(await piInstaller.uninstall(context())).toEqual({ changed: [], notes: [] });
    expect(readFileSync(path, "utf8")).toBe("export default function () {}\n");
    expect(piInstaller.detect({ ...host, home: join(home, "nobody") })).toBe(false);
    expect(await piInstaller.plan?.(context())).toEqual({
      files: [],
      notes: [expect.stringContaining(`${path} is not seshi's`)],
    });
  });

  it("plans what install writes, writing nothing", async () => {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    const path = extensionPath(host);
    const plan = await piInstaller.plan?.(context());
    expect(existsSync(path)).toBe(false);
    expect(plan?.files.map((f) => [f.path, f.action])).toEqual([[path, "create"]]);
    expect(plan?.notes).toEqual([expect.stringContaining("restart pi")]);
    await piInstaller.install(context());
    expect(await piInstaller.plan?.(context())).toMatchObject({
      files: [{ path, action: "unchanged" }],
      notes: [],
    });
    const moved = { ...context(), command: ["/usr/local/bin/seshi"] };
    expect((await piInstaller.plan?.(moved))?.files[0]?.action).toBe("modify");
  });
});

describe("Oh My Pi", () => {
  const context = () => ({ ...host, command: ["/opt/seshi/bin/seshi"] });
  const title = JSON.stringify({ type: "title", v: 1, title: "", pad: " " });
  const header = JSON.stringify({ type: "session", version: 3, id: FORK, cwd: "/repo/app" });

  it("gets seshi's extension in its own folder, as agent omp", async () => {
    mkdirSync(join(home, ".omp", "agent"), { recursive: true });
    expect(ompInstaller.detect(host)).toBe(true);
    expect(piInstaller.detect(host)).toBe(false);
    const path = ompExtensionPath(host);
    expect(path).toBe(join(home, ".omp", "agent", "extensions", "seshi.ts"));
    expect(await ompInstaller.install(context())).toEqual({
      changed: [path],
      notes: [expect.stringContaining("restart Oh My Pi")],
    });
    const text = readFileSync(path, "utf8");
    expect(text.startsWith(`// ${OMP_EXTENSION_MARKER} v4`)).toBe(true);
    expect(text).toContain('const AGENT = "omp";');
    expect(text).toContain("const SHUTDOWN_TIMEOUT_MS = 1500;");
    expect(existsSync(extensionPath(host))).toBe(false);
    expect(await ompInstaller.status(context())).toMatchObject({ installed: true, notes: [] });
    expect(await ompInstaller.uninstall(context())).toEqual({ changed: [path], notes: [] });
    expect(existsSync(path)).toBe(false);
  });

  it("keeps its sessions where PI_CONFIG_DIR names its folder", () => {
    expect(ompSessionsDir(host)).toBe(join(home, ".omp", "agent", "sessions"));
    const renamed = { ...host, env: { PI_CONFIG_DIR: ".work-omp" } };
    expect(ompSessionsDir(renamed)).toBe(join(home, ".work-omp", "agent", "sessions"));
  });

  it("follows its profile, OMP_PROFILE else PI_PROFILE, to ~/.omp/profiles/<name>/agent", async () => {
    const work = join(home, ".omp", "profiles", "work", "agent");
    const standard = join(home, ".omp", "agent", "sessions");
    const sessions = (env: Record<string, string>) => ompSessionsDir({ ...host, env });
    expect(sessions({ OMP_PROFILE: "work" })).toBe(join(work, "sessions"));
    expect(sessions({ PI_PROFILE: "work" })).toBe(join(work, "sessions"));
    expect(sessions({ OMP_PROFILE: " work " })).toBe(join(work, "sessions"));
    // An empty OMP_PROFILE is the default profile, whatever PI_PROFILE says; so is a name Oh My
    // Pi refuses to start with.
    expect(sessions({ OMP_PROFILE: "", PI_PROFILE: "work" })).toBe(standard);
    expect(sessions({ OMP_PROFILE: "default" })).toBe(standard);
    expect(sessions({ OMP_PROFILE: "../work" })).toBe(standard);
    expect(sessions({ OMP_PROFILE: "work." })).toBe(standard);
    expect(sessions({ OMP_PROFILE: "work", PI_CONFIG_DIR: ".o" })).toBe(
      join(home, ".o", "profiles", "work", "agent", "sessions"),
    );
    // A profile's agent folder, which Oh My Pi sets as PI_CODING_AGENT_DIR for what it runs.
    expect(sessions({ OMP_PROFILE: "work", PI_CODING_AGENT_DIR: work })).toBe(
      join(work, "sessions"),
    );

    const profiled = { ...context(), env: { OMP_PROFILE: "work" } };
    mkdirSync(work, { recursive: true });
    expect(ompInstaller.detect(profiled)).toBe(true);
    expect(ompInstaller.detect(host)).toBe(false);
    expect((await ompInstaller.install(profiled)).changed).toEqual([
      join(work, "extensions", "seshi.ts"),
    ]);
    expect(ompExtensionPath(profiled)).toBe(join(work, "extensions", "seshi.ts"));

    // pi, given that folder as PI_CODING_AGENT_DIR, leaves its files to omp, title line or not.
    const file = join(work, "sessions", "-repo-app", `2026-12-15T20-43-50-950Z_${FORK}.jsonl`);
    mkdirSync(join(work, "sessions", "-repo-app"), { recursive: true });
    writeFileSync(file, `${header}\n`);
    expect(piSessionsDir({ ...host, env: { PI_CODING_AGENT_DIR: work } })).toBe(
      join(work, "sessions"),
    );
    expect(identifyPiSession(file, `${header}\n`)).toBeNull();
    expect(identifyOmpSession(file, `${header}\n`)).toMatchObject({ session_id: FORK });
  });

  it("keeps its sessions in $XDG_DATA_HOME/omp once that exists, or in PI_CODING_AGENT_SESSION_DIR", () => {
    const data = join(home, "data");
    const env = { XDG_DATA_HOME: data };
    const standard = join(home, ".omp", "agent", "sessions");
    expect(ompSessionsDir({ ...host, env })).toBe(standard);
    mkdirSync(join(data, "omp"), { recursive: true });
    expect(ompSessionsDir({ ...host, env })).toBe(join(data, "omp", "sessions"));
    expect(ompSessionsDir({ ...host, platform: "darwin", env })).toBe(
      join(data, "omp", "sessions"),
    );
    expect(ompSessionsDir({ ...host, platform: "win32", env })).toBe(standard);
    // Its extension stays in its agent folder.
    expect(ompExtensionPath({ ...host, env })).toBe(
      join(home, ".omp", "agent", "extensions", "seshi.ts"),
    );
    // A named profile moves there only once its own folder there exists.
    const work = { ...env, OMP_PROFILE: "work" };
    expect(ompSessionsDir({ ...host, env: work })).toBe(
      join(home, ".omp", "profiles", "work", "agent", "sessions"),
    );
    mkdirSync(join(data, "omp", "profiles", "work"), { recursive: true });
    expect(ompSessionsDir({ ...host, env: work })).toBe(
      join(data, "omp", "profiles", "work", "sessions"),
    );

    const shared = join(home, "shared");
    const set = { ...host, env: { ...work, PI_CODING_AGENT_SESSION_DIR: shared } };
    expect(ompSessionsDir(set)).toBe(shared);
    // pi writes its files straight into that folder too: each agent's sweep takes only its own.
    mkdirSync(shared);
    const file = join(shared, `2026-12-15T20-43-50-950Z_${FORK}.jsonl`);
    writeFileSync(file, `${title}\n${header}\n`);
    cpSync(parentFile, join(shared, basename(parentFile)));
    expect(locateOmpSession(FORK, set)).toBe(file);
    // As the sweep takes a file: matched, not left to another agent, and identified.
    const swept = (agent: CaptureAgent, by: CaptureHost) =>
      readdirSync(shared)
        .sort()
        .flatMap((name) => {
          const [path] = agent.sweep;
          const found = join(shared, name);
          const text = readFileSync(found, "utf8");
          if (!path?.match(name) || path.leaves?.(found, text, by)) return [];
          const info = agent.identify(found, text, by);
          return info ? [info.session_id] : [];
        });
    expect(swept(OMP_CAPTURE, set)).toEqual([FORK]);
    expect(swept(PI_CAPTURE, set)).toEqual([PARENT]);
    // A folder Oh My Pi's sweep does not cover is pi's alone, its titled files too.
    expect(swept(PI_CAPTURE, host)).toEqual([PARENT, FORK]);
  });

  it("knows its session files by the title line, or older ones by their folder", () => {
    const titled = `${title}\n${header}\n`;
    expect(identifyOmpSession(`/x/a_${FORK}.jsonl`, titled)).toMatchObject({ session_id: FORK });
    const older = join(home, ".omp", "agent", "sessions", "-repo-app", `a_${FORK}.jsonl`);
    expect(identifyOmpSession(older, `${header}\n`)).toMatchObject({ cwd: "/repo/app" });
    expect(identifyOmpSession(`/x/a_${FORK}.jsonl`, `${header}\n`)).toBeNull();
    // Outside `.omp` (a renamed PI_CONFIG_DIR, $XDG_DATA_HOME/omp), only where it keeps sessions
    // says so, which takes the host to know.
    const renamed = { ...host, env: { PI_CONFIG_DIR: ".work-omp" } };
    const there = join(home, ".work-omp", "agent", "sessions", "-repo-app", `a_${FORK}.jsonl`);
    expect(identifyOmpSession(there, `${header}\n`, renamed)).toMatchObject({ session_id: FORK });
    expect(identifyOmpSession(there, `${header}\n`)).toBeNull();
    expect(identifyOmpSession(`/x/a_${FORK}.jsonl`, `${header}\n`, renamed)).toBeNull();
    // In a session folder pi shares, a file without the title line is pi's.
    const shared = { ...host, env: { PI_CODING_AGENT_SESSION_DIR: join(home, "shared") } };
    const file = join(home, "shared", `2026-05-01T09-00-00-000Z_${FORK}.jsonl`);
    expect(identifyOmpSession(file, `${header}\n`, shared)).toBeNull();
    expect(identifyOmpSession(file, titled, shared)).toMatchObject({ session_id: FORK });
    // So in one with `.omp` in its path: pi's files there are pi's alone, not omp's as well.
    const dir = join(home, ".omp", "shared");
    const inOmp = { ...host, env: { PI_CODING_AGENT_SESSION_DIR: dir } };
    const pis = join(dir, `2026-05-01T09-00-00-000Z_${FORK}.jsonl`);
    expect(identifyOmpSession(pis, `${header}\n`, inOmp)).toBeNull();
    expect(identifyPiSession(pis, `${header}\n`, inOmp)).toMatchObject({ session_id: FORK });
    expect(PI_CAPTURE.sweep?.[0]?.leaves?.(pis, `${header}\n`, inOmp)).toBe(false);
    expect(identifyOmpSession(pis, titled, inOmp)).toMatchObject({ session_id: FORK });
    expect(PI_CAPTURE.sweep?.[0]?.leaves?.(pis, titled, inOmp)).toBe(true);
  });

  it("takes a file its own hook or pi's named as that agent's, wherever it is", () => {
    // pi's file in an `.omp` folder (PI_CODING_AGENT_DIR=~/.omp/agent), and an older Oh My Pi one
    // in a session folder it shares with pi: each sweep leaves them to the other agent.
    const inOmp = join(home, ".omp", "agent", "sessions", "--repo-app--", `a_${FORK}.jsonl`);
    const inShared = join(home, "shared", `a_${FORK}.jsonl`);
    const shared = { ...host, env: { PI_CODING_AGENT_SESSION_DIR: join(home, "shared") } };
    expect(identifyPiSession(inOmp, `${header}\n`)).toBeNull();
    expect(identifyOmpSession(inShared, `${header}\n`, shared)).toBeNull();
    for (const agent of [PI_CAPTURE, OMP_CAPTURE]) {
      for (const path of [inOmp, inShared]) {
        expect(agent.identifyFiled?.(path, `${header}\n`)).toMatchObject({ session_id: FORK });
      }
      expect(agent.identifyFiled?.(inShared, '{"type":"message"}\n')).toBeNull();
    }
  });

  it("works out where pi and Oh My Pi keep sessions once for a run of files, and again for the next", async () => {
    const data = join(home, "data");
    const xdg = { ...host, env: { XDG_DATA_HOME: data } };
    const file = join(data, "omp", "sessions", "-repo-app", `a_${FORK}.jsonl`);
    expect(identifyOmpSession(file, `${header}\n`, xdg)).toBeNull();
    // `omp config init-xdg` moves its sessions while a run goes on: the run keeps its folders.
    mkdirSync(join(data, "omp"), { recursive: true });
    expect(identifyOmpSession(file, `${header}\n`, xdg)).toBeNull();
    await Promise.resolve();
    expect(identifyOmpSession(file, `${header}\n`, xdg)).toMatchObject({ session_id: FORK });
  });

  it("is swept in a folder per project or a session folder set, subagents in their parent's", () => {
    const [path] = OMP_CAPTURE.sweep;
    const session = `2026-12-15T20-43-50-950Z_${FORK}`;
    expect(path?.match(`-repo-app/${session}.jsonl`)).toBe(true);
    expect(path?.match(`-repo-app/${session}/explore-1.jsonl`)).toBe(true);
    // Each generation of subagents a folder further down, eight of them, as Oh My Pi names them.
    let folder = `-repo-app/${session}`;
    let id = "";
    for (let generation = 1; generation <= 8; generation++) {
      id = id ? `${id}.read-${generation}` : "explore-1";
      const file = `${folder}/${id}.jsonl`;
      expect(path?.match(file)).toBe(true);
      expect(path?.depths).toContain(file.split("/").length);
      folder = `${folder}/${id}`;
    }
    expect(path?.depths).not.toContain(`${folder}/x.jsonl`.split("/").length);
    // Below a project's folder, only into the folder beside a session's or a subagent's file.
    const enters = (relative: string, ...beside: string[]) =>
      path?.enters?.(relative, new Set(beside));
    expect(enters("-repo-app")).toBe(true);
    expect(enters(`-repo-app/${session}`, `${session}.jsonl`, session)).toBe(true);
    expect(enters(`-repo-app/${session}/explore-1`, "explore-1.jsonl", "explore-1")).toBe(true);
    expect(enters(`-repo-app/${session}/artifacts`, "explore-1.jsonl", "artifacts")).toBe(false);
    expect(enters(`-repo-app/${session}`, session)).toBe(false);
    expect(enters(`${session}/explore-1`, "explore-1.jsonl")).toBe(true);
    expect(path?.match(`${session}.jsonl`)).toBe(true);
    expect(path?.match(`${session}/explore-1.jsonl`)).toBe(true);
    expect(path?.match("-repo-app/notes.jsonl")).toBe(false);
    expect(path?.match("notes.jsonl")).toBe(false);
    expect(OMP_CAPTURE).toMatchObject({ name: "omp", format: "omp", chunkable: true });
  });

  it("reads a parent's id from its file when the file is a subagent's, named for its agent", () => {
    const session = join(home, ".omp", "agent", "sessions", "-repo-app", `2026-12-15_${PARENT}`);
    mkdirSync(session, { recursive: true });
    const sub = join(session, "explore-1.jsonl");
    writeFileSync(
      sub,
      `${title}\n${JSON.stringify({ type: "session", id: "sub-1", parentSession: PARENT })}\n`,
    );
    const nested = JSON.stringify({ type: "session", id: "sub-2", parentSession: sub });
    expect(
      identifyOmpSession(join(session, "explore-1", "read-2.jsonl"), `${title}\n${nested}\n`),
    ).toMatchObject({
      session_id: "sub-2",
      parent_session_id: "sub-1",
      // Where the history finds its parent, which no file name says.
      parent_path: sub,
    });
    const stop = { ...payload("Stop"), parent_session: sub };
    expect(hookHandler(OMP_CAPTURE, "Stop")?.parse(stop, host)?.captures[0]).toMatchObject({
      parent_session_id: "sub-1",
    });
    const gone = { ...payload("Stop"), parent_session: join(session, "gone.jsonl") };
    expect(hookHandler(OMP_CAPTURE, "Stop")?.parse(gone, host)?.captures[0]).not.toHaveProperty(
      "parent_session_id",
    );
  });

  it("reads a parent named by a subagent's file, whose task name may hold `_`, for its id", () => {
    // A session folder set, where a subagent's file is one folder below its session's.
    const shared = join(home, "shared");
    const session = join(shared, `2026-12-15T20-43-50-950Z_${PARENT}`);
    mkdirSync(session, { recursive: true });
    const sub = join(session, "audit_auth.jsonl");
    writeFileSync(
      sub,
      `${title}\n${JSON.stringify({ type: "session", id: "sub-1", parentSession: PARENT })}\n`,
    );
    expect(sessionIdOfFile(sub)).toBeUndefined();
    const nested = JSON.stringify({ type: "session", id: "sub-2", parentSession: sub });
    expect(
      identifyOmpSession(join(session, "audit_auth", "scan_deps.jsonl"), `${title}\n${nested}\n`),
    ).toMatchObject({ session_id: "sub-2", parent_session_id: "sub-1" });
    const stop = { ...payload("Stop"), parent_session: sub };
    expect(hookHandler(OMP_CAPTURE, "Stop")?.parse(stop, host)?.captures[0]).toMatchObject({
      parent_session_id: "sub-1",
    });
    const gone = { ...payload("Stop"), parent_session: join(session, "gone_auth.jsonl") };
    expect(hookHandler(OMP_CAPTURE, "Stop")?.parse(gone, host)?.captures[0]).not.toHaveProperty(
      "parent_session_id",
    );
    // Nor is it found as session `auth`.
    const set = { ...host, env: { PI_CODING_AGENT_SESSION_DIR: shared } };
    expect(locateOmpSession("auth", set)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "does not open a parent named by a FIFO, which would wait for a writer",
    () => {
      const fifo = join(home, "parent.jsonl");
      execFileSync("mkfifo", [fifo]);
      const stop = { ...payload("Stop"), parent_session: fifo };
      expect(hookHandler(OMP_CAPTURE, "Stop")?.parse(stop, host)?.captures[0]).not.toHaveProperty(
        "parent_session_id",
      );
    },
  );

  it("finds a session by id in its own folder, and takes its hooks' payloads", () => {
    const folder = join(home, ".omp", "agent", "sessions", "-repo-app");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `2026-12-15T20-43-50-950Z_${FORK}.jsonl`);
    writeFileSync(file, `${title}\n${header}\n`);
    expect(locateOmpSession(FORK, host)).toBe(file);
    expect(locatePiSession(FORK, host)).toBeUndefined();
    const stop = hookHandler(OMP_CAPTURE, "Stop")?.parse(payload("Stop"), host);
    expect(stop?.captures[0]).toMatchObject({ session_id: FORK, parent_session_id: PARENT });
  });
});

/** The extension as pi loads it, run against a stand-in for pi's API and a stand-in seshi that
 * records each call. */
describe("the pi extension", () => {
  const FAKE_SESHI = `
const { appendFileSync } = require("node:fs");
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  appendFileSync(process.env.FAKE_SESHI_LOG, JSON.stringify({ args, input, inherited: process.env.SESHI_SESSION_ID ?? null, color: process.env.NO_COLOR ?? null, agentDir: process.env.PI_CODING_AGENT_DIR ?? null, profiles: [process.env.OMP_PROFILE ?? null, process.env.PI_PROFILE ?? null], pid: process.pid }) + "\\n");
  if (args[0] === "statusline") process.stdout.write("Session Capture ◉\\n");
  if (args[0] === "hook" && args[2] === "Command") process.stdout.write(JSON.stringify({ message: "Session Capture ⏸ · turned off for this session" }) + "\\n");
});
`;

  interface Call {
    args: string[];
    input: string;
    inherited: string | null;
    color: string | null;
    agentDir: string | null;
    profiles: (string | null)[];
  }

  async function load(app: ExtensionHost = PI_HOST) {
    const fake = join(home, "fake-seshi.cjs");
    writeFileSync(fake, FAKE_SESHI);
    const log = join(home, "calls.jsonl");
    const file = join(home, "extension", "seshi.ts");
    mkdirSync(join(home, "extension"), { recursive: true });
    writeFileSync(file, piExtension([process.execPath, fake], app));
    const module = (await import(pathToFileURL(file).href)) as {
      default: (pi: unknown) => void;
    };
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => unknown }>();
    module.default({
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
      registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => unknown }) =>
        commands.set(name, def),
    });
    const status: (string | undefined)[] = [];
    const notes: string[] = [];
    const ctx = (file: string | undefined, hasUI = true) => ({
      cwd: home,
      hasUI,
      sessionManager: {
        getSessionFile: () => file,
        getSessionId: () => FORK,
        getHeader: () => ({ type: "session", id: FORK, parentSession: parentFile }),
      },
      ui: {
        setStatus: (_key: string, text: string | undefined) => status.push(text),
        notify: (message: string) => notes.push(message),
      },
    });
    const calls = (): Call[] =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as Call)
        : [];
    return { handlers, commands, ctx, calls, status, notes, log };
  }

  let saved: string | undefined;
  let savedAgentDir: string | undefined;
  const agentDir = "/home/dev/agent";
  beforeEach(() => {
    saved = process.env.FAKE_SESHI_LOG;
    savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.SESHI_SESSION_ID = "the-claude-code-session-pi-was-started-in";
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.FAKE_SESHI_LOG;
    else process.env.FAKE_SESHI_LOG = saved;
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    delete process.env.SESHI_SESSION_ID;
  });

  it("hands each agent run and the session's end to seshi hook pi", async () => {
    const pi = await load();
    process.env.FAKE_SESHI_LOG = pi.log;
    expect([...pi.handlers.keys()].sort()).toEqual([
      "agent_end",
      "session_shutdown",
      "session_start",
    ]);
    // agent_end does not wait for seshi; the session's end does.
    expect(pi.handlers.get("agent_end")?.({}, pi.ctx(forkFile))).toBeUndefined();
    await pi.handlers.get("session_shutdown")?.({ reason: "quit" }, pi.ctx(forkFile));
    expect(pi.calls().map((c) => c.args)).toContainEqual(["hook", "pi", "SessionEnd"]);
    await vi.waitFor(() => expect(pi.calls()).toHaveLength(3), SPAWNED);
    const hooks = pi.calls().filter((c) => c.args[0] === "hook");
    expect(hooks.map((c) => c.args[2]).sort()).toEqual(["SessionEnd", "Stop"]);
    expect(JSON.parse(hooks[0]?.input ?? "")).toEqual({
      session_id: FORK,
      transcript_path: forkFile,
      cwd: home,
      parent_session: parentFile,
    });
    // A Claude Code shell's SESHI_SESSION_ID names that session, not pi's.
    expect(pi.calls().every((c) => c.inherited === null)).toBe(true);
    // pi's folder, wherever it was moved, is seshi's to find pi's sessions in.
    expect(pi.calls().every((c) => c.agentDir === agentDir)).toBe(true);
  });

  it("hands Oh My Pi's session end to seshi hook omp, without a named profile's folders", async () => {
    const omp = await load(OMP_HOST);
    process.env.FAKE_SESHI_LOG = omp.log;
    // The default profile leaves the person's PI_CODING_AGENT_DIR as it is.
    await omp.handlers.get("session_shutdown")?.({}, omp.ctx(forkFile));
    // A named profile sets its own, and its name, for what it runs.
    const profiled = { OMP_PROFILE: "work", PI_PROFILE: "work", PI_CODING_AGENT_DIR: "/w/agent" };
    Object.assign(process.env, profiled);
    try {
      await omp.handlers.get("session_shutdown")?.({}, omp.ctx(forkFile));
    } finally {
      delete process.env.OMP_PROFILE;
      delete process.env.PI_PROFILE;
      process.env.PI_CODING_AGENT_DIR = agentDir;
    }
    expect(omp.calls().map((c) => c.args)).toEqual([
      ["hook", "omp", "SessionEnd"],
      ["hook", "omp", "SessionEnd"],
    ]);
    expect(omp.calls().map((c) => [c.agentDir, ...c.profiles])).toEqual([
      [agentDir, null, null],
      [null, null, null],
    ]);
  });

  it("does not end the session on /reload, which restarts only the extensions", async () => {
    const pi = await load();
    process.env.FAKE_SESHI_LOG = pi.log;
    await pi.handlers.get("session_shutdown")?.({ reason: "reload" }, pi.ctx(forkFile));
    await pi.handlers.get("session_shutdown")?.({ reason: "new" }, pi.ctx(forkFile));
    expect(pi.calls().map((c) => c.args)).toEqual([["hook", "pi", "SessionEnd"]]);
  });

  it("shows seshi's status line in the footer, without colour", async () => {
    const pi = await load();
    process.env.FAKE_SESHI_LOG = pi.log;
    await pi.handlers.get("session_start")?.({ reason: "startup" }, pi.ctx(forkFile));
    await vi.waitFor(() => expect(pi.status).toEqual(["Session Capture ◉"]), SPAWNED);
    const [call] = pi.calls();
    expect(call?.args).toEqual(["statusline", "--agent", "pi"]);
    expect(JSON.parse(call?.input ?? "")).toEqual({ session_id: FORK, cwd: home });
    expect(call?.color).toBe("1");
  });

  it("runs /session-capture through seshi and shows what it said", async () => {
    const pi = await load();
    process.env.FAKE_SESHI_LOG = pi.log;
    await pi.commands.get("session-capture")?.handler("off", pi.ctx(forkFile));
    expect(pi.notes).toEqual(["Session Capture ⏸ · turned off for this session"]);
    const [command] = pi.calls();
    expect(command?.args).toEqual(["hook", "pi", "Command"]);
    expect(JSON.parse(command?.input ?? "").prompt).toBe("/session-capture off");
  });

  it("does nothing for a session pi keeps no file for, and draws nothing without a UI", async () => {
    const pi = await load();
    process.env.FAKE_SESHI_LOG = pi.log;
    await pi.handlers.get("agent_end")?.({}, pi.ctx(undefined));
    await pi.handlers.get("session_start")?.({}, pi.ctx(forkFile, false));
    await pi.handlers.get("agent_end")?.({}, pi.ctx(forkFile, false));
    await vi.waitFor(() => expect(pi.calls()).toHaveLength(1), SPAWNED);
    expect(pi.calls()[0]?.args).toEqual(["hook", "pi", "Stop"]);
    // The session with no file clears the footer; the one without a UI draws nothing.
    expect(pi.status).toEqual([undefined]);
  });

  it("gives up quietly when seshi is missing", async () => {
    const file = join(home, "missing.ts");
    writeFileSync(file, piExtension([join(home, "no-such-seshi")]));
    const module = (await import(pathToFileURL(file).href)) as { default: (pi: unknown) => void };
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    module.default({ on: (n: string, f: never) => handlers.set(n, f), registerCommand: () => {} });
    const status: unknown[] = [];
    await expect(
      handlers.get("session_shutdown")?.(
        { reason: "quit" },
        {
          cwd: home,
          hasUI: true,
          sessionManager: {
            getSessionFile: () => forkFile,
            getSessionId: () => FORK,
            getHeader: () => undefined,
          },
          ui: { setStatus: (_k: string, t: unknown) => status.push(t), notify: () => {} },
        },
      ),
    ).resolves.toBeUndefined();
    await handlers.get("session_start")?.(
      {},
      {
        cwd: home,
        hasUI: true,
        sessionManager: {
          getSessionFile: () => forkFile,
          getSessionId: () => FORK,
          getHeader: () => undefined,
        },
        ui: { setStatus: (_k: string, t: unknown) => status.push(t), notify: () => {} },
      },
    );
    await vi.waitFor(() => expect(status).toEqual([undefined]), SPAWNED);
  });
});
