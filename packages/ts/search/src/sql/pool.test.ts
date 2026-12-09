import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_VIEWER } from "../viewer";
import { buildFixture, FIXTURE_NOW } from "./fixture";
import {
  residentBytes,
  SqlBusy,
  SqlCancelled,
  SqlPool,
  type SqlPoolOptions,
  scriptWorkerCommand,
} from "./pool";
import type { SqliteJob } from "./protocol";
import { sqlViews } from "./views";

let dir: string;
let index: string;
const pools: SqlPool[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "seshi-sql-pool-"));
  index = await buildFixture(join(dir, "index"));
});

afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.close()));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A fake worker: says it is ready, then runs `onRequest` (JavaScript, with `request` and
 * `answer(response)` in scope) for each line. */
function fake(name: string, onRequest: string): string[] {
  const file = join(dir, `${name}.ts`);
  writeFileSync(
    file,
    `const answer = (r: unknown) => process.stdout.write(JSON.stringify(r) + "\\n");
answer({ ready: true, pid: process.pid });
let buffered = "";
for await (const chunk of process.stdin) {
  buffered += new TextDecoder().decode(chunk);
  let nl = buffered.indexOf("\\n");
  while (nl !== -1) {
    const request = JSON.parse(buffered.slice(0, nl));
    buffered = buffered.slice(nl + 1);
    nl = buffered.indexOf("\\n");
    ${onRequest}
  }
}
`,
  );
  return [process.execPath, file];
}

function pool(options: Partial<ConstructorParameters<typeof SqlPool>[0]> = {}): SqlPool {
  const made = new SqlPool({
    command: scriptWorkerCommand(),
    workers: 1,
    workerMemory: 2 * 1024 ** 3,
    ...options,
  });
  pools.push(made);
  return made;
}

function request(sql: string, timeout = 2_000): SqliteJob {
  return {
    engine: "sqlite",
    setup: {
      file: index,
      views: sqlViews("sqlite", LOCAL_VIEWER, { since: 0, until: FIXTURE_NOW }),
    },
    sql,
    limits: { timeout_ms: timeout, max_rows: 1000, max_bytes: 1024 * 1024 },
  };
}

/** A `spawn` that throws on the calls numbered in `refuse` (from 1) and starts the real
 * process otherwise. */
function failing(refuse: number[]): NonNullable<SqlPoolOptions["spawn"]> {
  let calls = 0;
  return (command, options) => {
    calls++;
    if (refuse.includes(calls)) throw new Error(`spawn ${calls} refused`);
    return Bun.spawn(command, options);
  };
}

/** A worker that exits (7) before it is ready the first time it runs, and from then on answers
 * each query with its statement. */
function exitsOnce(name: string): string[] {
  const marker = join(dir, `${name}.started`);
  const [bun, file] = fake(
    name,
    `answer({ id: request.id, ok: true, columns: [], rows: [[Number(request.sql.split(" ")[1])]], truncated_by: null, elapsed_ms: 0 });`,
  ) as [string, string];
  writeFileSync(
    file,
    `import { existsSync, writeFileSync } from "node:fs";
if (!existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, "");
  process.exit(7);
}
${readFileSync(file, "utf8")}`,
  );
  return [bun, file];
}

/** A worker that hangs at start the first time it runs (it never says ready), and from then on
 * answers each query with its own pid. */
/** A stand-in worker process the test drives: lines it writes, when it exits, and what was
 * written to it. */
