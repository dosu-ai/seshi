import { rmSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { LockTimeout, processAlive, readText, withLock, writePrivateFile } from "@seshi/capture";
import { HttpSeshi } from "@seshi/client";
import { isJsonObject, jsonText } from "@seshi/kit";
import { SessionConflict } from "@seshi/model";
import { AmpFormatError, ampUpload } from "./amp-to-atif";

const USAGE = `usage: seshi local exec -- bun scripts/import-amp.ts [--ids <file> | --stdin [--replace | --rebuild]]
Sync new and growing unarchived threads using AMP_THREADS_TOKEN and the signed-in Amp CLI.
Override sync with one thread ID per line (--ids) or one full CLI export (--stdin).
Only use --replace for edited history or --rebuild for late usage. See docs/amp.md.`;

const THREAD_ID = /^T-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readCheckpoint(path: string): Record<string, number> {
  const text = readText(path);
  if (text === undefined) return {};
  const data: unknown = JSON.parse(text);
  if (!isJsonObject(data) || data.version !== 1 || !isJsonObject(data.threads))
    throw new Error("invalid checkpoint");
  const threads: Record<string, number> = {};
  for (const [id, count] of Object.entries(data.threads)) {
    if (!THREAD_ID.test(id) || !validCount(count)) throw new Error("invalid checkpoint entry");
    threads[id] = count;
  }
  return threads;
}

// The CLI list counts user prompts. Only the API count includes assistant and tool messages.
async function listThreads(token: string) {
  const threads = new Map<string, { count: number; busy: boolean }>();
  const cursors = new Set<string>();
  const url = new URL("https://ampcode.com/api/v2/user/threads?limit=100");
  for (;;) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error("listing threads failed");
    const page: unknown = await response.json();
    if (!isJsonObject(page) || !Array.isArray(page.threads)) throw new Error("invalid page");
    for (const row of page.threads) {
      if (!isJsonObject(row) || typeof row.id !== "string" || !THREAD_ID.test(row.id))
        throw new Error("invalid thread");
      if (!isJsonObject(row.stats) || !validCount(row.stats.messageCount))
        throw new Error("missing message count");
      const busy = isJsonObject(row.agentState) && row.agentState.state !== "idle";
      threads.set(row.id, { count: row.stats.messageCount, busy });
    }
    const cursor = page.nextCursor;
    if (cursor === undefined) return threads;
    if (typeof cursor !== "string" || !cursor || cursors.has(cursor))
      throw new Error("invalid cursor");
    cursors.add(cursor);
    url.searchParams.set("cursor", cursor);
  }
}

// A run that was killed leaves its pid file behind, and a restarted container reuses low pids.
// Only trust a claim from this boot that is younger than a day.
const CLAIM_MAX_MS = 24 * 60 * 60_000;

function claimHeld(text: string | undefined): boolean {
  if (text === undefined) return false;
  let pid: number;
  let started: number | undefined;
  try {
    const data: unknown = JSON.parse(text);
    if (isJsonObject(data)) {
      pid = Number(data.pid);
      started = Number(data.started);
    } else pid = Number(data);
  } catch {
    return false;
  }
  if (pid === process.pid || !processAlive(pid)) return false;
  if (started === undefined) return true;
  const now = Date.now();
  const boot = now - uptime() * 1000;
  return Number.isFinite(started) && started >= boot && now - started < CLAIM_MAX_MS;
}

async function approvedIds(file: string) {
  const lines = (await Bun.file(file).text())
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!lines.length || lines.some((id) => !THREAD_ID.test(id))) throw new Error("invalid list");
  return new Set(lines);
}

// Preserve Amp's proxy settings, but keep local exec's API and OTLP credentials out of Amp.
const ampEnv = { ...process.env };
delete ampEnv.AMP_THREADS_TOKEN;
for (const key of Object.keys(ampEnv)) {
  if (key.startsWith("SESHI_") || key.startsWith("OTEL_")) delete ampEnv[key];
}

async function exportThread(id: string) {
  const child = Bun.spawn(["amp", "threads", "export", id], {
    env: ampEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 120_000,
  });
  const [code, text] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new Error("export failed");
  return text;
}

