#!/usr/bin/env bun
import { spawn } from "node:child_process";
/**
 * Benchmark a backfill against a real `seshi serve`: many sessions uploaded at once, then the
 * worker indexing them for search. It samples the server's CPU and memory the whole time and
 * prints one JSON summary, so two runs (two configs, or two commits) can be compared.
 *
 *   bun scripts/bench/ingest.ts [--sessions 300] [--turns 40] [--concurrency 16]
 *     [--backend sqlite|lance] [--toml '<extra seshi.toml lines>'] [--label name]
 *     [--result-chars 0] [--backlog] [--timeout 600] [--out file.json]
 *   bun scripts/bench/ingest.ts --session-mb 200 [--chunk-mb 8] [--result-chars 8000]
 *
 * With --session-mb the run is one session of about that many MB of transcript instead of many
 * small ones (--sessions and --turns are ignored). It is sent whole, as a backfill or a first
 * upload is, or with --chunk-mb in pieces of at most that many MB, as seshi's uploader sends a
 * live session: the first at offset 0, each next from the `bytes_total` the last answer gave.
 * The summary says whether the server took it (`refused` names the error), how long each piece
 * took, and the server's peak memory: the numbers to compare when a change moves the size a
 * session can have.
 *
 * With --backlog the sessions are uploaded to an API-only server first, and the worker starts
 * on them all at once afterwards: a backfill the worker is behind on, measured alone.
 *
 * The client behaves as seshi's uploader does: an answer of 429 or 503 is retried after its
 * Retry-After (1 s without one). Everything lives in a temporary folder, removed at the end.
 * Linux only: it reads /proc for the server's CPU time and resident memory.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    sessions: { type: "string", default: "300" },
    turns: { type: "string", default: "40" },
    "result-chars": { type: "string", default: "0" },
    concurrency: { type: "string", default: "16" },
    backend: { type: "string", default: "lance" },
    toml: { type: "string", default: "" },
    label: { type: "string", default: "" },
    timeout: { type: "string", default: "600" },
    out: { type: "string" },
    keep: { type: "boolean", default: false },
    backlog: { type: "boolean", default: false },
    "session-mb": { type: "string", default: "0" },
    "chunk-mb": { type: "string", default: "0" },
  },
});

const MB = 1024 * 1024;
/** One session of this many MB of transcript instead of `--sessions` of `--turns` (0: off). */
const SESSION_MB = Number(values["session-mb"]);
/** With `--session-mb`, the most MB one request carries; 0 sends the session whole. */
const CHUNK_MB = Number(values["chunk-mb"]);
for (const [flag, n] of [
  ["session-mb", SESSION_MB],
  ["chunk-mb", CHUNK_MB],
] as const) {
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${flag} must be 0 or more, not ${n}`);
}
if (CHUNK_MB > 0 && SESSION_MB === 0) throw new Error("--chunk-mb needs --session-mb");

const SESSIONS = SESSION_MB > 0 ? 1 : Number(values.sessions);
const TURNS = Number(values.turns);
/** Characters added to each tool result, for sessions whose events are large (0: none). */
const RESULT_CHARS = Number(values["result-chars"]);
if (!Number.isSafeInteger(RESULT_CHARS) || RESULT_CHARS < 0) {
  throw new Error(
    `--result-chars must be a whole number of 0 or more, not ${values["result-chars"]}`,
  );
}
const CONCURRENCY = Number(values.concurrency);
const TIMEOUT_MS = Number(values.timeout) * 1000;
const REPO = resolve(import.meta.dir, "../..");
const MAIN = join(REPO, "apps/seshi/src/main-server.ts");
const TICKS = 100; // USER_HZ on Linux
const SAMPLE_MS = 100;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => ok(port));
    });
  });
}

/** A Claude Code transcript of `turns` turns, each about 1.5 KB (plus `RESULT_CHARS` in each
 * tool result): a user ask, an assistant answer with a tool call, its result. Distinct words
 * per session so the index has work. */
function transcript(session: string, turns: number): string {
  const lines: string[] = [];
  const start = Date.parse("2026-11-01T00:00:00Z");
  let tick = 0;
  const stamp = () => new Date(start + 1000 * tick++).toISOString();
  const cwd = "/home/bench/project";
  for (let i = 0; i < turns; i++) {
    const words = Array.from({ length: 60 }, (_, w) => `w${session.slice(0, 6)}x${i}y${w}`).join(
      " ",
    );
    lines.push(
      JSON.stringify({
        type: "user",
        uuid: `${session}-u${i}`,
        timestamp: stamp(),
        cwd,
        gitBranch: "main",
        sessionId: session,
        message: { role: "user", content: `Turn ${i}: refactor module ${i}. ${words}` },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: `${session}-a${i}`,
        timestamp: stamp(),
        sessionId: session,
        message: {
          role: "assistant",
          model: "claude-bench",
          content: [
            { type: "text", text: `I will read the file and change it. ${words}` },
            {
              type: "tool_use",
              id: `${session}-t${i}`,
              name: "Read",
              input: { file_path: `${cwd}/src/module${i}.ts` },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: `${session}-r${i}`,
        timestamp: stamp(),
        sessionId: session,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: `${session}-t${i}`,
              content: `export function module${i}() { return ${i}; } // ${words}${filler(RESULT_CHARS, i)}`,
            },
          ],
        },
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** A transcript of one session, of whole turns, of at least `bytes` bytes. */
function sized(session: string, bytes: number): string {
  const per = Buffer.byteLength(transcript(session, 1));
  return transcript(session, Math.max(1, Math.ceil(bytes / per)));
}

