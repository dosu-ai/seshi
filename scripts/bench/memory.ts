#!/usr/bin/env bun
/**
 * Does `seshi serve` give its memory back? Runs a list of steps against a real server and
 * samples each of its processes once a second: resident memory (anonymous apart from file
 * pages), and for the main process the JS heap and what native code holds (`memory-probe.ts`).
 * Prints one line per step (start, peak, end) and keeps every sample in `--out`.
 *
 *   bun scripts/bench/memory.ts --out run.json [--backend lance|sqlite] [--toml '…']
 *     [--interval 1s] [--env K=V]… step…
 *
 * `--words zipf` draws the text from 40,000 words, as real text does; by default every event has
 * words of its own, as in scripts/bench/ingest.ts, which makes the full-text index larger.
 *
 * Steps:
 *   load:SESSIONS:TURNS[:RESULT_CHARS[:CONCURRENCY]]   upload new sessions, wait for the index
 *   big:MB:CHUNK_MB[:RESULT_CHARS]                     one session in pieces, wait for the index
 *   search:SECONDS[:CONCURRENCY]   sql:SECONDS[:CONCURRENCY]
 *   idle:SECONDS   gc   trim (malloc_trim)
 *   api / worker                                       restart without / with the worker role
 *   reindex                                            restart with SQLite's index file deleted
 *   break / mend                                       make the index's folder refuse writes / take them
 *   nowait / wait                                      whether load and big wait for the index
 *
 * SQL on LanceDB needs `--extensions DIR`, holding DuckDB's extension as
 * `<version>/<platform>/lance.duckdb_extension` (pinned in scripts/duckdb-extensions.json).
 * `--bin FILE` runs a built server instead of the source: resident memory only, no probe.
 * Linux x86-64 with glibc only.
 *
 * What it showed on 8 cores at 2098c0c5 (LanceDB): the memory compactions free stays resident.
 *   load:4:2000 idle:20 big:32:8 idle:60 gc trim              2.7 GB idle, 0.65 after trim (3 min)
 *   big:256:8 idle:60 big:1024:8 idle:900 gc trim             10 GB idle (needs 16 GB, 45 min)
 * Compare `--env MALLOC_ARENA_MAX=2`, which leaves about 1 GB in the first.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    backend: { type: "string", default: "lance" },
    toml: { type: "string", default: "" },
    interval: { type: "string", default: "1s" },
    out: { type: "string" },
    env: { type: "string", multiple: true, default: [] },
    repo: { type: "string" },
    extensions: { type: "string" },
    bin: { type: "string" },
    timeout: { type: "string", default: "900" },
    keep: { type: "boolean", default: false },
    words: { type: "string", default: "unique" },
  },
});
const MB = 1024 * 1024;
const REPO = resolve(values.repo ?? join(import.meta.dir, "../.."));
const MAIN = join(REPO, "apps/seshi/src/main-server-sql.ts");
const PROBE = join(import.meta.dir, "memory-probe.ts");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);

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

/** With `--words zipf`, text as people's is: 40,000 words, the common ones far more often
 * (Zipf 1.07, as docs/seshi/search-spike), rather than words no other event has. */
const ZIPF: string[] = [];
if (values.words === "zipf") {
  const weights = Array.from({ length: 40_000 }, (_, i) => 1 / (i + 1) ** 1.07);
  const total = weights.reduce((a, b) => a + b, 0);
  const SLOTS = 1 << 20;
  let at = 0;
  let sum = 0;
  weights.forEach((w, i) => {
    sum += w / total;
    // Letters, so a word is one token and no secret: "ba", "be", ... by syllables.
    let word = "";
    for (let n = i + 1; n > 0; n = Math.floor(n / 70))
      word += "bcdfghklmnprst"[n % 14] + ("aeiou"[Math.floor(n / 14) % 5] as string);
    while (at < sum * SLOTS && at < SLOTS) ZIPF[at++] = word;
  });
  while (at < SLOTS) ZIPF[at++] = "ba";
}
let seed = 1;
const zipf = (): string => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return ZIPF[seed >>> 12] as string;
};

