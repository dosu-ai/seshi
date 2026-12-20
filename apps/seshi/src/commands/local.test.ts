import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { cliConfigPath } from "@seshi/config";
import { defaultIndexPath } from "@seshi/search";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "../cli/exit";
import type { Assets } from "../explore/assets";
import { TOKEN_HEADER } from "../explore/server";
import { INTEGRATIONS } from "../integrations";
import {
  buildSampleTranscript,
  SAMPLE_AGENT,
  SAMPLE_PLANTED_SECRET,
  SAMPLE_SEARCH_TERM,
  SAMPLE_SESSION_ID,
  sampleRawSecrets,
} from "../local/sample";
import {
  acquireInstanceLock,
  defaultRealStoreDir,
  type LocalMeta,
  localDataDir,
  localStoreDir,
  pathWithin,
  readLocalCredentials,
  readLocalMeta,
  readLockInfo,
  sandboxEnv,
  sandboxLayout,
  validateResetTarget,
  writeLocalMeta,
} from "../local/sandbox";
import { main } from "../main";
import { pathsOf } from "./capture-host";
import type { CommandContext } from "./index";
import { parseLocalArgs, passthroughProblem, type RunningLocal, startLocalInstance } from "./local";
import { MCP_PROMPT } from "./next-steps";

const FAKE_ASSETS: Assets = {
  index: '<!doctype html><html><body><script src="/app.js"></script></body></html>',
  files: new Map([
    ["/app.js", { body: new TextEncoder().encode("console.log('ok');"), type: "text/javascript" }],
  ]),
};

const DEAD_PID = 99999999;

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out.sort();
}