function controlled() {
  const stdout = new TransformStream<Uint8Array, Uint8Array>();
  const out = stdout.writable.getWriter();
  let exit!: (code: number | null) => void;
  const exited = new Promise<number | null>((resolve) => {
    exit = resolve;
  });
  let onKill!: () => void;
  const killed = new Promise<void>((resolve) => {
    onKill = resolve;
  });
  const written: string[] = [];
  const proc = {
    pid: 999_999,
    stdin: {
      write: (line: string) => {
        written.push(line);
        return line.length;
      },
      flush: () => 0,
      end: () => undefined,
    },
    stdout: stdout.readable,
    stderr: new ReadableStream<Uint8Array>(),
    exited,
    // SIGKILL is asked for; the process goes when the test says.
    kill: () => onKill(),
  } as unknown as Subprocess<"pipe", "pipe", "pipe">;
  return {
    proc,
    killed,
    written,
    say: (message: unknown) =>
      void out.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`)),
    exit: (code: number | null) => {
      void out.close();
      exit(code);
    },
  };
}

const FOREVER =
  "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n";

describe("the sql workers (SqlPool)", () => {
  it("run a statement in a worker process and answer its rows", async () => {
    const workers = pool();
    // Every session not removed: the window here starts at 0.
    const answer = await workers.run("ops", request("SELECT count(*) AS n FROM sessions"));
    expect(answer).toMatchObject({
      ok: true,
      columns: [{ name: "n", type: "INTEGER" }],
      rows: [[6]],
      queue_ms: expect.any(Number),
    });
  });

  it("kill a worker at the timeout, answer timeout, and run the next statement on a new one", async () => {
    const workers = pool();
    const started = Date.now();
    const answer = await workers.run("ops", request(FOREVER, 500));
    expect(answer).toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await workers.run("ops", request("SELECT 1"))).toMatchObject({ ok: true, rows: [[1]] });
    expect(workers.status().restarts).toBe(1);
  });

  it("kill a worker past its memory limit and answer memory", async () => {
    // Only the first worker reads past the limit, so its replacement answers however late a
    // reading runs.
    let first: number | undefined;
    const workers = pool({
      workerMemory: 1024 ** 2,
      pollMs: 50,
      rss: async (pid) => {
        first ??= pid;
        return pid === first ? 2 * 1024 ** 2 : 1024;
      },
    });
    const answer = await workers.run("ops", request(FOREVER, 10_000));
    expect(answer).toMatchObject({ ok: false, error: { kind: "memory" } });
    expect(await workers.run("ops", request("SELECT 1"))).toMatchObject({ ok: true });
    expect(workers.status().restarts).toBe(1);
  });

  it("answer internal when the worker dies mid-statement, then carry on", async () => {
    const workers = pool({
      command: fake(
        "dies",
        `if (request.sql === "die") process.exit(3);
         answer({ id: request.id, ok: true, columns: [], rows: [], truncated_by: null, elapsed_ms: 0 });`,
      ),
    });
    expect(await workers.run("ops", request("die"))).toMatchObject({
      ok: false,
      error: { kind: "internal", message: expect.stringContaining("exited (3)") },
    });
    expect(await workers.run("ops", request("fine"))).toMatchObject({ ok: true });
  });

  it("kill a hung worker that never answers (the watchdog)", async () => {
    const workers = pool({ command: fake("hangs", "// never answers") });
    expect(await workers.run("ops", request("anything", 300))).toMatchObject({
      ok: false,
      error: { kind: "timeout" },
    });
  });

  it("let a principal have two statements in flight, and queue a few, then refuse", async () => {
    const workers = pool({ command: fake("slow", "// never answers"), workers: 1, maxQueue: 2 });
    const held = [
      workers.run("alice", request("a", 1_000)),
      workers.run("alice", request("b", 1_000)),
    ];
    await expect(workers.run("alice", request("c", 1_000))).rejects.toBeInstanceOf(SqlBusy);
    // alice's first goes to the worker (once it has started), her second waits, then bob's: the
    // queue (2) is full for carol.
    held.push(workers.run("bob", request("d", 1_000)));
    await expect(workers.run("carol", request("e", 1_000))).rejects.toThrow(/busy/);
    await Promise.all(held);
  });

  it("give a caller the allowance it is run with, and the rest perPrincipal", async () => {
    const workers = pool({
      command: fake("slow-named", "// never answers"),
      workers: 1,
      perPrincipal: 1,
    });
    const held = [1, 2, 3, 4].map((i) =>
      workers.run("svc:dashboards", request(`s${i}`, 300), undefined, 4),
    );
    await expect(
      workers.run("svc:dashboards", request("s5", 300), undefined, 4),
    ).rejects.toBeInstanceOf(SqlBusy);
    held.push(workers.run("alice", request("a", 300)));
    await expect(workers.run("alice", request("b", 300))).rejects.toThrow(/you have 1/);
    await Promise.all(held);
  }, 15_000);

  it("keep a queue deeper than the workers waiting while they are busy", async () => {
    // Each answer takes 600 ms, so the fourth waits about 1.8 s: past startMs, which bounds
    // only a worker's start.
    const workers = pool({
      command: fake(
        "slow-answers",
        `const id = request.id;
         setTimeout(() => answer({ id, ok: true, columns: [], rows: [[request.sql]], truncated_by: null, elapsed_ms: 600 }), 600);`,
      ),
      startMs: 1_000,
    });
    const answers = await Promise.all(
      ["a", "b", "c", "d"].map((who) => workers.run(who, request(who, 1_000))),
    );
    expect(answers.map((a) => (a.ok ? a.rows[0]?.[0] : a.error.message))).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  describe("with several statements per worker (queriesPerWorker)", () => {
    /** A worker that answers each request after the ms its statement names, with the statement,
     * appends each cancel line it gets to `log`, and exits on a statement of `exit`. */
    /** Wait, up to 3 s, for `cond`. */
    async function until(cond: () => boolean): Promise<void> {
      const deadline = Date.now() + 3_000;
      while (!cond()) {
        if (Date.now() > deadline) throw new Error("timed out waiting");
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    function concurrent(name: string, log = join(dir, `${name}.log`)): string[] {
      return fake(
        name,
        `if (request.cancel !== undefined) {
           require("node:fs").appendFileSync(${JSON.stringify(log)}, request.cancel + "\\n");
           continue;
         }
         if (request.sql === "exit") process.exit(3);
         const { id, sql } = request;
         const ms = Number(sql);
         if (Number.isFinite(ms)) setTimeout(() => answer({ id, ok: true, columns: [], rows: [[sql]], truncated_by: null, elapsed_ms: ms }), ms);`,
      );
    }

    it("run several at once on one worker, and match answers that come back out of order", async () => {
      const workers = pool({ command: concurrent("overlap"), queriesPerWorker: 3 });
      const started = Date.now();
      const all = Promise.all([
        workers.run("ops", request("1200")),
        workers.run("ops", request("900")),
        workers.run("bob", request("600")),
      ]);
      await until(() => workers.status().queries === 3);
      expect(workers.status()).toMatchObject({ workers: 1, busy: 1, queries: 3, queued: 0 });
      const answers = await all;
      expect(answers.map((a) => (a.ok ? a.rows[0]?.[0] : a.error.message))).toEqual([
        "1200",
        "900",
        "600",
      ]);
      // Together, not one after the other (2.7 s and more).
      expect(Date.now() - started).toBeLessThan(2_400);
    });

    it("queue a fourth until one of the three is done", async () => {
      const workers = pool({ command: concurrent("fourth"), queriesPerWorker: 3 });
      const held = ["1000", "1000", "1000"].map((ms) =>
        workers.run(`p${ms}${Math.random()}`, request(ms)),
      );
      const fourth = workers.run("dana", request("50"));
      await until(() => workers.status().queries === 3);
      expect(workers.status()).toMatchObject({ queries: 3, queued: 1 });
      expect(await fourth).toMatchObject({ ok: true, rows: [["50"]] });
      await Promise.all(held);
    });

    it("answer a statement past its deadline timeout, and the worker's others internal, then replace it", async () => {
      const workers = pool({ command: concurrent("deadline"), queriesPerWorker: 2 });
      const [late, other] = await Promise.all([
        workers.run("ops", request("never", 300)),
        workers.run("bob", request("5000", 10_000)),
      ]);
      expect(late).toMatchObject({ ok: false, error: { kind: "timeout" } });
      expect(other).toMatchObject({
        ok: false,
        error: { kind: "internal", message: expect.stringContaining("another statement") },
      });
      expect(await workers.run("ops", request("10"))).toMatchObject({ ok: true });
      expect(workers.status().restarts).toBe(1);
    });

    it("let the worker's other statements finish when one runs out its time first", async () => {
      const workers = pool({ command: concurrent("first-out"), queriesPerWorker: 2 });
      const quick = workers.run("bob", request("100", 5_000));
      const late = workers.run("ops", request("never", 400));
      expect(await quick).toMatchObject({ ok: true, rows: [["100"]] });
      expect(await late).toMatchObject({ ok: false, error: { kind: "timeout" } });
    });

    it("answer every statement a worker held when it exits, and replace it", async () => {
      const workers = pool({ command: concurrent("exits"), queriesPerWorker: 3 });
      const held = [workers.run("a", request("5000")), workers.run("b", request("5000"))];
      await new Promise((r) => setTimeout(r, 100));
      const killer = workers.run("c", request("exit"));
      for (const answer of await Promise.all([...held, killer])) {
        expect(answer).toMatchObject({ ok: false, error: { kind: "internal" } });
      }
      expect(await workers.run("ops", request("10"))).toMatchObject({ ok: true });
    });

    it("past workerMemory, stop the oldest statement first, and keep the worker once it is back under", async () => {
      const log = join(dir, "cancel-ok.log");
      writeFileSync(log, "");
      let rss = 10;
      const workers = pool({
        command: concurrent("cancel-ok", log),
        queriesPerWorker: 2,
        workerMemory: 100,
        pollMs: 25,
        rss: async () => rss,
      });
      const oldest = workers.run("ops", request("5000", 10_000));
      await new Promise((r) => setTimeout(r, 50));
      const newer = workers.run("bob", request("400", 10_000));
      await new Promise((r) => setTimeout(r, 100));
      rss = 1_000;
      expect(await oldest).toMatchObject({
        ok: false,
        error: { kind: "memory", message: expect.stringContaining("oldest") },
      });
      rss = 10;
      expect(await newer).toMatchObject({ ok: true, rows: [["400"]] });
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
      expect(workers.status().restarts).toBe(0);
    });

    it("kill a worker still past workerMemory after the grace, and answer its statements memory", async () => {
      const workers = pool({
        command: concurrent("cancel-kill"),
        queriesPerWorker: 2,
        workerMemory: 100,
        pollMs: 25,
        cancelGraceMs: 200,
        rss: async () => 1_000,
      });
      const answers = await Promise.all([
        workers.run("ops", request("5000", 10_000)),
        workers.run("bob", request("5000", 10_000)),
      ]);
      for (const answer of answers) {
        expect(answer).toMatchObject({ ok: false, error: { kind: "memory" } });
      }
      await until(() => workers.status().restarts === 1);
    });

    it("kill a worker whose cancelled statement never stops, at that statement's deadline", async () => {
      let rss = 10;
      const workers = pool({
        command: concurrent("cancel-stuck"),
        queriesPerWorker: 2,
        workerMemory: 100,
        pollMs: 25,
        rss: async () => rss,
      });
      // The fake ignores cancels: this one would run a minute.
      const stuck = workers.run("ops", request("60000", 300));
      await new Promise((r) => setTimeout(r, 50));
      rss = 1_000;
      expect(await stuck).toMatchObject({ ok: false, error: { kind: "memory" } });
      rss = 10;
      expect(workers.status()).toMatchObject({ busy: 1, queries: 1 });
      await until(() => workers.status().restarts === 1);
    });
  });

  it("answer internal when no worker comes up within startMs", async () => {
    const file = join(dir, "never-ready.ts");
    writeFileSync(file, "await new Promise(() => setInterval(() => {}, 1_000));\n");
    const workers = pool({ command: [process.execPath, file], startMs: 200 });
    const started = Date.now();
    expect(await workers.run("ops", request("SELECT 1", 5_000))).toMatchObject({
      ok: false,
      error: { kind: "internal", message: expect.stringContaining("could start") },
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  /** A worker that takes `ms` of a shared resource to warm before it says ready: each warming
   * worker gets an equal share, so two at once take twice as long each (DuckDB's cold start:
   * two workers reading the same 350 MB of library and extension). Each appends `spawn` and
   * `ready` to `log`. */
  function contended(name: string, ms: number, log: string): string[] {
    const warming = join(dir, `${name}-warming`);
    const file = join(dir, `${name}.ts`);
    writeFileSync(
      file,
      `import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
const warming = ${JSON.stringify(warming)};
mkdirSync(warming, { recursive: true });
appendFileSync(${JSON.stringify(log)}, "spawn " + process.pid + " " + Date.now() + "\\n");
const mine = warming + "/" + process.pid;
writeFileSync(mine, "");
let done = 0;
while (done < ${ms}) {
  await Bun.sleep(10);
  done += 10 / Math.max(1, readdirSync(warming).length);
}
rmSync(mine);
appendFileSync(${JSON.stringify(log)}, "ready " + process.pid + " " + Date.now() + "\\n");
const answer = (r: unknown) => process.stdout.write(JSON.stringify(r) + "\\n");
answer({ ready: true, pid: process.pid });
let buffered = "";
for await (const chunk of process.stdin) {
  buffered += new TextDecoder().decode(chunk);
  let nl = buffered.indexOf("\\n");
  while (nl !== -1) {
    const request = JSON.parse(buffered.slice(0, nl));
    buffered = buffered.slice(nl + 1);
    nl = buffered.indexOf("\\n");
    answer({ id: request.id, ok: true, columns: [], rows: [[1]], truncated_by: null, elapsed_ms: 0 });
  }
}
`,
    );
    return [process.execPath, file];
  }

  it("start DuckDB's workers one at a time, and answer the first query on the first", async () => {
    // Each worker alone warms in 600 ms; two at once take 1.2 s each, which, with Bun's own
    // start, passed the 1.2 s startMs this was found with. One at a time, the second starts
    // only once the first is ready. Ordering, not time, is what this checks.
    const log = join(dir, "contended.log");
    const workers = pool({
      command: contended("contended", 600, log),
      workers: 2,
      startsAtOnce: 1,
    });
    expect(await workers.run("ops", request("SELECT 1", 200))).toMatchObject({ ok: true });
    const events = () =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => l.split(" ")[0]);
    while (events().length < 4) await Bun.sleep(20);
    expect(events()).toEqual(["spawn", "ready", "spawn", "ready"]);
  });

  it("wait for a worker that is slow to start, past the query's own timeout", async () => {
    const workers = pool({ command: contended("slow-start", 500, join(dir, "slow.log")) });
    // The 200 ms timeout counts once the worker has the query, not while it starts.
    expect(await workers.run("ops", request("SELECT 1", 200))).toMatchObject({
      ok: true,
      rows: [[1]],
    });
  });

  it("answer internal when a worker exits before it is ready, not at startMs", async () => {
    const file = join(dir, "exits-at-start.ts");
    writeFileSync(file, "process.exit(7);\n");
    const workers = pool({ command: [process.execPath, file], startMs: 60_000 });
    // Answered from the exit, not the 60 s ceiling (which would say "did not start within").
    expect(await workers.run("ops", request("SELECT 1", 5_000))).toMatchObject({
      ok: false,
      error: {
        kind: "internal",
        message: expect.stringContaining("exited (7) before it was ready"),
      },
    });
  });

  it("kill a worker that never says ready at startMs, and answer on the one that replaces it", async () => {
    // Stand-in processes, so a slow scheduler cannot make the replacement miss startMs too.
    // Each goes when it is killed: the watchdog kills the one that hangs, and close the rest.
    const standIn = () => {
      const made = controlled();
      void made.killed.then(() => made.exit(null));
      return made;
    };
    const hangs = standIn();
    const next = standIn();
    (next.proc as { pid: number }).pid = 1_000_001;
    // The replacement is ready at once, and answers each request with its pid.
    next.say({ ready: true, pid: next.proc.pid });
    const stdin = (next.proc as unknown as { stdin: { write: (line: string) => number } }).stdin;
    const write = stdin.write;
    stdin.write = (line: string) => {
      const sent = write(line);
      const { id } = JSON.parse(line) as { id: unknown };
      next.say({
        id,
        ok: true,
        columns: [],
        rows: [[next.proc.pid]],
        truncated_by: null,
        elapsed_ms: 0,
      });
      return sent;
    };
    const procs = [hangs.proc, next.proc];
    const logged: string[] = [];
    const workers = pool({
      workers: 1,
      startMs: 200,
      spawn: () => procs.shift() ?? standIn().proc,
      log: (l) => logged.push(l),
    });
    expect(await workers.run("ops", request("SELECT 1", 5_000))).toMatchObject({
      ok: false,
      error: { kind: "internal", message: expect.stringContaining("within 0.2 s") },
    });
    const hung = Number(
      /sql worker (\d+) did not start within 0\.2 s/.exec(logged.join("\n"))?.[1],
    );
    expect(hung).toBeGreaterThan(0);
    // The next query waits for the replacement, a new process, and gets its answer.
    const answer = await workers.run("ops", request("SELECT 2", 5_000));
    expect(answer).toMatchObject({ ok: true });
    const pid = (answer as { rows: number[][] }).rows[0]?.[0];
    expect(pid).toBeGreaterThan(0);
    expect(pid).not.toBe(hung);
  });

  it("send nothing to a worker that says ready after startMs killed it", async () => {
    // A stand-in process: its `ready` arrives after the watchdog's SIGKILL, before it exits.
    const fakeProc = controlled();
    const workers = pool({ startMs: 100, spawn: () => fakeProc.proc });
    const answer = workers.run("ops", request("SELECT 1", 5_000));
    await fakeProc.killed;
    fakeProc.say({ ready: true, pid: fakeProc.proc.pid });
    // Give the late line its turn through the reader before the process goes.
    for (let i = 0; i < 5; i++) await Bun.sleep(0);
    fakeProc.exit(null);
    expect(await answer).toMatchObject({
      ok: false,
      error: { kind: "internal", message: expect.stringContaining("did not start within 0.1 s") },
    });
    expect(fakeProc.written).toEqual([]);
  });

  it("answer from a worker that is up when the next one cannot be started", async () => {
    // The first worker starts; starting the second (as the first says ready) throws.
    const logged: string[] = [];
    const workers = pool({
      command: contended("second-fails", 200, join(dir, "second-fails.log")),
      workers: 2,
      startsAtOnce: 1,
      log: (l) => logged.push(l),
      spawn: failing([2]),
    });
    // Waiting since before the first was ready: it takes the query when it is.
    expect(await workers.run("ops", request("SELECT 1", 5_000))).toMatchObject({ ok: true });
    expect(logged.join("\n")).toMatch(/could not be started \(spawn 2 refused\); retrying in/);
  });

  it("start the pool when its first worker cannot be started, and retry it", async () => {
    const logged: string[] = [];
    const calls = failing([1]);
    // As at a server's start: the constructor does not throw.
    const workers = pool({ log: (l) => logged.push(l), spawn: calls });
    expect(logged.join("\n")).toMatch(/could not be started \(spawn 1 refused\)/);
    // The retry, after the backoff, answers.
    expect(await workers.run("ops", request("SELECT 1", 5_000))).toMatchObject({
      ok: true,
      rows: [[1]],
    });
    expect(workers.status().restarts).toBe(1);
  });

  it("answer internal, and keep going, when a retried worker cannot be started", async () => {
    // Start one exits before it is ready; start two (its retry) throws; start three works.
    const logged: string[] = [];
    const workers = pool({
      command: exitsOnce("exits-then-spawn-fails"),
      log: (l) => logged.push(l),
      spawn: failing([2]),
    });
    expect(await workers.run("ops", request("SELECT 1", 5_000))).toMatchObject({
      ok: false,
      error: { kind: "internal", message: expect.stringContaining("before it was ready") },
    });
    while (!logged.some((l) => l.includes("spawn 2 refused"))) await Bun.sleep(20);
    // The pool is still here (a throw from the retry's timer ended the process), and the next
    // start answers.
    expect(await workers.run("ops", request("SELECT 2", 5_000))).toMatchObject({
      ok: true,
      rows: [[2]],
    });
  });

  it("take a query off the queue when its caller goes away", async () => {
    const file = join(dir, "never-ready-cancel.ts");
    writeFileSync(file, "await new Promise(() => setInterval(() => {}, 1_000));\n");
    const workers = pool({ command: [process.execPath, file], perPrincipal: 1 });
    const gone = new AbortController();
    const waiting = workers.run("ops", request("SELECT 1", 5_000), gone.signal);
    expect(workers.status().queued).toBe(1);
    gone.abort();
    await expect(waiting).rejects.toBeInstanceOf(SqlCancelled);
    expect(workers.status().queued).toBe(0);
    // Its place is free: the same caller may ask again (perPrincipal is 1).
    const again = new AbortController();
    const next = workers.run("ops", request("SELECT 2", 5_000), again.signal);
    expect(workers.status().queued).toBe(1);
    again.abort();
    await expect(next).rejects.toBeInstanceOf(SqlCancelled);
    // Already gone: refused before it queues.
    await expect(workers.run("ops", request("SELECT 3"), again.signal)).rejects.toBeInstanceOf(
      SqlCancelled,
    );
  });

  it("keep reading a worker's answers when handling one throws", async () => {
    const logged: string[] = [];
    const workers = pool({ log: (l) => logged.push(l) });
    // Handling the first answer throws once, after settling it (as a write to a dead
    // worker's pipe did, in the pump that follows).
    const inside = workers as unknown as {
      pump: () => void;
      settle: (...args: unknown[]) => void;
    };
    const pump = inside.pump.bind(workers);
    const settle = inside.settle.bind(workers);
    let settled = false;
    let thrown = false;
    inside.settle = (...args) => {
      settled = true;
      settle(...args);
    };
    inside.pump = () => {
      if (settled && !thrown) {
        thrown = true;
        throw new Error("EPIPE");
      }
      pump();
    };
    const first = workers.run("ops", request("SELECT 1"));
    expect(await first).toMatchObject({ ok: true });
    expect(thrown).toBe(true);
    expect(logged.join("\n")).toContain("EPIPE");
    // The same worker's next answer still arrives.
    expect(await workers.run("ops", request("SELECT 2", 1_000))).toMatchObject({
      ok: true,
      rows: [[2]],
    });
    expect(workers.status().restarts).toBe(0);
  });

  it("hand a query to another worker when writing to one fails", async () => {
    const logged: string[] = [];
    const workers = pool({ workers: 2, log: (l) => logged.push(l) });
    const inside = workers as unknown as { slots: { ready: boolean; proc: object }[] };
    while (!inside.slots.every((s) => s.ready)) await Bun.sleep(20);
    // The first worker's pipe is closed: writing to it throws.
    const broken = inside.slots[0] as (typeof inside.slots)[number];
    const closed = {
      write: () => {
        throw new Error("EPIPE");
      },
      flush: () => 0,
    };
    broken.proc = new Proxy(broken.proc, {
      get(target, key) {
        if (key === "stdin") return closed;
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await workers.run("ops", request("SELECT 3", 1_000))).toMatchObject({
      ok: true,
      rows: [[3]],
    });
    expect(logged.join("\n")).toMatch(/could not take a query \(EPIPE\); replacing it/);
    while (workers.status().restarts === 0) await Bun.sleep(20);
    expect(await workers.run("ops", request("SELECT 4", 1_000))).toMatchObject({ ok: true });
  });

  it("give workers a built environment: no seshi settings, tokens or keys", async () => {
    process.env.SESHI_SQL_TEST_SECRET = "s3cr3t";
    try {
      const workers = pool({
        command: fake(
          "env",
          `answer({ id: request.id, ok: true, columns: [{ name: "env", type: "TEXT" }], rows: [[JSON.stringify(process.env)]], truncated_by: null, elapsed_ms: 0 });`,
        ),
      });
      const answer = await workers.run("ops", request("env"));
      expect(answer.ok).toBe(true);
      const env = JSON.parse((answer as { rows: string[][] }).rows[0]?.[0] as string);
      expect(JSON.stringify(env)).not.toContain("s3cr3t");
      expect(Object.keys(env).filter((k) => k.startsWith("SESHI") || k.startsWith("AWS"))).toEqual(
        [],
      );
      expect(env.HOME).toBe(env.TMPDIR);
      expect(env.HOME).toContain("seshi-sql-");
    } finally {
      delete process.env.SESHI_SQL_TEST_SECRET;
    }
  });

  it("read a process's resident memory", async () => {
    if (process.platform === "win32") return;
    const bytes = await residentBytes(process.pid);
    expect(bytes).toBeGreaterThan(1024 * 1024);
  });
});