let problem = "check the running sandbox, ID file and arguments";
try {
  const {
    values: { ids, stdin, replace, rebuild, help },
  } = parseArgs({
    options: {
      ids: { type: "string" },
      stdin: { type: "boolean" },
      replace: { type: "boolean" },
      rebuild: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (help) {
    console.log(USAGE);
    process.exit(0);
  }
  if ((ids !== undefined && stdin) || (!stdin && (replace || rebuild)) || (replace && rebuild)) {
    throw new Error("invalid import mode");
  }
  const { SESHI_SERVER: server, SESHI_TOKEN: token, SESHI_LOCAL_DIR: dir } = process.env;
  if (!dir || !token || !server || !/^http:\/\/127\.0\.0\.1:\d+$/.test(server)) {
    throw new Error("run inside `seshi local exec -- bun scripts/import-amp.ts`");
  }
  // Bun's fetch otherwise sends loopback requests through HTTP_PROXY too.
  process.env.NO_PROXY =
    process.env.no_proxy = `${process.env.no_proxy ?? process.env.NO_PROXY ?? ""},127.0.0.1`;
  const local = new HttpSeshi({
    server,
    token,
    fetch: (url, options) => fetch(url, { ...options, redirect: "error" }),
  });
  const counts = { accepted: 0, filtered: 0, dropped: 0, conflict: 0, failed: 0 };
  const sync = { discovered: 0, skipped: 0, deferred: 0, mismatched: 0 };
  // Name the thread and what went wrong on stderr, but never echo CLI, JSON or server text:
  // those can all contain transcript content. Format errors only name positions and fields.
  function report(id: string | undefined, why: string) {
    console.error(`import-amp: ${id ?? "stdin"}: ${why}`);
  }
  async function submit(expected?: string, listedCount?: number) {
    let step = "export failed";
    try {
      const text = expected ? await exportThread(expected) : await Bun.stdin.text();
      step = "export is not JSON";
      const thread: unknown = JSON.parse(text);
      step = "upload failed";
      // The listing and the export may not count messages the same way. The agent is idle, so
      // the export is current: import it and note the difference.
      if (
        listedCount !== undefined &&
        isJsonObject(thread) &&
        Array.isArray(thread.messages) &&
        thread.messages.length !== listedCount
      ) {
        sync.mismatched++;
      }
      const upload = ampUpload(thread);
      if (!THREAD_ID.test(upload.session_id) || (expected && upload.session_id !== expected)) {
        step = "export is for a different thread";
        throw new Error(step);
      }
      const { status } = await local.ingest({
        ...upload,
        visibility: "owner",
        replace,
        rebuild,
      });
      // An identical resend replays the first answer, including its "stored" status.
      if (status === "stored" || status === "duplicate" || status === "unchanged")
        counts.accepted++;
      else if (status === "filtered" || status === "dropped") counts[status]++;
      else throw new Error("unknown status");
      return true;
    } catch (error) {
      if (error instanceof SessionConflict) {
        counts.conflict++;
        report(expected, "seshi refused a rewrite of stored history");
      } else {
        counts.failed++;
        report(expected, error instanceof AmpFormatError ? error.message : step);
      }
      return false;
    }
  }
  if (stdin) await submit();
  else if (ids !== undefined) {
    for (const id of await approvedIds(ids)) await submit(id);
  } else {
    const ampToken = process.env.AMP_THREADS_TOKEN?.trim();
    problem = "set AMP_THREADS_TOKEN with amp.api:threads.meta:read";
    if (!ampToken) throw new Error("missing token");
    // `local reset --seed` clears state/seshi together with the stored sessions.
    const path = join(dir, "state", "seshi", "amp-sync.json");
    const pidFile = `${path}.pid`;
    problem = "check the sandbox's state/seshi/amp-sync.json";
    // withLock expires after ten seconds. Hold it only while claiming this local run.
    await withLock(path, () => {
      if (claimHeld(readText(pidFile))) throw new LockTimeout(path);
      writePrivateFile(pidFile, JSON.stringify({ pid: process.pid, started: Date.now() }));
    });
    try {
      const threads = readCheckpoint(path);
      problem = "could not list Amp threads; check AMP_THREADS_TOKEN and connectivity";
      const listed = await listThreads(ampToken);
      sync.discovered = listed.size;
      problem = "could not save state/seshi/amp-sync.json";
      for (const [id, { count, busy }] of listed) {
        const previous = threads[id] ?? 0;
        if (
          id === process.env.AMP_THREAD_ID ||
          id === process.env.AMP_CURRENT_THREAD_ID ||
          count === previous
        ) {
          sync.skipped++;
        } else if (busy) {
          sync.deferred++;
        } else if (count < previous) {
          counts.conflict++;
          report(id, "thread has fewer messages than last time (edited?)");
        } else if (await submit(id, count)) {
          threads[id] = count;
          writePrivateFile(path, jsonText({ version: 1, threads }));
        }
      }
    } finally {
      rmSync(pidFile, { force: true });
    }
  }
  const manual = stdin || ids !== undefined;
  console.log(JSON.stringify(manual ? counts : { ...sync, ...counts }));
  if (counts.failed || counts.conflict || (manual && (counts.filtered || counts.dropped)))
    process.exitCode = 1;
} catch (error) {
  console.error("import-amp:", error instanceof LockTimeout ? "sync already locked" : problem);
  console.error(USAGE);
  process.exitCode = 1;
}