/** `text` in pieces of whole lines, each at most `bytes` (a longer line alone); 0: one piece. */
function split(text: string, bytes: number): string[] {
  if (bytes <= 0) return [text];
  const pieces: string[] = [];
  let from = 0;
  while (from < text.length) {
    // Characters are bytes here: the transcript is ASCII.
    let end = text.lastIndexOf("\n", Math.min(text.length, from + bytes) - 1);
    if (end < from) end = text.indexOf("\n", from);
    if (end === -1) end = text.length - 1;
    pieces.push(text.slice(from, end + 1));
    from = end + 1;
  }
  return pieces;
}

/** `chars` characters of distinct words, or nothing. */
function filler(chars: number, seed: number): string {
  if (chars <= 0) return "";
  let out = "";
  for (let n = 0; out.length < chars; n++) out += ` f${seed}z${n}`;
  return `\n${out.slice(0, chars)}`;
}

/** What the worker's LanceDB compactions did, from the server's log: how many by trigger, and
 * how long they took in all. */
function compactions(log: string): { count: number; seconds: number; by: Record<string, number> } {
  let count = 0;
  let ms = 0;
  const by: Record<string, number> = {};
  for (const m of log.matchAll(
    /search\.lance compact generation=\S* trigger=(\w+) .*?duration_ms=(\d+)/g,
  )) {
    count++;
    ms += Number(m[2]);
    by[m[1] as string] = (by[m[1] as string] ?? 0) + 1;
  }
  return { count, seconds: +(ms / 1000).toFixed(1), by };
}

/** Every process in the tree under `root`, by reading /proc. */
function tree(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const list = children.get(ppid) ?? [];
      list.push(Number(name));
      children.set(ppid, list);
    } catch {}
  }
  const out: number[] = [];
  const walk = (pid: number) => {
    out.push(pid);
    for (const c of children.get(pid) ?? []) walk(c);
  };
  walk(root);
  return out;
}