/** Lines of a Claude Code transcript, turn by turn, until `done(bytes, turns)`. */
function* turns(session: string, chars: number, from = 0): Generator<string> {
  const start = Date.parse("2026-12-01T00:00:00Z");
  const cwd = "/home/bench/project";
  for (let i = from; ; i++) {
    const at = (n: number) => new Date(start + 1000 * (3 * i + n)).toISOString();
    let words = "";
    for (let w = 0; w < 60; w++)
      words += ZIPF.length ? `${zipf()} ` : `w${session.slice(0, 8)}x${i}y${w} `;
    let filler = "";
    for (let n = 0; filler.length < chars; n++)
      filler += ZIPF.length ? ` ${zipf()}` : ` f${i}z${n}`;
    const base = { sessionId: session, cwd, gitBranch: "main" };
    yield `${JSON.stringify({ type: "user", uuid: `${session}-u${i}`, timestamp: at(0), ...base, message: { role: "user", content: `Turn ${i}: refactor module ${i}. ${words}` } })}\n${JSON.stringify(
      {
        type: "assistant",
        uuid: `${session}-a${i}`,
        timestamp: at(1),
        ...base,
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
      },
    )}\n${JSON.stringify({ type: "user", uuid: `${session}-r${i}`, timestamp: at(2), ...base, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `${session}-t${i}`, content: `export function module${i}() {} // ${words}${filler}` }] } })}\n`;
  }
}

interface Proc {
  pid: number;
  kind: "main" | "sql";
  rss: number;
  anon: number;
}
function sample(root: number): Proc[] {
  const parents = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      parents.set(ppid, [...(parents.get(ppid) ?? []), Number(name)]);
    } catch {}
  }
  const out: Proc[] = [];
  const walk = (pid: number) => {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const kb = (key: string) => Number(new RegExp(`${key}:\\s+(\\d+)`).exec(status)?.[1] ?? 0);
      out.push({
        pid,
        kind: pid === root ? "main" : "sql",
        rss: Math.round(kb("VmRSS") / 1024),
        anon: Math.round(kb("RssAnon") / 1024),
      });
    } catch {}
    for (const c of parents.get(pid) ?? []) walk(c);
  };
  walk(root);
  return out;
}

const dir = mkdtempSync(join(tmpdir(), "seshi-mem-"));
const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const config = join(dir, "seshi.toml");
const log = join(dir, "serve.log");
const memLog = join(dir, "mem.jsonl");
const memCtl = join(dir, "mem.ctl");
const writeConfig = (roles: string[]) =>
  writeFileSync(
    config,
    `[server]\nlisten = "127.0.0.1:${port}"\nroles = ${JSON.stringify(roles)}\n\n[worker]\nheartbeat_interval = "2s"\n\n[store]\nurl = "file://${dir}/bucket"\n\n[search]\nbackend = "${values.backend}"\ninterval = "${values.interval}"\n${values.toml.replaceAll("\\n", "\n")}\n${values.extensions ? `\n[search.sql]\nextensions = "${values.extensions}"\n` : ""}`,
  );
writeConfig(["api", "worker"]);
const env: Record<string, string | undefined> = {
  ...process.env,
  HOME: dir,
  XDG_CONFIG_HOME: join(dir, "xdg"),
  SESHI_KEYCHAIN: "false",
  MEMPROBE_LOG: memLog,
  MEMPROBE_CTL: memCtl,
};
for (const pair of values.env)
  env[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1);
const init = Bun.spawnSync(
  [
    ...(values.bin ? [resolve(values.bin)] : ["bun", MAIN]),
    "admin",
    "init",
    "--config",
    config,
    "--json",
  ],
  { env, cwd: dir },
);
if (init.exitCode !== 0) throw new Error(`admin init failed: ${init.stderr.toString()}`);
const admin = JSON.parse(init.stdout.toString()) as {
  admin: { token: string };
  org_key: { token: string };
};
const asAdmin = { authorization: `Bearer ${admin.admin.token}` };