/** A directory link that needs no admin rights on Windows (a junction there). */
function dirLink(target: string, link: string): void {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

/** A TOML basic string (JSON's escapes are TOML's), so Windows backslashes survive. */
const toml = (value: string) => JSON.stringify(value);

function freshMeta(seeded = false): LocalMeta {
  return {
    schema: "seshi/local/1",
    created_at: new Date().toISOString(),
    seshi_version: "0.32.0",
    owner: "tester",
    sample_session_id: SAMPLE_SESSION_ID,
    sample_seeded: seeded,
  };
}

function deadLock(instanceId = "dead"): string {
  return JSON.stringify({
    pid: DEAD_PID,
    instance_id: instanceId,
    started_at: "2020-01-01T00:00:00Z",
  });
}

describe("seshi local", () => {
  let root: string;
  let fakeHome: string;
  let sandboxDir: string;
  const openInstances: RunningLocal[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "seshi-local-test-"));
    fakeHome = join(root, "home");
    sandboxDir = join(root, "sandbox");
    mkdirSync(fakeHome, { recursive: true });
  });

  afterEach(async () => {
    while (openInstances.length > 0) {
      const running = openInstances.pop();
      if (running) await running.close();
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** The PATH without folders that hold an agent's binary: capture counts an agent on the PATH
   * as installed, and these tests decide which agents a machine has by its fake home. */
  function pathWithoutAgents(path: string | undefined): string | undefined {
    if (path === undefined) return undefined;
    const sep = process.platform === "win32" ? ";" : ":";
    return path
      .split(sep)
      .filter(
        (dir) =>
          ![
            "claude",
            "claude.exe",
            "claude.cmd",
            "copilot",
            "copilot.exe",
            "copilot.cmd",
            "agy",
            "agy.exe",
            "agy.cmd",
          ].some((n) => existsSync(join(dir, n))),
      )
      .join(sep);
  }

  function baseEnv(
    extra: Record<string, string | undefined> = {},
  ): Record<string, string | undefined> {
    return {
      PATH: pathWithoutAgents(process.env.PATH),
      SystemRoot: process.env.SystemRoot,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      APPDATA: join(fakeHome, "AppData", "Roaming"),
      LOCALAPPDATA: join(fakeHome, "AppData", "Local"),
      XDG_CONFIG_HOME: join(fakeHome, ".config"),
      XDG_STATE_HOME: join(fakeHome, ".local", "state"),
      XDG_CACHE_HOME: join(fakeHome, ".cache"),
      XDG_DATA_HOME: join(fakeHome, ".local", "share"),
      USER: "tester",
      SESHI_KEYCHAIN: "false",
      ...extra,
    };
  }

  /** The real CLI config file for `env`, wherever this platform keeps it. */
  function realConfigFile(env: Record<string, string | undefined> = baseEnv()): string {
    return cliConfigPath({ env, home: fakeHome, platform: process.platform });
  }

  function makeCtx(
    argv: string[],
    env: Record<string, string | undefined> = baseEnv(),
  ): { ctx: CommandContext; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CommandContext = {
      argv,
      env,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      integrations: async () => INTEGRATIONS,
      tty: { stdout: false, stdin: false },
    };
    return { ctx, out, err };
  }

  async function runCli(
    argv: string[],
    env: Record<string, string | undefined> = baseEnv(),
    options: Partial<Parameters<typeof main>[1]> = {},
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, {
      env,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      integrations: async () => INTEGRATIONS,
      tty: { stdout: false, stdin: false },
      ...options,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  /** Start a sandbox in `dir` and stop its page, leaving the data. */
  async function startAndStop(dir: string, env = baseEnv()) {
    const { ctx } = makeCtx([], env);
    const outcome = await startLocalInstance(ctx, { dir, assets: FAKE_ASSETS });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("start failed");
    await outcome.running.close();
    return outcome.running;
  }

  it("parses arguments cleanly", () => {
    expect(parseLocalArgs([])).toEqual({ kind: "start", open: true, json: false });
    expect(parseLocalArgs(["--port", "7210", "--no-open", "--dir", "/tmp/x"])).toEqual({
      kind: "start",
      dir: "/tmp/x",
      port: 7210,
      open: false,
      json: false,
    });
    expect(parseLocalArgs(["capture", "--yes", "--json"])).toEqual({
      kind: "capture",
      yes: true,
      json: true,
    });
    expect(parseLocalArgs(["--dir", "/tmp/x", "sessions", "ls", "--json"])).toEqual({
      kind: "passthrough",
      dir: "/tmp/x",
      command: "sessions",
      argv: ["ls", "--json"],
    });
    expect(parseLocalArgs(["capture", "--yes", "--backfill", "30d"])).toEqual({
      kind: "capture",
      yes: true,
      json: false,
      backfill: "30d",
    });
    expect(parseLocalArgs(["capture", "--backfill=7d", "--json"])).toMatchObject({
      backfill: "7d",
    });
    expect(parseLocalArgs(["capture", "--no-backfill"])).toMatchObject({ noBackfill: true });
    expect(parseLocalArgs(["capture", "--backfill", "all"])).toMatchObject({ backfill: "all" });
    expect(parseLocalArgs(["capture", "--backfill", "lots"])).toContain("duration");
    expect(parseLocalArgs(["capture", "--backfill"])).toContain("duration");
    expect(parseLocalArgs(["capture", "--backfill", "7d", "--no-backfill"])).toContain("conflict");
    expect(parseLocalArgs(["reset", "--backfill", "7d"])).toContain("unknown option");
    expect(parseLocalArgs(["--port", "99999"])).toContain("0–65535");
    expect(parseLocalArgs(["--yes"])).toContain("--yes");
  });

  it("forwards only sandbox-local commands and flags", () => {
    for (const [command, argv] of [
      ["sessions", ["ls", "--json"]],
      ["sessions", ["rm", SAMPLE_AGENT, SAMPLE_SESSION_ID, "--yes"]],
      ["sessions", ["export", `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`]],
      ["sessions", ["export", `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`, "--format", "otlp"]],
      ["search", ["pool timeout"]],
      ["redact", ["test", "--text", "-", "--json"]],
      ["config", ["show"]],
      ["store", ["check"]],
      ["doctor", []],
    ] as const) {
      expect(passthroughProblem(command, argv), `${command} ${argv.join(" ")}`).toBeUndefined();
    }
    for (const [command, argv, flag] of [
      ["search", ["x", "--server", "https://team.example.invalid"], "--server"],
      ["sessions", ["ls", "--server=https://team.example.invalid"], "--server"],
      ["sessions", ["export", `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`, "-o", "/tmp/out.json"], "-o"],
      ["sessions", ["export", `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`, "-o/tmp/out.json"], "-o"],
      [
        "sessions",
        ["export", `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`, "-yo", "/tmp/out.json"],
        "-o",
      ],
      [
        "sessions",
        ["export", `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`, "--output", "/tmp/out.json"],
        "--output",
      ],
      [
        "sessions",
        ["export", `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`, "--output=/tmp/out.json"],
        "--output",
      ],
      ["doctor", ["--config", "/etc/seshi/seshi.toml"], "--config"],
      ["config", ["show", "--config=/tmp/seshi.toml"], "--config"],
      ["search", ["x", "--set", "search.path=/tmp/x.sqlite"], "--set"],
      ["redact", ["test", "--set=redaction.packs=[]"], "--set"],
    ] as const) {
      expect(passthroughProblem(command, argv)).toContain(flag);
    }
    expect(passthroughProblem("redact", ["backfill", "--all"])).toContain("redact backfill");
    expect(passthroughProblem("redact", ["sweep"])).toContain("redact sweep");
    expect(passthroughProblem("redact", ["--json"])).toContain("redact test");
  });

  it("gives the sandbox no agent session folder from outside it", () => {
    const outside = {
      PI_CODING_AGENT_SESSION_DIR: "/s",
      DEVIN_SESSIONS_DIR: "/d",
      OPENCODE_DB: "/o.db",
      PATH: "/bin",
    };
    const env = sandboxEnv(outside, sandboxLayout(sandboxDir));
    expect([env.PI_CODING_AGENT_SESSION_DIR, env.DEVIN_SESSIONS_DIR, env.OPENCODE_DB]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("gives the sandbox no agent folder override, Copilot's included", () => {
    const env = sandboxEnv(
      {
        CODEX_HOME: "/c",
        COPILOT_HOME: "/p",
        CLAUDE_CONFIG_DIR: "/k",
        PI_CODING_AGENT_SESSION_DIR: "/s",
        GROK_HOME: "/g",
        PATH: "/bin",
      },
      sandboxLayout(sandboxDir),
    );
    expect([
      env.CODEX_HOME,
      env.COPILOT_HOME,
      env.CLAUDE_CONFIG_DIR,
      env.PI_CODING_AGENT_SESSION_DIR,
      env.GROK_HOME,
    ]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(env.PATH).toBe("/bin");
  });

  it("starts an isolated sandbox, keeps SQLite inside the sandbox, stores & redacts the sample, and serves Explore", async () => {
    const env = baseEnv({
      SESHI_SERVER: "https://team.example.invalid",
      SESHI_TEST_UNKNOWN_SETTING: "should-be-stripped",
      CLAUDE_CONFIG_DIR: join(fakeHome, ".claude-custom"),
    });
    const { ctx } = makeCtx([], env);
    const outcome = await startLocalInstance(ctx, { dir: sandboxDir, assets: FAKE_ASSETS });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    openInstances.push(outcome.running);

    const { running } = outcome;
    expect(running.resumed).toBe(false);
    expect(running.sample.state).toBe("stored");
    expect(running.sample.records ?? 0).toBeGreaterThan(10);
    expect(running.sample.redaction_total ?? 0).toBeGreaterThanOrEqual(5);
    expect(running.sample.redaction_counts?.["aws-access-key"]).toBeGreaterThanOrEqual(1);
    expect(running.sample.redaction_counts?.["sensitive-file"]).toBeGreaterThanOrEqual(1);
    expect(running.sample.search_hits).toBeGreaterThanOrEqual(1);
    expect(running.url).toContain(`#s/${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`);

    // Zero writes outside sandboxDir (outer XDG_*, %APPDATA%, %LOCALAPPDATA%, ~/Library/Caches).
    expect(walkFiles(fakeHome)).toEqual([]);

    // The SQLite index lives where the sandbox's environment puts it, inside sandboxDir.
    const searchDir = dirname(
      defaultIndexPath({
        deployment: "seshi",
        env: sandboxEnv(env, running.layout),
        home: running.layout.home,
      }),
    );
    expect(pathWithin(searchDir, sandboxDir)).toBe(true);
    expect(walkFiles(searchDir).some((f) => f.endsWith(".sqlite"))).toBe(true);

    // Zero raw planted secrets anywhere in the bucket or the search index.
    const rawSecrets = sampleRawSecrets();
    for (const dir of [running.layout.bucket, searchDir]) {
      for (const file of walkFiles(dir)) {
        const content = readFileSync(file, "latin1");
        for (const secret of rawSecrets) {
          expect(content, `${file} leaked ${secret}`).not.toContain(secret);
        }
      }
    }

    // Explore API enforces auth and serves the sample detail + redacted rows.
    const port = running.explore.server.port;
    const token = running.explore.server.token;
    const unauth = await fetch(`http://127.0.0.1:${port}/api/sessions`);
    expect(unauth.status).toBe(401);

    const listRes = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
      headers: { [TOKEN_HEADER]: token },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { sessions: { session_id: string }[] };
    expect(listJson.sessions.map((s) => s.session_id)).toContain(SAMPLE_SESSION_ID);

    const recRes = await fetch(
      `http://127.0.0.1:${port}/api/sessions/${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}/records?filter=redacted`,
      { headers: { [TOKEN_HEADER]: token } },
    );
    expect(recRes.status).toBe(200);
    const recJson = (await recRes.json()) as { rows: unknown[]; total: number };
    expect(recJson.total).toBeGreaterThan(0);

    // Stop page, then verify CLI pass-through commands still work while stopped!
    await running.close();

    const searchHit = await runCli(
      ["local", "--dir", sandboxDir, "search", SAMPLE_SEARCH_TERM, "--json"],
      env,
    );
    expect(searchHit.code).toBe(EXIT.ok);
    expect(JSON.parse(searchHit.out).results.length).toBe(1);

    const searchMiss = await runCli(
      ["local", "--dir", sandboxDir, "search", SAMPLE_PLANTED_SECRET, "--json"],
      env,
    );
    expect(searchMiss.code).toBe(EXIT.ok);
    expect(JSON.parse(searchMiss.out).results.length).toBe(0);

    const readRes = await runCli(
      [
        "local",
        "--dir",
        sandboxDir,
        "sessions",
        "read",
        `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`,
        "--json",
      ],
      env,
    );
    expect(readRes.code).toBe(EXIT.ok);
    expect(readRes.out).toContain("[redacted:sensitive-file]");
    for (const secret of rawSecrets) {
      expect(readRes.out).not.toContain(secret);
    }
    expect(walkFiles(fakeHome)).toEqual([]);
  });

  it("round-trips a sandbox whose folder name has a space and a # through its file:// URL", async () => {
    const env = baseEnv();
    const oddDir = join(root, "sandbox #1");
    const running = await startAndStop(oddDir, env);
    expect(running.layout.bucketUrl).toContain("sandbox%20%231");
    expect(localStoreDir(running.layout.bucketUrl)).toBe(running.layout.bucket);

    const listed = await runCli(["local", "--dir", oddDir, "sessions", "ls", "--json"], env);
    expect(listed.code).toBe(EXIT.ok);
    expect(listed.out).toContain(SAMPLE_SESSION_ID);

    const resumed = await startAndStop(oddDir, env);
    expect(resumed.resumed).toBe(true);

    // The real config naming that bucket by its encoded URL still protects it from reset.
    const cfg = realConfigFile(env);
    mkdirSync(dirname(cfg), { recursive: true });
    writeFileSync(
      cfg,
      `[serverless]\nurl = ${toml(running.layout.bucketUrl)}\nowner = "tester"\n`,
      { mode: 0o600 },
    );
    const refused = await runCli(["local", "reset", "--dir", oddDir, "--yes"], env);
    expect(refused.code).toBe(EXIT.conflict);
    expect(existsSync(oddDir)).toBe(true);
    rmSync(cfg);
    const reset = await runCli(["local", "reset", "--dir", oddDir, "--yes"], env);
    expect(reset.code).toBe(EXIT.ok);
    expect(existsSync(oddDir)).toBe(false);
  });

  it("handles second run persistence, fresh viewer token, aged sample, and honors tombstone in Explore", async () => {
    const env = baseEnv();
    const { ctx } = makeCtx([], env);

    const first = await startLocalInstance(ctx, { dir: sandboxDir, assets: FAKE_ASSETS });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const token1 = first.running.explore.server.token;
    await first.running.close();

    // Artificially age created_at by 30 days — Explore must still list the sample.
    const layout = sandboxLayout(sandboxDir);
    const meta = readLocalMeta(layout.metaFile);
    expect(meta).toBeDefined();
    if (meta) {
      writeLocalMeta(layout.metaFile, {
        ...meta,
        created_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      });
    }

    const second = await startLocalInstance(ctx, { dir: sandboxDir, assets: FAKE_ASSETS });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    openInstances.push(second.running);
    expect(second.running.resumed).toBe(true);
    expect(second.running.sample.state).toBe("stored");
    expect(second.running.explore.server.token).not.toBe(token1);
    await second.running.close();

    // Delete the sample via `seshi local sessions rm`, then restart:
    // must NOT resurrect it AND Explore must return 0 sessions / 404 detail!
    const rm = await runCli(
      ["local", "--dir", sandboxDir, "sessions", "rm", SAMPLE_AGENT, SAMPLE_SESSION_ID, "--yes"],
      env,
    );
    expect(rm.code).toBe(EXIT.ok);

    const third = await startLocalInstance(ctx, { dir: sandboxDir, assets: FAKE_ASSETS });
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    openInstances.push(third.running);
    expect(third.running.resumed).toBe(true);
    expect(third.running.sample.state).toBe("removed");
    expect(third.running.sessionsCount).toBe(0);
    expect(third.running.url).not.toContain("#s/");
    expect(existsSync(layout.sampleFile)).toBe(false);

    const { port, token } = third.running.explore.server;
    const listAfterDelete = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
      headers: { [TOKEN_HEADER]: token },
    });
    const listAfterJson = (await listAfterDelete.json()) as { sessions: unknown[] };
    expect(listAfterJson.sessions).toHaveLength(0);

    const detailAfterDelete = await fetch(
      `http://127.0.0.1:${port}/api/sessions/${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`,
      { headers: { [TOKEN_HEADER]: token } },
    );
    expect(detailAfterDelete.status).toBe(404);
  });

  it("rejects unrelated directories, link escapes, hard links, and corrupt state.json, while recovering stale lock-only roots", async () => {
    const env = baseEnv();
    const { ctx } = makeCtx([], env);

    // 1. Directory with `config/` + `keep.txt` (no local.json) MUST be refused.
    const unrelated = join(root, "unrelated-with-config");
    mkdirSync(join(unrelated, "config"), { recursive: true });
    writeFileSync(join(unrelated, "keep.txt"), "precious");
    const adoptAttempt = await startLocalInstance(ctx, { dir: unrelated, assets: FAKE_ASSETS });
    expect(adoptAttempt.ok).toBe(false);
    expect(existsSync(join(unrelated, "local.json"))).toBe(false);
    expect(readFileSync(join(unrelated, "keep.txt"), "utf8")).toBe("precious");

    // 2. A linked `bucket` (symlink, or junction on Windows) or nested `cache/seshi/search`
    // escaping outside `--dir` MUST be refused.
    const outsideTarget = join(root, "outside-bucket");
    mkdirSync(outsideTarget, { recursive: true });
    const symlinkSandbox = join(root, "symlink-sandbox");
    mkdirSync(symlinkSandbox, { recursive: true });
    writeLocalMeta(join(symlinkSandbox, "local.json"), freshMeta());
    dirLink(outsideTarget, join(symlinkSandbox, "bucket"));
    const escapeAttempt = await startLocalInstance(ctx, {
      dir: symlinkSandbox,
      assets: FAKE_ASSETS,
    });
    expect(escapeAttempt.ok).toBe(false);
    expect(walkFiles(outsideTarget)).toEqual([]);

    const outsideCache = join(root, "outside-cache");
    mkdirSync(outsideCache, { recursive: true });
    const nestedSymlinkSandbox = join(root, "nested-symlink-sandbox");
    mkdirSync(join(nestedSymlinkSandbox, "cache", "seshi"), { recursive: true });
    writeLocalMeta(join(nestedSymlinkSandbox, "local.json"), freshMeta());
    dirLink(outsideCache, join(nestedSymlinkSandbox, "cache", "seshi", "search"));
    const nestedEscapeAttempt = await startLocalInstance(ctx, {
      dir: nestedSymlinkSandbox,
      assets: FAKE_ASSETS,
    });
    expect(nestedEscapeAttempt.ok).toBe(false);
    expect(walkFiles(outsideCache)).toEqual([]);

    // Pass-through `seshi local search` MUST also reject a nested cache link!
    mkdirSync(join(nestedSymlinkSandbox, "bucket"), { recursive: true });
    writeFileSync(join(nestedSymlinkSandbox, "bucket", "seshi.json"), "{}");
    const passthroughEscape = await runCli(
      ["local", "--dir", nestedSymlinkSandbox, "search", SAMPLE_SEARCH_TERM],
      env,
    );
    expect(passthroughEscape.code).toBe(EXIT.config);
    expect(walkFiles(outsideCache)).toEqual([]);

    // 3. A mutable sandbox file hard-linked to a file outside `--dir` MUST be refused, by startup
    // and by pass-through commands, and the outside file left as it was.
    const hardLinked = join(root, "hard-linked-sandbox");
    const hardLayout = (await startAndStop(hardLinked, env)).layout;
    const outsideFile = join(root, "outside-marker.json");
    linkSync(join(hardLayout.bucket, "seshi.json"), outsideFile);
    const outsideBefore = readFileSync(outsideFile, "utf8");
    const hardStart = await startLocalInstance(ctx, { dir: hardLinked, assets: FAKE_ASSETS });
    expect(hardStart.ok).toBe(false);
    if (!hardStart.ok && "failed" in hardStart) {
      expect(hardStart.failed.reason).toContain("hard-linked");
    }
    const hardPassthrough = await runCli(
      ["local", "--dir", hardLinked, "sessions", "rm", SAMPLE_AGENT, SAMPLE_SESSION_ID, "--yes"],
      env,
    );
    expect(hardPassthrough.code).toBe(EXIT.config);
    expect(readFileSync(outsideFile, "utf8")).toBe(outsideBefore);
    expect(existsSync(join(hardLinked, "run.lock"))).toBe(false);

    // 4. Directory containing ONLY a stale `run.lock` recovers cleanly!
    const staleLockDir = join(root, "stale-lock-only");
    mkdirSync(staleLockDir, { recursive: true });
    writeFileSync(join(staleLockDir, "run.lock"), deadLock());
    const recovered = await startLocalInstance(ctx, { dir: staleLockDir, assets: FAKE_ASSETS });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    await recovered.running.close();

    // 5. Corrupt state/seshi/state.json (both invalid JSON and `sessions: null`) fails at step 2
    // and releases the lock!
    const corruptStatePath = join(staleLockDir, "state", "seshi", "state.json");
    for (const badState of ["{broken json", '{"schema":"seshi/capture-state/1","sessions":null}']) {
      writeFileSync(corruptStatePath, badState);
      const corruptAttempt = await startLocalInstance(ctx, {
        dir: staleLockDir,
        assets: FAKE_ASSETS,
      });
      expect(corruptAttempt.ok).toBe(false);
      if (!corruptAttempt.ok && "failed" in corruptAttempt) {
        expect(corruptAttempt.failed.step).toBe(2);
      }
      expect(existsSync(join(staleLockDir, "run.lock"))).toBe(false);
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses FIFOs at run.lock and elsewhere in the sandbox without hanging",
    async () => {
      const env = baseEnv();
      const { ctx } = makeCtx([], env);
      const layout = (await startAndStop(sandboxDir, env)).layout;

      const fifoLock = spawnSync("mkfifo", [layout.lockFile]);
      if (fifoLock.status !== 0) return;
      expect(readLockInfo(layout.lockFile)).toBeUndefined();
      expect(() => acquireInstanceLock(layout)).toThrow("not a regular file");
      const lockStart = await startLocalInstance(ctx, { dir: sandboxDir, assets: FAKE_ASSETS });
      expect(lockStart.ok).toBe(false);
      const lockReset = await runCli(["local", "reset", "--dir", sandboxDir, "--yes"], env);
      expect(lockReset.code).not.toBe(EXIT.ok);
      expect(existsSync(sandboxDir)).toBe(true);
      rmSync(layout.lockFile);

      const nested = join(layout.stateHome, "seshi", "planted.fifo");
      expect(spawnSync("mkfifo", [nested]).status).toBe(0);
      const nestedStart = await startLocalInstance(ctx, { dir: sandboxDir, assets: FAKE_ASSETS });
      expect(nestedStart.ok).toBe(false);
      if (!nestedStart.ok && "failed" in nestedStart) {
        expect(nestedStart.failed.reason).toContain("not a regular file");
      }
      const nestedPassthrough = await runCli(["local", "--dir", sandboxDir, "sessions", "ls"], env);
      expect(nestedPassthrough.code).toBe(EXIT.config);
    },
  );

  it("recovers abandoned recovery guards and interrupted initialization, and serializes concurrent startup", async () => {
    const env = baseEnv();
    const { ctx } = makeCtx([], env);

    // 1. A stale run.lock and a `.run.lock.recover` left by a dead process: both cleaned up.
    const abandoned = sandboxLayout(join(root, "abandoned-guard"));
    mkdirSync(abandoned.root, { recursive: true });
    writeFileSync(abandoned.lockFile, deadLock());
    writeFileSync(join(abandoned.root, ".run.lock.recover"), deadLock("dead-guard"));
    const lock1 = acquireInstanceLock(abandoned);
    expect(readLockInfo(abandoned.lockFile)?.instance_id).toBe(lock1.instanceId);
    expect(existsSync(join(abandoned.root, ".run.lock.recover"))).toBe(false);
    lock1.release();

    // 2. An unreadable guard older than the grace period is abandoned too.
    writeFileSync(abandoned.lockFile, deadLock());
    const oldGuard = join(abandoned.root, ".run.lock.recover");
    writeFileSync(oldGuard, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(oldGuard, past, past);
    const lock2 = acquireInstanceLock(abandoned);
    expect(existsSync(oldGuard)).toBe(false);
    lock2.release();

    // 3. A guard held by a live process (or still being written) is respected: the stale
    // run.lock is NOT unlinked behind its back.
    for (const guard of [
      JSON.stringify({ pid: process.ppid, instance_id: "live-guard", started_at: "now" }),
      "",
    ]) {
      writeFileSync(abandoned.lockFile, deadLock());
      writeFileSync(oldGuard, guard);
      expect(() => acquireInstanceLock(abandoned)).toThrow("recovering the lock");
      expect(readLockInfo(abandoned.lockFile)?.instance_id).toBe("dead");
      expect(existsSync(oldGuard)).toBe(true);
      rmSync(oldGuard);
    }

    // 4. Started through `startLocalInstance`, the abandoned guard does not block the user.
    const guardStart = join(root, "guard-start");
    mkdirSync(guardStart, { recursive: true });
    writeFileSync(join(guardStart, "run.lock"), deadLock());
    writeFileSync(join(guardStart, ".run.lock.recover"), deadLock("dead-guard"));
    const viaStart = await startLocalInstance(ctx, { dir: guardStart, assets: FAKE_ASSETS });
    expect(viaStart.ok).toBe(true);
    if (viaStart.ok) await viaStart.running.close();

    // 5. Interrupted first start: local.json plus some child folders, nothing else. Resumes.
    const interrupted = join(root, "interrupted");
    mkdirSync(join(interrupted, "home"), { recursive: true });
    mkdirSync(join(interrupted, "config"), { recursive: true });
    writeLocalMeta(join(interrupted, "local.json"), freshMeta());
    const resumedInit = await startLocalInstance(ctx, { dir: interrupted, assets: FAKE_ASSETS });
    expect(resumedInit.ok).toBe(true);
    if (resumedInit.ok) {
      expect(resumedInit.running.sample.state).toBe("stored");
      await resumedInit.running.close();
    }

    // 6. Interrupted before local.json landed: only a dead lock and the temp file of the write.
    const beforeMeta = join(root, "before-meta");
    mkdirSync(beforeMeta, { recursive: true });
    writeFileSync(join(beforeMeta, "run.lock"), deadLock());
    writeFileSync(join(beforeMeta, `local.json.${DEAD_PID}.1.tmp`), "{");
    const freshInit = await startLocalInstance(ctx, { dir: beforeMeta, assets: FAKE_ASSETS });
    expect(freshInit.ok).toBe(true);
    if (freshInit.ok) await freshInit.running.close();

    // 7. Two concurrent starts on a fresh folder: exactly one wins, the other is told it runs.
    const concurrentDir = join(root, "concurrent");
    const results = await Promise.all([
      startLocalInstance(ctx, { dir: concurrentDir, assets: FAKE_ASSETS }),
      startLocalInstance(ctx, { dir: concurrentDir, assets: FAKE_ASSETS }),
    ]);
    const winners = results.filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    const loser = results.find((r) => !r.ok);
    expect(loser && "alreadyRunning" in loser).toBe(true);
    for (const r of results) if (r.ok) await r.running.close();
    expect(existsSync(join(concurrentDir, "run.lock"))).toBe(false);

    // 8. Multi-process contention on an abandoned `.run.lock.recover`, both clean and with a
    // stale generation-0 takeover file already left behind: strictly one process wins the lock,
    // holds it intact while contenders run, and leaves no recovery or takeover files behind.
    const sandboxModUrl = new URL("../local/sandbox.ts", import.meta.url).href;
    const workerCode = `
      const { acquireInstanceLock, readLockInfo, sandboxLayout } = await import(process.env.SANDBOX_MOD);
      const layout = sandboxLayout(process.env.RACE_DIR);
      try {
        const lock = acquireInstanceLock(layout);
        await new Promise((r) => setTimeout(r, 250));
        const stillMine = readLockInfo(lock.path)?.instance_id === lock.instanceId;
        lock.release();
        console.log(JSON.stringify({ status: "won", stillMine }));
      } catch (err) {
        console.log(JSON.stringify({ status: "lost", name: err?.name, message: err?.message ?? String(err) }));
      }
    `;
    const runWorker = (dir: string) =>
      new Promise<{ status: string; stillMine?: boolean; name?: string; message?: string }>(
        (resolvePromise, reject) => {
          const child = spawn(process.execPath, ["-e", workerCode], {
            env: { ...process.env, SANDBOX_MOD: sandboxModUrl, RACE_DIR: dir },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => {
            out += d.toString();
          });
          child.stderr.on("data", (d) => {
            err += d.toString();
          });
          child.on("error", reject);
          child.on("close", (code) => {
            if (code !== 0) {
              reject(new Error(`worker exited ${code}: ${err || out}`));
              return;
            }
            resolvePromise(JSON.parse(out.trim()));
          });
        },
      );
    for (const seedStaleTakeover of [false, true]) {
      const raceDir = join(
        root,
        seedStaleTakeover ? "abandoned-takeover-race" : "abandoned-guard-race",
      );
      mkdirSync(raceDir, { recursive: true });
      writeFileSync(join(raceDir, "run.lock"), deadLock("dead-lock"));
      const guardPath = join(raceDir, ".run.lock.recover");
      writeFileSync(guardPath, deadLock("dead-guard"));
      if (seedStaleTakeover) {
        const guardIno = statSync(guardPath).ino;
        writeFileSync(
          join(raceDir, `.run.lock.takeover.${guardIno}.dead-guard.0`),
          deadLock("dead-takeover-0"),
        );
      }
      const raceResults = await Promise.all([
        runWorker(raceDir),
        runWorker(raceDir),
        runWorker(raceDir),
      ]);
      const raceWinners = raceResults.filter((r) => r.status === "won");
      expect(raceWinners).toHaveLength(1);
      expect(raceWinners[0]?.stillMine).toBe(true);
      for (const r of raceResults.filter((x) => x.status === "lost")) {
        expect(r.name === "AlreadyRunningError" || r.message?.includes("recovering the lock")).toBe(
          true,
        );
      }
      expect(readdirSync(raceDir)).toEqual([]);
    }
  });

  it("blocks concurrent launches on the same sandbox and reports occupied explicit ports", async () => {
    const env = baseEnv();
    const { ctx } = makeCtx([], env);

    const first = await startLocalInstance(ctx, { dir: sandboxDir, assets: FAKE_ASSETS });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    openInstances.push(first.running);

    const dup = await startLocalInstance(ctx, { dir: sandboxDir, assets: FAKE_ASSETS });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect("alreadyRunning" in dup).toBe(true);

    const secondDir = join(root, "sandbox-2");
    const busy = await startLocalInstance(ctx, {
      dir: secondDir,
      port: first.running.explore.server.port,
      assets: FAKE_ASSETS,
    });
    expect(busy.ok).toBe(false);
    if (!busy.ok) expect("portBusy" in busy).toBe(true);
    expect(existsSync(join(secondDir, "run.lock"))).toBe(false);
  });

  it("refuses escaping pass-through flags, write-capable redact, and a tampered sandbox config", async () => {
    const env = baseEnv();
    const { ctx } = makeCtx([], env);
    const layout = (await startAndStop(sandboxDir, env)).layout;

    const exportTarget = join(root, "exported-outside.json");
    for (const argv of [
      ["search", SAMPLE_SEARCH_TERM, "--server", "https://team.example.invalid"],
      ["sessions", "ls", "--server=https://team.example.invalid"],
      ["sessions", "export", `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`, "-o", exportTarget],
      ["sessions", "export", `${SAMPLE_AGENT}/${SAMPLE_SESSION_ID}`, `--output=${exportTarget}`],
      ["doctor", "--config", join(root, "seshi.toml")],
      ["search", SAMPLE_SEARCH_TERM, "--set", `search.path=${join(root, "x.sqlite")}`],
      ["redact", "backfill", "--all"],
      ["redact", "sweep"],
    ]) {
      const refused = await runCli(["local", "--dir", sandboxDir, ...argv], env);
      expect(refused.code, argv.join(" ")).toBe(EXIT.usage);
    }
    expect(existsSync(exportTarget)).toBe(false);
    expect(walkFiles(fakeHome)).toEqual([]);

    // The sandbox's own config.toml, edited to point elsewhere, stops startup at step 1 and
    // every pass-through command before anything is opened.
    const sandboxConfig = cliConfigPath({
      env: sandboxEnv(env, layout),
      home: layout.home,
      platform: process.platform,
    });
    expect(existsSync(sandboxConfig)).toBe(true);
    const original = readFileSync(sandboxConfig, "utf8");
    const elsewhere = join(root, "elsewhere-bucket");
    mkdirSync(elsewhere, { recursive: true });
    for (const tampered of [
      'server = "https://team.example.invalid"\n',
      `[serverless]\nurl = ${toml(pathToFileURL(elsewhere).href)}\nowner = "tester"\n`,
      `[serverless]\nconfig = ${toml(join(root, "store.toml"))}\nowner = "tester"\n`,
    ]) {
      writeFileSync(sandboxConfig, tampered, { mode: 0o600 });
      const start = await startLocalInstance(ctx, { dir: sandboxDir, assets: FAKE_ASSETS });
      expect(start.ok).toBe(false);
      if (!start.ok && "failed" in start) {
        expect(start.failed.step).toBe(1);
        expect(start.failed.code).toBe(EXIT.config);
      }
      const passthrough = await runCli(["local", "--dir", sandboxDir, "sessions", "ls"], env);
      expect(passthrough.code).toBe(EXIT.config);
      expect(existsSync(layout.lockFile)).toBe(false);
    }
    expect(walkFiles(elsewhere)).toEqual([]);

    writeFileSync(sandboxConfig, original, { mode: 0o600 });
    await startAndStop(sandboxDir, env);
  });

  it("enforces fail-closed reset checks (unknown env, config-backed bucket, legacy [local], real profile inside --dir, interactive race)", async () => {
    const env = baseEnv();
    const { ctx } = makeCtx([], env);
    await startAndStop(sandboxDir, env);

    // 1. Unknown SESHI_* env fails closed on reset (does NOT delete!).
    const badEnvReset = await runCli(
      ["local", "reset", "--dir", sandboxDir, "--yes"],
      baseEnv({ SESHI_UNKNOWN_VAR: "1" }),
    );
    expect(badEnvReset.code).toBe(EXIT.config);
    expect(existsSync(sandboxDir)).toBe(true);

    // 2. Indirect `[serverless] config = "store.toml"` pointing at sandbox bucket blocks reset!
    const realCfg = realConfigFile(env);
    const realCfgDir = dirname(realCfg);
    mkdirSync(realCfgDir, { recursive: true });
    const bucketUrl = pathToFileURL(join(sandboxDir, "bucket")).href;
    const storeToml = join(realCfgDir, "store.toml");
    writeFileSync(storeToml, `[store]\nurl = ${toml(bucketUrl)}\n`, { mode: 0o600 });
    writeFileSync(realCfg, `[serverless]\nconfig = ${toml(storeToml)}\nowner = "tester"\n`, {
      mode: 0o600,
    });
    const indirectRef = await runCli(["local", "reset", "--dir", sandboxDir, "--yes"], env);
    expect(indirectRef.code).toBe(EXIT.conflict);
    expect(existsSync(sandboxDir)).toBe(true);

    // 3. Legacy `[local]` pointing at sandbox bucket via `config = ...` also blocks reset!
    writeFileSync(realCfg, `[local]\nconfig = ${toml(storeToml)}\nowner = "tester"\n`, {
      mode: 0o600,
    });
    const legacyRef = await runCli(["local", "reset", "--dir", sandboxDir, "--yes"], env);
    expect(legacyRef.code).toBe(EXIT.conflict);
    expect(existsSync(sandboxDir)).toBe(true);

    // 3b. A bucket named `..durable` (and on POSIX, `..\durable`) inside the sandbox directory MUST still block reset!
    const dotDotBucket = join(sandboxDir, "..durable");
    mkdirSync(dotDotBucket, { recursive: true });
    writeFileSync(
      realCfg,
      `[serverless]\nurl = ${toml(pathToFileURL(dotDotBucket).href.replace(/\/+$/, ""))}\nowner = "tester"\n`,
      { mode: 0o600 },
    );
    const dotDotRef = await runCli(["local", "reset", "--dir", sandboxDir, "--yes"], env);
    expect(dotDotRef.code).toBe(EXIT.conflict);
    expect(existsSync(sandboxDir)).toBe(true);

    if (process.platform !== "win32") {
      const backslashBucket = join(sandboxDir, "..\\durable");
      mkdirSync(backslashBucket, { recursive: true });
      expect(pathWithin(backslashBucket, sandboxDir)).toBe(true);
      writeFileSync(
        realCfg,
        `[serverless]\nurl = ${toml(pathToFileURL(backslashBucket).href.replace(/\/+$/, ""))}\nowner = "tester"\n`,
        { mode: 0o600 },
      );
      const backslashRef = await runCli(["local", "reset", "--dir", sandboxDir, "--yes"], env);
      expect(backslashRef.code).toBe(EXIT.conflict);
      expect(existsSync(sandboxDir)).toBe(true);
    }

    // 3c. A store named by a bare absolute path (as `FsStore` takes it) blocks reset: through a
    // config-backed `[store] url` (POSIX only: the schema takes `/path`), and as resolved.
    expect(localStoreDir(join(sandboxDir, "bucket"))).toBe(join(sandboxDir, "bucket"));
    expect(localStoreDir("s3://bucket/prefix")).toBeUndefined();
    expect(() => localStoreDir("file:///tmp/bad%2Fpath")).toThrow();
    expect(
      validateResetTarget(sandboxDir, [{ label: "store", path: join(sandboxDir, "bucket") }]),
    ).toMatchObject({ ok: false, reason: "in_use_by_config" });
    if (process.platform !== "win32") {
      writeFileSync(storeToml, `[store]\nurl = ${toml(join(sandboxDir, "bucket"))}\n`, {
        mode: 0o600,
      });
      writeFileSync(realCfg, `[serverless]\nconfig = ${toml(storeToml)}\nowner = "tester"\n`, {
        mode: 0o600,
      });
      const bareRef = await runCli(["local", "reset", "--dir", sandboxDir, "--yes"], env);
      expect(bareRef.code).toBe(EXIT.conflict);
      expect(existsSync(sandboxDir)).toBe(true);

      // Through a link to the sandbox, the canonical comparison still catches it.
      const viaLink = join(root, "sandbox-link");
      dirLink(sandboxDir, viaLink);
      writeFileSync(storeToml, `[store]\nurl = ${toml(join(viaLink, "bucket"))}\n`, {
        mode: 0o600,
      });
      const linkedRef = await runCli(["local", "reset", "--dir", sandboxDir, "--yes"], env);
      expect(linkedRef.code).toBe(EXIT.conflict);
      expect(existsSync(sandboxDir)).toBe(true);
    }

    // 3d. A store location seshi cannot resolve fails closed.
    writeFileSync(storeToml, `[store]\nurl = "file:///tmp/bad%2Fpath"\n`, { mode: 0o600 });
    writeFileSync(realCfg, `[serverless]\nconfig = ${toml(storeToml)}\nowner = "tester"\n`, {
      mode: 0o600,
    });
    const unresolvable = await runCli(["local", "reset", "--dir", sandboxDir, "--yes"], env);
    expect(unresolvable.code).toBe(EXIT.config);
    expect(existsSync(sandboxDir)).toBe(true);
    rmSync(realCfg);

    // 3e. The real CLI config, or the real capture state, living inside --dir blocks reset.
    const insideConfig = join(sandboxDir, "outer-config");
    const insideState = join(sandboxDir, "outer-state");
    for (const extra of [
      { XDG_CONFIG_HOME: insideConfig, APPDATA: insideConfig },
      { XDG_STATE_HOME: insideState, LOCALAPPDATA: insideState },
    ]) {
      const inside = await runCli(["local", "reset", "--dir", sandboxDir, "--yes"], baseEnv(extra));
      expect(inside.code).toBe(EXIT.conflict);
      expect(existsSync(sandboxDir)).toBe(true);
    }

    // 4. Interactive reset race: another instance starts while confirmation prompt is pending -> MUST refuse!
    let racedInstance: RunningLocal | undefined;
    const raceReset = await runCli(["local", "reset", "--dir", sandboxDir], env, {
      tty: { stdout: true, stdin: true },
      terminal: async () => ({
        ask: async () => {
          const startedMidPrompt = await startLocalInstance(ctx, {
            dir: sandboxDir,
            assets: FAKE_ASSETS,
          });
          expect(
            startedMidPrompt.ok,
            startedMidPrompt.ok ? "" : JSON.stringify(startedMidPrompt),
          ).toBe(true);
          if (startedMidPrompt.ok) {
            racedInstance = startedMidPrompt.running;
            openInstances.push(racedInstance);
          }
          return "y";
        },
        background: async () => undefined,
        openUrl: async () => false,
      }),
    });
    expect(raceReset.code).toBe(EXIT.conflict);
    expect(existsSync(sandboxDir)).toBe(true);
    if (racedInstance) await racedInstance.close();

    // 5. Stopped and unreferenced sandbox resets cleanly.
    const okReset = await runCli(["local", "reset", "--dir", sandboxDir, "--yes"], env);
    expect(okReset.code).toBe(EXIT.ok);
    expect(existsSync(sandboxDir)).toBe(false);
  });

  it("previews capture with zero writes, verifies an existing bucket before installing, protects config-backed buckets and blocked agents, and applies opt-in cleanly", async () => {
    const env = baseEnv();
    const realCfg = realConfigFile(env);
    const realCfgDir = dirname(realCfg);

    // 1. Blocked Pi agent (foreign extensions/seshi.ts) refuses before creating destination!
    const piExtDir = join(fakeHome, ".pi", "agent", "extensions");
    mkdirSync(piExtDir, { recursive: true });
    writeFileSync(join(piExtDir, "seshi.ts"), "// someone else's extension\n");
    const blocked = await runCli(["local", "capture", "--yes", "--json"], env);
    expect(blocked.code).toBe(EXIT.conflict);
    expect(existsSync(realCfg)).toBe(false);
    rmSync(join(fakeHome, ".pi"), { recursive: true, force: true });

    // 2. Clean Claude Code fixture with existing statusLine.
    const claudeDir = join(fakeHome, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const claudeSettings = JSON.stringify({
      statusLine: { type: "command", command: "my-existing-status" },
    });
    writeFileSync(join(claudeDir, "settings.json"), claudeSettings);
    const beforeFiles = walkFiles(fakeHome);

    // Dry-run preview writes ZERO files and lists marker + storage-test receipt + agent files.
    const preview = await runCli(["local", "capture", "--json"], env);
    expect(preview.code).toBe(EXIT.ok);
    expect(walkFiles(fakeHome)).toEqual(beforeFiles);
    const previewDoc = JSON.parse(preview.out) as {
      dry_run: boolean;
      destination: {
        mode: string;
        url: string;
        owner: string;
        bucket_marker?: string;
        storage_test?: string;
      };
      state_action: string;
      agents: { agent: string; files: { path: string; action: string }[] }[];
    };
    expect(previewDoc.dry_run).toBe(true);
    expect(previewDoc.destination.mode).toBe("new_local_store");
    expect(previewDoc.destination.url).not.toContain("/local/");
    expect(previewDoc.destination.owner).toBe("tester");
    expect(previewDoc.destination.bucket_marker).toMatch(/seshi\.json$/);
    expect(previewDoc.destination.storage_test).toMatch(/storage-test\.json$/);
    expect(previewDoc.state_action).toBe("create");

    // 3. An existing destination that is not a seshi bucket (an empty folder) is refused on
    // --yes before any agent hook is written; the preview names the existing config's owner.
    mkdirSync(realCfgDir, { recursive: true });
    const emptyBucket = join(root, "empty-bucket");
    mkdirSync(emptyBucket, { recursive: true });
    const emptyConfig = `[serverless]\nurl = ${toml(pathToFileURL(emptyBucket).href)}\nowner = "alice"\n`;
    writeFileSync(realCfg, emptyConfig, { mode: 0o600 });
    const emptyPreview = await runCli(["local", "capture", "--json"], env);
    expect(emptyPreview.code).toBe(EXIT.ok);
    expect(JSON.parse(emptyPreview.out).destination).toMatchObject({
      mode: "existing_serverless",
      owner: "alice",
    });
    const emptyApply = await runCli(["local", "capture", "--yes", "--json"], env);
    expect(emptyApply.code).toBe(EXIT.config);
    expect(emptyApply.err).toContain("destination_unusable");
    expect(emptyApply.err).toContain("no seshi bucket");
    expect(readFileSync(join(claudeDir, "settings.json"), "utf8")).toBe(claudeSettings);
    expect(existsSync(join(claudeDir, "seshi-statusline.json"))).toBe(false);
    expect(existsSync(join(claudeDir, "skills", "session-capture"))).toBe(false);
    expect(readFileSync(realCfg, "utf8")).toBe(emptyConfig);
    expect(walkFiles(emptyBucket)).toEqual([]);

    // 4. Preserves an initialized, config-backed `[serverless] config = "store.toml"` without
    // overwriting config.toml!
    const existingBucket = join(root, "existing-bucket");
    const existingUrl = pathToFileURL(existingBucket).href.replace(/\/+$/, "");
    const init = await runCli(
      ["init", "--serverless", "--url", existingUrl, "--owner", "tester", "--json"],
      env,
    );
    expect(init.code, init.err).toBe(EXIT.ok);
    expect(existsSync(join(existingBucket, "seshi.json"))).toBe(true);
    const storeToml = join(realCfgDir, "store.toml");
    writeFileSync(storeToml, `[store]\nurl = ${toml(existingUrl)}\n`, { mode: 0o600 });
    const originalConfig = `[serverless]\nconfig = ${toml(storeToml)}\nowner = "tester"\n`;
    writeFileSync(realCfg, originalConfig, { mode: 0o600 });
    const keptApply = await runCli(["local", "capture", "--yes", "--json"], env);
    expect(keptApply.code, keptApply.out).toBe(EXIT.ok);
    expect(readFileSync(realCfg, "utf8")).toBe(originalConfig);

    // Remove existing config so we test fresh durable local store creation too.
    rmSync(realCfg);
    const applied = await runCli(["local", "capture", "--yes", "--json"], env);
    expect(applied.code).toBe(EXIT.ok);
    expect(existsSync(realCfg)).toBe(true);
    expect(existsSync(join(claudeDir, "seshi-statusline.json"))).toBe(true);
    expect(existsSync(join(claudeDir, "skills", "session-capture", "SKILL.md"))).toBe(true);

    // 5. Existing team server config is refused with exit 6. Its preview shows a recorded
    // launcher's program, not its arguments.
    writeFileSync(realCfg, 'server = "https://seshi.acme.example"\n', { mode: 0o600 });
    const wrapped = await runCli(
      ["capture", "install", "claude-code", "--command", "/opt/wrap --token=fixture-value"],
      env,
    );
    expect(wrapped.code, wrapped.err).toBe(0);
    const serverPreview = await runCli(["local", "capture", "--json"], env);
    expect(serverPreview.code).toBe(EXIT.ok);
    expect(JSON.parse(serverPreview.out).existing_destination.mode).toBe("server");
    expect(serverPreview.out).not.toContain("fixture-value");
    const refused = await runCli(["local", "capture", "--yes"], env);
    expect(refused.code).toBe(EXIT.conflict);
    expect(readFileSync(realCfg, "utf8")).toContain("https://seshi.acme.example");
  });

  it("makes past sessions searchable after capture is on: opt-in, previewed, private, and shown", async () => {
    const env = baseEnv();
    mkdirSync(join(fakeHome, ".claude"), { recursive: true });
    writeFileSync(join(fakeHome, ".claude", "settings.json"), "{}");
    const transcript = join(
      fakeHome,
      ".claude",
      "projects",
      "-work-app",
      `${SAMPLE_SESSION_ID}.jsonl`,
    );
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, buildSampleTranscript(process.platform));
    const realStore = defaultRealStoreDir(env);

    // The preview names the opt-in and reads no transcript.
    const preview = await runCli(["local", "capture", "--json"], env);
    expect(JSON.parse(preview.out).backfill).toEqual({
      mode: "ask",
      since: "30d",
      visibility: "owner",
    });
    const previewText = await runCli(["local", "capture"], env);
    expect(previewText.out).toContain("sends nothing unless you say yes");

    // Off a terminal, without --backfill: capture goes on, nothing past is sent.
    const quiet = await runCli(["local", "capture", "--yes"], env);
    expect(quiet.code, quiet.err).toBe(EXIT.ok);
    expect(quiet.out).toContain("seshi upload --since 30d --private --dry-run");
    const statePath = pathsOf(makeCtx([], env).ctx).paths.state;
    const sessionsIn = () =>
      existsSync(statePath)
        ? Object.keys(JSON.parse(readFileSync(statePath, "utf8")).sessions)
        : [];
    expect(sessionsIn()).toEqual([]);

    // On a terminal: the preview counts it, a "no" sends nothing.
    const asked: string[] = [];
    const terminal = (answer: string) => async () => ({
      ask: async (q: string) => {
        asked.push(q);
        return q.includes("Open seshi explore") ? "n" : answer;
      },
      background: async () => undefined,
      openUrl: async () => false,
    });
    const tty = { stdout: true, stdin: true };
    const declined = await runCli(["local", "capture", "--yes"], env, {
      terminal: terminal("n"),
      tty,
    });
    expect(declined.code, declined.err).toBe(EXIT.ok);
    expect(asked).toEqual(["Send 1 session? [y/N] "]);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips the terminal's colours
    const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");
    expect(plain(declined.out)).toContain("Would send 1 session");
    expect(declined.out).toContain("Nothing sent.");
    expect(sessionsIn()).toEqual([]);
    // Setup ends with what to do next; with nothing stored yet, the first session comes first.
    expect(plain(declined.out)).toContain("What's next");
    expect(declined.out).toContain("After your first session, browse it:  seshi explore");
    expect(declined.out).toContain("claude mcp add --scope user seshi -- seshi mcp");
    expect(declined.out).toContain(`"${MCP_PROMPT}"`);
    expect(plain(declined.out).trimEnd().endsWith("Check capture anytime:  seshi doctor")).toBe(
      true,
    );

    // A "yes" sends it in the foreground, private, then shows it the way search finds it.
    const accepted = await runCli(["local", "capture", "--yes"], env, {
      terminal: terminal("y"),
      tty,
    });
    expect(accepted.code, accepted.err).toBe(EXIT.ok);
    expect(plain(accepted.out)).toContain("Collected 1 session");
    expect(accepted.out).toContain("Your newest sessions");
    // The backfill's own footer gives way to the one "What's next" block, which offers explore.
    expect(accepted.out).not.toContain("Browse them:  seshi explore");
    expect(accepted.out).toContain("Browse your sessions and their insights:  seshi explore");
    expect(asked.slice(-2)).toEqual(["Send 1 session? [y/N] ", "\nOpen seshi explore now? [Y/n] "]);
    // On a CI runner with a pseudo-terminal, nobody is there to answer the optional offer.
    const askedBefore = asked.length;
    const onCi = await runCli(
      ["local", "capture", "--yes", "--no-backfill"],
      { ...env, CI: "true" },
      {
        terminal: terminal("y"),
        tty,
      },
    );
    expect(onCi.code, onCi.err).toBe(EXIT.ok);
    expect(onCi.out).toContain("Browse your sessions and their insights:  seshi explore");
    expect(asked.length).toBe(askedBefore);
    expect(sessionsIn()).toEqual([`claude-code:${SAMPLE_SESSION_ID}`]);
    const stored = walkFiles(realStore).filter((f) => f.endsWith("metadata.json"));
    expect(stored).toHaveLength(1);
    expect(JSON.parse(readFileSync(stored[0] as string, "utf8")).visibility).toBe("owner");

    // Scripted: --backfill runs without asking; with nothing new, it says so.
    const scripted = await runCli(
      ["local", "capture", "--yes", "--backfill", "3650d", "--json"],
      env,
    );
    expect(scripted.code, scripted.err).toBe(EXIT.ok);
    expect(JSON.parse(scripted.out).backfill).toMatchObject({ state: "none", since: "3650d" });
    const everything = await runCli(
      ["local", "capture", "--yes", "--backfill", "all", "--json"],
      env,
    );
    expect(everything.code, everything.err).toBe(EXIT.ok);
    expect(JSON.parse(everything.out).backfill).toMatchObject({ state: "none", since: "all" });
    const search = await runCli(["search", "pool", "timeout", "--json"], env);
    expect(search.code, search.err).toBe(EXIT.ok);
    expect(JSON.parse(search.out).results.length).toBeGreaterThan(0);
  });

  it("refuses disallowed pass-through commands and handles missing sandbox", async () => {
    const env = baseEnv();
    const disallowed = await runCli(["local", "upload", "--since", "30d"], env);
    expect(disallowed.code).toBe(EXIT.usage);

    const missing = await runCli(["local", "--dir", sandboxDir, "sessions", "ls"], env);
    expect(missing.code).toBe(EXIT.notFound);
    expect(localDataDir(env)).toBe(
      process.platform === "win32"
        ? join(fakeHome, "AppData", "Local", "seshi", "local")
        : join(fakeHome, ".local", "share", "seshi", "local"),
    );
  });

  it("pushes a session Oh My Pi wrote in pi's folder as pi's, as its hooks file it", async () => {
    const id = "01a27b72-0000-7000-8000-0000000000e1";
    const folder = join(fakeHome, ".pi", "agent", "sessions", "--repo-app--");
    const file = join(folder, `2026-12-15T20-43-50-950Z_${id}.jsonl`);
    mkdirSync(folder, { recursive: true });
    const title = JSON.stringify({ type: "title", v: 1, title: "", pad: " " });
    const header = JSON.stringify({ type: "session", version: 3, id, cwd: "/repo/app" });
    writeFileSync(file, `${title}\n${header}\n`);
    const dry = await runCli(["local", "push", file, "--dir", sandboxDir, "--dry-run", "--json"]);
    expect(dry.code, dry.err).toBe(EXIT.ok);
    expect(JSON.parse(dry.out).outcomes).toEqual([
      expect.objectContaining({ session_id: id, format: "pi", status: "stored" }),
    ]);
  });

  it("produces a fresh priced sample visible in sessions recent, Insights, and reloadable Browse UI", async () => {
    const env = baseEnv();
    const { ctx } = makeCtx([], env);
    const outcome = await startLocalInstance(ctx, { dir: sandboxDir, assets: FAKE_ASSETS });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    openInstances.push(outcome.running);
    const { port, token } = outcome.running.explore.server;

    const recent = await runCli(
      ["local", "--dir", sandboxDir, "sessions", "recent", "--json"],
      env,
    );
    expect(recent.code, recent.err).toBe(EXIT.ok);
    const recentDoc = JSON.parse(recent.out) as { sessions: { session_id: string }[] };
    expect(recentDoc.sessions.map((s) => s.session_id)).toContain(SAMPLE_SESSION_ID);

    const insightsRes = await fetch(`http://127.0.0.1:${port}/api/insights?days=30`, {
      headers: { [TOKEN_HEADER]: token },
    });
    expect(insightsRes.status).toBe(200);
    const insightsDoc = (await insightsRes.json()) as {
      panels: {
        totals: { rows: [number, number, number, number, number][]; command: string };
        repos: { rows: [string | null, number, number, number, number][] };
      };
    };
    const [calls, usd, tokens, unpriced, sessions] = insightsDoc.panels.totals.rows[0] ?? [];
    expect(calls).toBe(8);
    expect(usd).toBeGreaterThan(0);
    expect(tokens).toBeGreaterThan(0);
    expect(unpriced).toBe(0);
    expect(sessions).toBe(1);
    expect(insightsDoc.panels.repos.rows[0]?.[0]).toBe("github.com/acme/checkout");
    expect(insightsDoc.panels.totals.command).toContain("seshi local");
    expect(insightsDoc.panels.totals.command).toContain("sql ");

    const firstLoad = await fetch(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    expect(firstLoad.status).toBe(200);
    const cookie = firstLoad.headers.get("set-cookie");
    expect(cookie).toContain(`seshi_explore_${outcome.running.runtime.port}=`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    const reload = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { cookie: (cookie ?? "").split(";")[0] ?? "" },
    });
    expect(reload.status).toBe(200);
    const apiWithCookieOnly = await fetch(`http://127.0.0.1:${port}/api/browse`, {
      headers: { cookie: (cookie ?? "").split(";")[0] ?? "" },
    });
    expect(apiWithCookieOnly.status).toBe(401);
  });

  it("exposes real HTTP + OTLP APIs, disables short-stub filtering, and browses API-born sessions", async () => {
    const env = baseEnv();
    const { ctx } = makeCtx([], env);
    const outcome = await startLocalInstance(ctx, {
      dir: sandboxDir,
      assets: FAKE_ASSETS,
      seed: "none",
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    openInstances.push(outcome.running);
    const { apiUrl, otlpUrl, creds, explore } = outcome.running;

    expect((await fetch(`${apiUrl}/healthz`)).status).toBe(200);
    expect(
      (await fetch(`${apiUrl}/healthz`, { headers: { host: "evil.example:7300" } })).status,
    ).toBe(403);

    const shortId = "11111111-5e51-4000-8000-000000000001";
    const shortTranscript = [
      JSON.stringify({
        type: "user",
        uuid: "u0",
        timestamp: new Date().toISOString(),
        cwd: "/stub",
        sessionId: shortId,
        message: { role: "user", content: "Ping stub test" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a0",
        timestamp: new Date().toISOString(),
        sessionId: shortId,
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [{ type: "text", text: "Pong from local stub" }],
        },
      }),
    ].join("\n");
    const postRes = await fetch(`${apiUrl}/v1/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${creds.api_token}`,
        "x-seshi-user": creds.owner,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        format: "claude-code",
        encoding: "jsonl",
        session_id: shortId,
        transcript: shortTranscript,
        repo: "github.com/acme/stub-service",
      }),
    });
    expect(postRes.status).toBe(201);
    const postDoc = (await postRes.json()) as { status: string; archive_id: string };
    expect(postDoc.status).toBe("stored");

    expect((await fetch(`${otlpUrl}/v1/traces`, { method: "POST", body: "{}" })).status).toBe(401);
    const otlpRes = await fetch(`${otlpUrl}/v1/traces`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${creds.otlp_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ resourceSpans: [] }),
    });
    expect(otlpRes.status).toBe(200);

    let found = false;
    for (let i = 0; i < 30; i++) {
      const browseRes = await fetch(`${apiUrl}/api/browse?q=Ping+stub`, {
        headers: { [TOKEN_HEADER]: explore.server.token },
      });
      const browseDoc = (await browseRes.json()) as { sessions: { session_id: string }[] };
      if (browseDoc.sessions.some((s) => s.session_id === shortId)) {
        found = true;
        break;
      }
      await Bun.sleep(150);
    }
    expect(found).toBe(true);

    const evRes = await fetch(
      `${apiUrl}/api/archive/o/${encodeURIComponent(creds.owner)}/${encodeURIComponent(postDoc.archive_id)}/events`,
      { headers: { [TOKEN_HEADER]: explore.server.token } },
    );
    expect(evRes.status).toBe(200);
    const evDoc = (await evRes.json()) as { events: { text: string }[] };
    expect(evDoc.events.some((e) => e.text.includes("Pong from local stub"))).toBe(true);

    const cfg = realConfigFile(env);
    mkdirSync(dirname(cfg), { recursive: true });
    writeFileSync(cfg, '[serverless]\nurl = "file:///nonexistent-real-bucket"\n', { mode: 0o600 });

    const envRes = await runCli(["local", "env", "--dir", sandboxDir, "--otel", "--json"], env);
    expect(envRes.code, envRes.err).toBe(EXIT.ok);
    const envVars = JSON.parse(envRes.out) as Record<string, string>;
    expect(envVars.SESHI_SERVER).toBe(apiUrl);
    expect(envVars.SESHI_TOKEN).toBe(creds.api_token);
    expect(envVars.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(otlpUrl);

    const topLevelSearch = await runCli(
      ["search", "Ping stub", "--json"],
      baseEnv({ SESHI_SERVER: envVars.SESHI_SERVER, SESHI_TOKEN: envVars.SESHI_TOKEN }),
    );
    expect(topLevelSearch.code, topLevelSearch.err).toBe(EXIT.ok);
    expect(JSON.parse(topLevelSearch.out).results.length).toBe(1);

    const remoteAttempt = await runCli(
      ["whoami", "--server", "https://remote.example.invalid"],
      baseEnv({ SESHI_TOKEN: creds.api_token }),
    );
    expect(remoteAttempt.code).toBe(EXIT.auth);
  });

  it("supports bulk seeding (>100 sessions, true count), push with dry-run & symlink rejection, status, open, reset --seed, rm, and setup --local", async () => {
    const env = baseEnv();

    const seeded = await runCli(
      [
        "local",
        "seed",
        "--dir",
        sandboxDir,
        "--count",
        "110",
        "--agents",
        "claude-code,codex",
        "--repos",
        "5",
        "--secrets",
        "--seed",
        "42",
        "--json",
      ],
      env,
    );
    expect(seeded.code, seeded.err).toBe(EXIT.ok);
    const seedDoc = JSON.parse(seeded.out) as { stored: number; failed: number };
    expect(seedDoc.stored).toBe(110);
    expect(seedDoc.failed).toBe(0);

    const st = await runCli(["local", "status", "--dir", sandboxDir, "--json"], env);
    expect(st.code, st.err).toBe(EXIT.ok);
    const stDoc = JSON.parse(st.out) as { running: boolean; sessions_count: number };
    expect(stDoc.running).toBe(false);
    expect(stDoc.sessions_count).toBe(110);

    const fixturesDir = join(root, "push-fixtures");
    mkdirSync(fixturesDir, { recursive: true });
    const fixtureFile = join(fixturesDir, "extra.jsonl");
    writeFileSync(fixtureFile, buildSampleTranscript(process.platform));
    const symlinkFile = join(fixturesDir, "sneaky.jsonl");
    let hasFileSymlink = false;
    try {
      symlinkSync(fixtureFile, symlinkFile);
      hasFileSymlink = true;
    } catch {}

    const dry = await runCli(
      ["local", "push", fixtureFile, "--dir", sandboxDir, "--dry-run", "--json"],
      env,
    );
    expect(dry.code, dry.err).toBe(EXIT.ok);
    expect(JSON.parse(dry.out).stored).toBe(1);

    const pushed = await runCli(
      [
        "local",
        "push",
        fixtureFile,
        ...(hasFileSymlink ? [symlinkFile] : []),
        "--dir",
        sandboxDir,
        "--repo",
        "github.com/acme/pushed",
        "--label",
        "suite=smoke",
        "--json",
      ],
      env,
    );
    expect(pushed.code, pushed.err).toBe(EXIT.ok);
    const pushDoc = JSON.parse(pushed.out) as { stored: number; skipped: number };
    expect(pushDoc.stored).toBe(1);
    expect(pushDoc.skipped).toBe(hasFileSymlink ? 1 : 0);

    const badAgent = await runCli(
      ["local", "push", fixtureFile, "--agent", "claude-cdoe", "--dir", sandboxDir, "--json"],
      env,
    );
    expect(badAgent.code).toBe(EXIT.failure);
    expect(parseLocalArgs(["seed", "--owner", "--wait"])).toBe("--owner needs a value");

    expect(
      parseLocalArgs(["up", "--port=7305", "--dir=/tmp/a", "-d", "--ephemeral"]),
    ).toMatchObject({
      kind: "start",
      port: 7305,
      dir: "/tmp/a",
      detach: true,
      ephemeral: true,
    });
    expect(parseLocalArgs(["sessions", "ls", "--dir", sandboxDir])).toMatchObject({
      kind: "passthrough",
      dir: sandboxDir,
      command: "sessions",
      argv: ["ls"],
    });
    expect(passthroughProblem("search", ["--", "--server"])).toBeUndefined();

    const resetEmpty = await runCli(
      ["local", "reset", "--dir", sandboxDir, "--seed", "none", "--yes", "--json"],
      env,
    );
    expect(resetEmpty.code, resetEmpty.err).toBe(EXIT.ok);
    expect(JSON.parse(resetEmpty.out).sessions_count).toBe(0);
    expect(existsSync(sandboxDir)).toBe(true);

    const removed = await runCli(["local", "rm", "--dir", sandboxDir, "--yes", "--json"], env);
    expect(removed.code, removed.err).toBe(EXIT.ok);
    expect(existsSync(sandboxDir)).toBe(false);

    const setupPreview = await runCli(["setup", "--local", "--json"], env);
    expect(setupPreview.code, setupPreview.err).toBe(EXIT.ok);
    expect(JSON.parse(setupPreview.out).dry_run).toBe(true);
  });

  it("isolates sandbox from system /etc/seshi/seshi.toml and managed config", () => {
    const layout = sandboxLayout(sandboxDir);
    const env = sandboxEnv(
      {
        SESHI_CONFIG: "/etc/seshi/seshi.toml",
        SESHI_MANAGED_CONFIG: "/Library/Application Support/seshi/managed.toml",
      },
      layout,
    );
    expect(env.SESHI_CONFIG).toBeUndefined();
    expect(env.SESHI_NO_SYSTEM_CONFIG).toBe("1");
    expect(env.SESHI_MANAGED_CONFIG).toBe(join(layout.configHome, "seshi", "no-managed.toml"));
  });

  it("handles browse search duration & pagination, port-scoped derived cookie, repeated --wait seed, reset safety/token retention, dry-run, busy down, and instance validation", async () => {
    const env = baseEnv();

    // 1. Invalid SESHI_LOCAL_INSTANCE is rejected when selected, but SESHI_LOCAL_DIR takes precedence
    const badInst = await runCli(["local", "status", "--json"], {
      ...env,
      SESHI_LOCAL_INSTANCE: "../escape",
    });
    expect(badInst.code).toBe(EXIT.usage);
    const dirWins = await runCli(["local", "status", "--json"], {
      ...env,
      SESHI_LOCAL_DIR: join(root, "dir-wins-sandbox"),
      SESHI_LOCAL_INSTANCE: "../escape",
    });
    expect(dirWins.code, dirWins.err).toBe(EXIT.ok);

    // 2. push --dry-run does not create an uninitialized sandbox directory
    const dryDir = join(root, "never-created-sandbox");
    const fixture = join(root, "dry-fixture.jsonl");
    writeFileSync(fixture, buildSampleTranscript(process.platform));
    const dryPush = await runCli(
      ["local", "push", fixture, "--dir", dryDir, "--dry-run", "--json"],
      env,
    );
    expect(dryPush.code, dryPush.err).toBe(EXIT.ok);
    expect(existsSync(dryDir)).toBe(false);

    // 3. Start sandbox with 5 seeded sessions, test /api/browse?q=...&since=30d, pagination, and cookie
    const outcome = await startLocalInstance(makeCtx([], env).ctx, {
      dir: sandboxDir,
      port: 0,
      assets: FAKE_ASSETS,
      seed: "sample",
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    openInstances.push(outcome.running);
    const r = outcome.running;
    const port = r.runtime.port;

    // Seed 5 sessions with --wait TWICE (second run re-uploads deterministic IDs; must finish fast!)
    const t0 = Date.now();
    const s1 = await runCli(
      ["local", "seed", "--dir", sandboxDir, "--count", "5", "--seed", "7", "--wait", "--json"],
      env,
    );
    expect(s1.code, s1.err).toBe(EXIT.ok);
    expect(JSON.parse(s1.out).index_wait).toBe("ok");

    const s2 = await runCli(
      ["local", "seed", "--dir", sandboxDir, "--count", "5", "--seed", "7", "--wait", "--json"],
      env,
    );
    expect(s2.code, s2.err).toBe(EXIT.ok);
    expect(JSON.parse(s2.out).index_wait).toBe("ok");
    expect(Date.now() - t0).toBeLessThan(15_000);

    // /api/browse?q=case&since=30d&limit=2 returns results AND cursor, and paginates with after=cursor
    const page1Res = await fetch(`${r.apiUrl}/api/browse?q=case&since=30d&limit=2`, {
      headers: { [TOKEN_HEADER]: r.creds.ui_token },
    });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      mode: string;
      error?: string;
      sessions: { session_id: string }[];
      cursor?: string;
    };
    expect(page1.error).toBeUndefined();
    expect(page1.mode).toBe("search");
    expect(page1.sessions.length).toBe(2);
    expect(page1.cursor).toBeTruthy();

    const page2Res = await fetch(
      `${r.apiUrl}/api/browse?q=case&since=30d&limit=2&after=${encodeURIComponent(page1.cursor as string)}`,
      { headers: { [TOKEN_HEADER]: r.creds.ui_token } },
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as { sessions: { session_id: string }[] };
    expect(page2.sessions.length).toBeGreaterThan(0);
    expect(page2.sessions[0]?.session_id).not.toBe(page1.sessions[0]?.session_id);

    // Reload cookie is port-scoped and derived (never exposes ui_token, rejected by /api/*)
    const firstPage = await fetch(`${r.apiUrl}/?token=${encodeURIComponent(r.creds.ui_token)}`);
    expect(firstPage.status).toBe(200);
    const setCookie = firstPage.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`seshi_explore_${port}=`);
    expect(setCookie).not.toContain(r.creds.ui_token);
    const cookiePair = setCookie.split(";")[0] ?? "";
    const cookieVal = decodeURIComponent(cookiePair.slice(cookiePair.indexOf("=") + 1));
    expect(cookieVal).not.toBe(r.creds.ui_token);

    const apiWithCookieVal = await fetch(`${r.apiUrl}/api/browse`, {
      headers: { [TOKEN_HEADER]: cookieVal },
    });
    expect(apiWithCookieVal.status).toBe(401);

    const reloaded = await fetch(`${r.apiUrl}/`, { headers: { cookie: cookiePair } });
    expect(reloaded.status).toBe(200);
    const reloadedHtml = await reloaded.text();
    expect(reloadedHtml).not.toContain(r.creds.ui_token);

    const beforeCreds = readLocalCredentials(r.layout.credentialsFile);
    expect(beforeCreds).toBeDefined();
    await r.close();
    openInstances.pop();

    // 4. `down` refuses to kill an active lock holder that has no running server runtime
    const writeLock = acquireInstanceLock(r.layout);
    try {
      const busyDown = await runCli(["local", "down", "--dir", sandboxDir, "--json"], env);
      expect(busyDown.code).toBe(EXIT.conflict);
      expect(JSON.parse(busyDown.err).error.code).toBe("busy");
    } finally {
      writeLock.release();
    }

    // 5. `reset --seed sample` preserves api_token and otlp_token
    const resetKeepTokens = await runCli(
      ["local", "reset", "--dir", sandboxDir, "--seed", "sample", "--yes", "--json"],
      env,
    );
    expect(resetKeepTokens.code, resetKeepTokens.err).toBe(EXIT.ok);
    const afterCreds = readLocalCredentials(r.layout.credentialsFile);
    expect(afterCreds?.api_token).toBe(beforeCreds?.api_token);
    expect(afterCreds?.otlp_token).toBe(beforeCreds?.otlp_token);

    // 6. `reset --seed sample` refuses a symlinked cache dir without touching target
    const outsideTarget = join(root, "outside-cache");
    mkdirSync(join(outsideTarget, "seshi"), { recursive: true });
    writeFileSync(join(outsideTarget, "seshi", "keep.txt"), "precious");
    rmSync(r.layout.cacheHome, { recursive: true, force: true });
    dirLink(outsideTarget, r.layout.cacheHome);

    const unsafeReset = await runCli(
      ["local", "reset", "--dir", sandboxDir, "--seed", "sample", "--yes", "--json"],
      env,
    );
    expect(unsafeReset.code).toBe(EXIT.config);
    expect(existsSync(join(outsideTarget, "seshi", "keep.txt"))).toBe(true);
  });
});