function sample(root: number): { cpuTicks: number; rssBytes: number } {
  let cpuTicks = 0;
  let rssBytes = 0;
  for (const pid of tree(root)) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      cpuTicks += Number(f[11]) + Number(f[12]); // utime, stime
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const rss = /VmRSS:\s+(\d+) kB/.exec(status);
      if (rss) rssBytes += Number(rss[1]) * 1024;
    } catch {}
  }
  return { cpuTicks, rssBytes };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] as number;
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "seshi-bench-"));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const config = join(dir, "seshi.toml");
  const writeConfig = (roles: string[]) =>
    writeFileSync(
      config,
      `[server]
listen = "127.0.0.1:${port}"
roles = ${JSON.stringify(roles)}

[store]
url = "file://${dir}/bucket"

[search]
backend = "${values.backend}"
interval = "1s"
${values.toml}
`,
    );
  writeConfig(["api", "worker"]);
  const env = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "xdg"),
    SESHI_KEYCHAIN: "false",
  };
  const init = Bun.spawnSync(["bun", MAIN, "admin", "init", "--config", config, "--json"], {
    env,
    cwd: dir,
  });
  if (init.exitCode !== 0) throw new Error(`admin init failed: ${init.stderr.toString()}`);
  const admin = JSON.parse(init.stdout.toString()) as {
    admin: { token: string };
    org_key: { token: string };
  };

  const log = join(dir, "serve.log");
  let serve: ReturnType<typeof spawn> | undefined;
  let pid = 0;
  const waitFor = async (path: string) => {
    for (let i = 0; ; i++) {
      try {
        if ((await fetch(`${url}${path}`)).ok) return;
      } catch {}
      if (i > 240) throw new Error(`serve not ready:\n${readFileSync(log, "utf8")}`);
      await sleep(250);
    }
  };
  const launch = () => {
    serve = spawn("bash", ["-c", `exec bun ${MAIN} serve --config ${config} >>${log} 2>&1`], {
      env,
      cwd: dir,
    });
    pid = serve.pid as number;
  };
  const start = async () => {
    launch();
    await waitFor("/healthz");
  };
  const stop = async () => {
    const child = serve;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    await exited;
  };
  try {
    await start();
    const sessions = Array.from(
      { length: SESSIONS },
      (_, i) => `${(i + 1).toString(16).padStart(8, "0")}-bench-0000-0000-000000000000`,
    );
    const bodies =
      SESSION_MB > 0
        ? []
        : sessions.map((s) =>
            JSON.stringify({
              format: "claude-code",
              encoding: "jsonl",
              session_id: s,
              transcript: transcript(s, TURNS),
            }),
          );
    // One large session: its transcript, and the pieces it is sent in.
    // One large session, ending with a user line that names a word no other line has: a search
    // finds it once the index has read the last piece, whatever piece the cut leaves it in.
    // (A plain word: a long random one would look like a secret and be redacted.)
    const lastWord = "benchfinalturn";
    const body = SESSION_MB > 0 ? sized(sessions[0] as string, SESSION_MB * MB) : "";
    const lastTurnAt = body
      ? (
          JSON.parse(body.slice(body.lastIndexOf("\n", body.length - 2) + 1)) as {
            timestamp: string;
          }
        ).timestamp
      : "";
    const large = body
      ? `${body}${JSON.stringify({
          type: "user",
          uuid: `${sessions[0]}-end`,
          timestamp: new Date(Date.parse(lastTurnAt) + 1000).toISOString(),
          sessionId: sessions[0],
          message: { role: "user", content: `That is all for now: ${lastWord}` },
        })}\n`
      : "";
    const pieces = SESSION_MB > 0 ? split(large, CHUNK_MB * MB) : [];
    const bytes =
      SESSION_MB > 0 ? Buffer.byteLength(large) : bodies.reduce((n, b) => n + b.length, 0);

    // Upload phase.
    const statuses: Record<string, number> = {};
    const latencies: number[] = [];
    let retries = 0;
    let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= bodies.length) return;
        for (;;) {
          const start = performance.now();
          const res = await fetch(`${url}/v1/sessions`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${admin.org_key.token}`,
              "x-seshi-user": "bench",
              "content-type": "application/json",
            },
            body: bodies[i],
          });
          await res.arrayBuffer();
          statuses[res.status] = (statuses[res.status] ?? 0) + 1;
          if (res.status === 429 || res.status === 503) {
            retries++;
            const after = Number(res.headers.get("retry-after") ?? "1");
            await sleep((Number.isFinite(after) ? after : 1) * 1000);
            continue;
          }
          latencies.push(performance.now() - start);
          break;
        }
      }
    };
    const uploadAll = () =>
      SESSION_MB > 0
        ? sendPieces()
        : Promise.all(Array.from({ length: CONCURRENCY }, worker)).then(() => undefined);

    // The large session, piece by piece, each from where the server says the log ends.
    let refused: { status: number; code?: string; message?: string; at_mb: number } | undefined;
    let sentBytes = 0;
    const sendPieces = async () => {
      let offset = 0;
      for (const piece of pieces) {
        for (;;) {
          const start = performance.now();
          const res = await fetch(`${url}/v1/sessions`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${admin.org_key.token}`,
              "x-seshi-user": "bench",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              format: "claude-code",
              encoding: "jsonl",
              session_id: sessions[0],
              transcript: piece,
              ...(offset > 0 ? { offset } : {}),
            }),
          });
          const answer = (await res.json().catch(() => ({}))) as {
            bytes_total?: number;
            error?: { code?: string; message?: string };
          };
          statuses[res.status] = (statuses[res.status] ?? 0) + 1;
          if (res.status === 429 || res.status === 503) {
            retries++;
            const after = Number(res.headers.get("retry-after") ?? "1");
            await sleep((Number.isFinite(after) ? after : 1) * 1000);
            continue;
          }
          latencies.push(performance.now() - start);
          if (res.status >= 300) {
            refused = {
              status: res.status,
              code: answer.error?.code,
              message: answer.error?.message,
              at_mb: +(offset / MB).toFixed(1),
            };
            return;
          }
          offset = answer.bytes_total ?? offset + Buffer.byteLength(piece);
          sentBytes = offset;
          break;
        }
      }
    };

    // A backlog: the index caught up on nothing, then every session uploaded with no worker
    // running, then the worker started on them.
    let backlogUpload: number | undefined;
    let logFrom = 0;
    if (values.backlog) {
      await waitFor("/readyz");
      await stop();
      writeConfig(["api"]);
      await start();
      const began = performance.now();
      await uploadAll();
      backlogUpload = performance.now() - began;
      await stop();
      writeConfig(["api", "worker"]);
      // Sampled from its start: the worker may read the backlog before it answers. Its
      // compactions are those it logs from here.
      logFrom = statSync(log).size;
      launch();
    }

    // Sample the server for the whole run.
    const samples: { at: number; cpu: number; rss: number }[] = [];
    const t0 = performance.now();
    let last = sample(pid);
    let lastAt = t0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        await sleep(SAMPLE_MS);
        const now = performance.now();
        const s = sample(pid);
        const cpu = ((s.cpuTicks - last.cpuTicks) / TICKS / ((now - lastAt) / 1000)) * 100;
        samples.push({ at: now - t0, cpu, rss: s.rssBytes });
        last = s;
        lastAt = now;
      }
    })();
    const cpuAtStart = last.cpuTicks;

    if (values.backlog) await waitFor("/healthz");
    let uploadedAt = 0;
    if (!values.backlog) {
      await uploadAll();
      uploadedAt = performance.now() - t0;
    }

    // Index phase: wait until search has every session, and the indexer has nothing waiting.
    const asAdmin = { authorization: `Bearer ${admin.admin.token}` };
    const upToDate = async (): Promise<boolean> => {
      if (SESSION_MB === 0 || refused) return true;
      const res = await fetch(
        `${url}/v1/search?q=${lastWord}&owner=bench&since=2000-01-01T00:00:00Z`,
        { headers: asAdmin },
      );
      if (!res.ok) return false;
      const answer = (await res.json()) as { results?: unknown[] };
      return (answer.results?.length ?? 0) > 0;
    };
    let indexedAt: number | undefined;
    let status: unknown;
    while (performance.now() - t0 < TIMEOUT_MS) {
      const res = await fetch(`${url}/v1/admin/jobs`, {
        headers: { authorization: `Bearer ${admin.admin.token}` },
      });
      status = await res.json();
      const jobs = (status as { jobs?: { name: string; backlog?: Record<string, number> }[] }).jobs;
      const search = jobs?.find((j) => j.name === "search-index");
      // A refused session is never indexed: nothing to wait for. Otherwise every session is in
      // the index and, for the one large session, a search finds its last line's word: the
      // session's row is there from its first piece on, so neither it nor the index's counts
      // say whether the index has read the last piece. This needs user messages indexed (the
      // default `[search] events`); without them the wait runs to --timeout.
      const indexed = (search?.backlog?.sessions ?? 0) >= SESSIONS && (await upToDate());
      if (refused || indexed) {
        if (!refused) indexedAt = performance.now() - t0;
        break;
      }
      await sleep(500);
    }
    // Keep sampling a little past the end, for what the worker does once caught up.
    await sleep(2000);
    sampling = false;
    await sampler;
    const total = (performance.now() - t0) / 1000;
    const cpuSeconds = (last.cpuTicks - cpuAtStart) / TICKS;

    const cpus = samples.map((s) => s.cpu).sort((a, b) => a - b);
    const rss = samples.map((s) => s.rss);
    const lat = latencies.sort((a, b) => a - b);
    const summary = {
      label: values.label || undefined,
      backend: values.backend,
      toml: values.toml || undefined,
      sessions: SESSIONS,
      turns: TURNS,
      result_chars: RESULT_CHARS || undefined,
      concurrency: CONCURRENCY,
      upload_mb: +(bytes / 1048576).toFixed(1),
      upload_s: +((backlogUpload ?? uploadedAt) / 1000).toFixed(1),
      backlog: values.backlog || undefined,
      indexed_s: indexedAt === undefined ? null : +(indexedAt / 1000).toFixed(1),
      wall_s: +total.toFixed(1),
      statuses,
      retries,
      latency_ms: {
        p50: Math.round(percentile(lat, 50)),
        p95: Math.round(percentile(lat, 95)),
        max: Math.round(lat.at(-1) ?? 0),
      },
      cpu_seconds: +cpuSeconds.toFixed(1),
      cpu_pct: {
        mean: Math.round((cpuSeconds / total) * 100),
        p95: Math.round(percentile(cpus, 95)),
        max: Math.round(cpus.at(-1) ?? 0),
      },
      compactions: compactions(readFileSync(log).subarray(logFrom).toString("utf8")),
      rss_mb: {
        peak: Math.round(Math.max(...rss) / 1048576),
        end: Math.round((rss.at(-1) ?? 0) / 1048576),
      },
      ...(SESSION_MB > 0
        ? {
            session_mb: +(bytes / MB).toFixed(1),
            chunk_mb: CHUNK_MB || undefined,
            pieces: pieces.length,
            stored_mb: +(sentBytes / MB).toFixed(1),
            refused,
          }
        : {}),
      ...(indexedAt === undefined && !refused ? { last_status: status } : {}),
    };
    console.log(JSON.stringify(summary, null, 2));
    if (values.out) writeFileSync(values.out, `${JSON.stringify({ summary, samples }, null, 1)}\n`);
  } finally {
    await stop();
    if (!values.keep) rmSync(dir, { recursive: true, force: true });
    else console.error(`kept ${dir}`);
  }
}

await main();