let serve: ReturnType<typeof spawn> | undefined;
const start = async (roles: string[]) => {
  writeConfig(roles);
  serve = spawn(
    "bash",
    [
      "-c",
      `exec ${values.bin ? resolve(values.bin) : `bun --preload ${PROBE} ${MAIN}`} serve --config ${config} >>${log} 2>&1`,
    ],
    { env, cwd: dir },
  );
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${url}/healthz`)).ok) return;
    } catch {}
    if (i > 480) throw new Error(`serve not ready:\n${readFileSync(log, "utf8").slice(-3000)}`);
    await sleep(250);
  }
};
const stop = async () => {
  const child = serve;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await exited;
};

const samples: { at: number; step: string; procs: Proc[] }[] = [];
let step = "start";
let running = true;
const sampler = (async () => {
  while (running) {
    if (serve?.pid) samples.push({ at: Date.now(), step, procs: sample(serve.pid) });
    await sleep(1000);
  }
})();

let sessions = 0;
let wait = true;
const statuses: Record<string, number> = {};
const post = async (body: string, user = "bench") => {
  for (;;) {
    const res = await fetch(`${url}/v1/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${admin.org_key.token}`,
        "x-seshi-user": user,
        "content-type": "application/json",
      },
      body,
    });
    const answer = (await res.json().catch(() => ({}))) as { bytes_total?: number };
    statuses[res.status] = (statuses[res.status] ?? 0) + 1;
    if (res.status === 429 || res.status === 503) {
      await sleep(Number(res.headers.get("retry-after") ?? "1") * 1000);
      continue;
    }
    if (res.status >= 300) say(`  refused ${res.status} ${JSON.stringify(answer).slice(0, 300)}`);
    return answer;
  }
};
const nextId = () => `${(++sessions).toString(16).padStart(8, "0")}-bench-0000-0000-000000000000`;

/** Until a pass of the indexer that began after now found nothing left to read. */
const indexed = async () => {
  if (!wait) return;
  const from = Date.now();
  let error = "";
  for (;;) {
    const res = await fetch(`${url}/v1/admin/jobs`, { headers: asAdmin });
    const { jobs } = (await res.json()) as {
      jobs?: {
        name: string;
        last?: {
          runs?: number;
          last_started?: string;
          last_finished?: string;
          last_outcome?: string;
          last_error?: { message: string };
          last_summary?: Record<string, number>;
        };
      }[];
    };
    const job = jobs?.find((j) => j.name === "search-index")?.last;
    if (job?.last_error && job.last_error.message !== error) {
      error = job.last_error.message;
      say(`  index job failed: ${error.slice(0, 400)}`);
    }
    if (
      job?.last_outcome === "ok" &&
      Date.parse(job.last_started ?? "") > from &&
      Date.parse(job.last_finished ?? "") >= Date.parse(job.last_started ?? "") &&
      job.last_summary?.entries === 0
    )
      return;
    if (Date.now() - from > Number(values.timeout) * 1000) {
      say(`  not indexed after ${values.timeout} s: ${JSON.stringify(job).slice(0, 600)}`);
      return;
    }
    await sleep(500);
  }
};

const pool = async (n: number, fn: (i: number) => Promise<void>) => {
  await Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
};
const probes = () =>
  existsSync(memLog)
    ? readFileSync(memLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, number | string>)
    : [];

async function run(name: string, args: number[]): Promise<void> {
  if (name === "load") {
    const [count = 1, n = 40, chars = 0, concurrency = 8] = args;
    let left = count;
    let bytes = 0;
    await pool(concurrency, async () => {
      while (left-- > 0) {
        const id = nextId();
        const gen = turns(id, chars);
        const parts: string[] = [];
        for (let i = 0; i < n; i++) parts.push(gen.next().value as string);
        const transcript = parts.join("");
        bytes += transcript.length;
        await post(
          JSON.stringify({ format: "claude-code", encoding: "jsonl", session_id: id, transcript }),
        );
      }
    });
    say(`  uploaded ${Math.round(bytes / MB)} MB`);
    await indexed();
  } else if (name === "big") {
    const [mb = 100, chunk = 8, chars = 8000] = args;
    const id = nextId();
    const gen = turns(id, chars);
    let offset = 0;
    let held = "";
    while (offset < mb * MB) {
      const parts = held ? [held] : [];
      let size = held.length;
      held = "";
      for (;;) {
        const next = gen.next().value as string;
        if (size + next.length > chunk * MB && size > 0) {
          held = next;
          break;
        }
        parts.push(next);
        size += next.length;
      }
      const answer = await post(
        JSON.stringify({
          format: "claude-code",
          encoding: "jsonl",
          session_id: id,
          transcript: parts.join(""),
          ...(offset > 0 ? { offset } : {}),
        }),
      );
      if (answer.bytes_total === undefined) break;
      offset = answer.bytes_total;
    }
    say(`  stored ${Math.round(offset / MB)} MB`);
    await indexed();
  } else if (name === "search" || name === "sql") {
    const [seconds = 60, concurrency = 4] = args;
    const until = Date.now() + seconds * 1000;
    let done = 0;
    const seen: Record<string, number> = {};
    await pool(concurrency, async (me) => {
      for (let i = me; Date.now() < until; i += concurrency) {
        const s = (1 + (i % Math.max(1, sessions))).toString(16).padStart(8, "0");
        const q = [
          `refactor`,
          `module${i % 500}`,
          `w${s}x${i % 40}y3`,
          `"change it"`,
          `refac*`,
          `read file module`,
        ][i % 6] as string;
        const statement = [
          "SELECT role, count(*) AS n, max(length(text)) AS longest FROM events GROUP BY 1 ORDER BY 2 DESC",
          `SELECT archive_id, count(*) AS n FROM events WHERE text LIKE '%module${i}%' GROUP BY 1 ORDER BY 2 DESC LIMIT 50`,
          "SELECT s.owner, count(*) AS n FROM events e JOIN sessions s USING (owner, archive_id) GROUP BY 1",
          `SELECT archive_id, seq, text FROM events ORDER BY ts DESC, seq LIMIT 200`,
          `SELECT count(DISTINCT text) AS n FROM events`,
        ][i % 5];
        const res =
          name === "search"
            ? await fetch(
                `${url}/v1/search?q=${encodeURIComponent(q)}&owner=bench&since=2000-01-01T00:00:00Z${i % 2 ? "&sort=recent" : ""}`,
                { headers: asAdmin },
              )
            : await fetch(`${url}/v1/sql`, {
                method: "POST",
                headers: { ...asAdmin, "content-type": "application/json" },
                body: JSON.stringify({ sql: statement }),
              });
        const text = await res.text();
        const key = res.ok ? "200" : `${res.status} ${text.slice(0, 160)}`;
        seen[key] = (seen[key] ?? 0) + 1;
        done++;
        if (!res.ok) await sleep(200);
      }
    });
    say(
      `  ${done} requests ${JSON.stringify(Object.fromEntries(Object.entries(seen).slice(0, 5)))}`,
    );
  } else if (name === "idle") {
    await sleep((args[0] ?? 60) * 1000);
  } else if (name === "gc" || name === "trim") {
    if (values.bin) {
      say("  no probe in a built binary");
      return;
    }
    writeFileSync(memCtl, name);
    while (existsSync(memCtl)) await sleep(200);
    await sleep(4000);
    for (const p of probes()
      .filter((p) => p.event)
      .slice(-2))
      say(`  ${JSON.stringify(p)}`);
  } else if (name === "api" || name === "worker") {
    await stop();
    await start(name === "api" ? ["api"] : ["api", "worker"]);
    if (name === "worker") await indexed();
  } else if (name === "reindex") {
    // A server that finds no index and reads the whole bucket: SQLite's on a new disk.
    await stop();
    for (const index of new Bun.Glob("**/search/**/*.sqlite*").scanSync({ cwd: dir, dot: true }))
      rmSync(join(dir, index));
    await start(["api", "worker"]);
    await indexed();
  } else if (name === "break" || name === "mend") {
    // The index's folder refuses writes (as a full disk or a lost credential does), so every
    // pass reads its page again and fails at the same commit.
    Bun.spawnSync(["chmod", "-R", name === "break" ? "a-w" : "u+w", join(dir, "bucket/search")]);
  } else if (name === "wait" || name === "nowait") {
    wait = name === "wait";
  } else throw new Error(`no step named ${name}`);
}

try {
  await start(["api", "worker"]);
  await sleep(3000);
  for (const spec of positionals) {
    const [name = "", ...rest] = spec.split(":");
    step = `${samples.length ? new Set(samples.map((s) => s.step)).size : 0}.${spec}`;
    samples.push({ at: Date.now(), step, procs: sample(serve?.pid as number) });
    const began = Date.now();
    await run(name, rest.map(Number));
    samples.push({ at: Date.now(), step, procs: sample(serve?.pid as number) });
    const mine = samples.filter((s) => s.step === step);
    const main = mine
      .map((s) => s.procs.find((p) => p.kind === "main"))
      .filter((p) => p !== undefined);
    const sql = mine.map((s) =>
      s.procs.filter((p) => p.kind === "sql").reduce((n, p) => n + p.rss, 0),
    );
    const last = probes().at(-1);
    say(
      `${spec} ${Math.round((Date.now() - began) / 1000)}s main rss ${main[0]?.rss} / ${Math.max(...main.map((p) => p.rss))} / ${main.at(-1)?.rss} (anon ${main.at(-1)?.anon}) sql ${sql[0]} / ${Math.max(...sql)} / ${sql.at(-1)} | js ${last?.js_heap}+${last?.js_extra} malloc used ${last?.malloc_used} free ${last?.malloc_free}`,
    );
  }
} catch (err) {
  say(`FAILED ${err}\n${existsSync(log) ? readFileSync(log, "utf8").slice(-1500) : ""}`);
} finally {
  running = false;
  await sampler;
  if (values.out) {
    writeFileSync(
      values.out,
      JSON.stringify({ argv: process.argv.slice(2), statuses, samples, probes: probes() }),
    );
    writeFileSync(`${values.out}.log`, existsSync(log) ? readFileSync(log) : "");
  }
  await stop();
  Bun.spawnSync(["chmod", "-R", "u+w", dir]);
  if (values.keep) say(`kept ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
