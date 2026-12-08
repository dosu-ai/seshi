import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import { sqlBackend } from "../backends";
import type { SqlJob, SqlWorkerError, SqlWorkerResponse } from "./protocol";
import { protocolLine } from "./worker";

/** The queue is full, or the caller already has its queries in flight (`429 sql_busy`). */
export class SqlBusy extends Error {
  readonly code = "sql_busy";
  constructor(
    message: string,
    /** What was full: the caller's allowance, or the queue. */
    readonly reason: "caller" | "queue",
    /** Its size. */
    readonly limit: number,
  ) {
    super(message);
    this.name = "SqlBusy";
  }
}

/** The query's caller went away (its request was aborted) before a worker took it: it left the
 * queue, and nothing ran. A query a worker has already taken runs to its end or its timeout. */
export class SqlCancelled extends Error {
  readonly code = "sql_cancelled";
  constructor(message = "the request went away before a sql worker took it") {
    super(message);
    this.name = "SqlCancelled";
  }
}

/** How a worker is started, as `Bun.spawn` is called. */
export interface SqlWorkerSpawnOptions {
  stdin: "pipe";
  stdout: "pipe";
  stderr: "pipe";
  env: Record<string, string>;
  cwd: string;
}

export interface SqlPoolOptions {
  /** How to start a worker: `[seshi, "sql-worker"]` from a binary. */
  command: readonly string[];
  /** Workers, each running one query at a time (2 on a server, 1 on a laptop). */
  workers: number;
  /** Kill a worker whose resident memory passes this many bytes (2 GiB). */
  workerMemory: number;
  /** Statements one worker runs at once (1). Only a DuckDB worker takes more than one. With
   * more than one, a worker past `workerMemory` is first asked to stop its oldest statement,
   * and killed only if it is still past it `cancelGraceMs` later. */
  queriesPerWorker?: number;
  /** How long a worker asked to stop a statement for memory has to get back under
   * `workerMemory` before it is killed, in ms (2 s). */
  cancelGraceMs?: number;
  /** Queries waiting for a worker before more are refused (8). */
  maxQueue?: number;
  /** Queries one principal may have waiting or running at once (2). */
  perPrincipal?: number;
  /** How often the watchdog reads a busy worker's memory, in ms (250). */
  pollMs?: number;
  /** Extra time past a query's `timeout_ms` before the watchdog kills it (0: SQLite has no
   * interrupt to wait for; DuckDB's worker interrupts its own query at the timeout). */
  graceMs?: number;
  /** What the workers' environment holds besides `PATH`, `HOME` and `TMPDIR` (the read-only
   * storage credential, on LanceDB). */
  env?: Readonly<Record<string, string>>;
  /** How long a worker has to say it is ready, in ms (20 s). One that has not is killed and
   * replaced, and the queries waiting while no worker is up or starting are answered `internal`;
   * a worker that exits before it is ready answers them at once. Queries wait for a worker that
   * is still starting: their own timeout counts once a worker has them. A wait for busy workers
   * has no limit here: the queue's length and each query's timeout bound it. */
  startMs?: number;
  /** Workers starting at once (all of them). 1 for DuckDB, whose workers each read the same few
   * hundred MB of library and `lance` extension as they start: two at once take about twice as
   * long each, and the second, once the first has them in the page cache, about a second. */
  startsAtOnce?: number;
  log?: (line: string) => void;
  /** Reads a process's resident memory in bytes, or undefined where it cannot. */
  rss?: (pid: number) => Promise<number | undefined>;
  /** Starts a worker process (`Bun.spawn`). One that throws (a missing or unreadable binary,
   * no file descriptors left) counts as a worker that exited before it was ready. */
  spawn?: (command: string[], options: SqlWorkerSpawnOptions) => Subprocess<"pipe", "pipe", "pipe">;
}

export interface SqlPoolStatus {
  workers: number;
  /** Workers running at least one statement. */
  busy: number;
  /** Statements running across the workers, including any being stopped after a cancel. */
  queries?: number;
  queued: number;
  /** Workers killed by the watchdog, that exited, or that could not be started, since the pool
   * started. */
  restarts: number;
}

/** The command that runs a worker script with this Bun: for tests and `bun run`, where there is
 * no seshi binary to name. `worker-main.ts` here, or, in a process given DuckDB (`provideSql`),
 * the DuckDB engine's own, which gives its worker DuckDB too. A compiled binary passes
 * `[seshi, "sql-worker"]` instead. */
export function scriptWorkerCommand(): string[] {
  const script =
    sqlBackend()?.script ?? fileURLToPath(new URL("./worker-main.ts", import.meta.url));
  return [process.execPath, script];
}

type Request = SqlJob;

/** A worker's answer as the pool gives it: an answer also says how long it waited for a worker
 * to take it, in ms (the pool's measure, not the worker's). */
export type SqlPoolResponse =
  | (Extract<SqlWorkerResponse, { ok: true }> & { queue_ms?: number })
  | Extract<SqlWorkerResponse, { ok: false }>;

interface Job {
  principal: string;
  request: Request;
  resolve: (response: SqlPoolResponse) => void;
  /** When it was asked for (`performance.now()`). */
  asked: number;
  /** How long it waited for a worker, in ms, once one took it. */
  queued?: number;
}

const spawnWorker = (command: string[], options: SqlWorkerSpawnOptions) =>
  Bun.spawn(command, options);

interface Slot {
  proc: Subprocess<"pipe", "pipe", "pipe">;
  ready: boolean;
  /** Armed until it says ready: past `startMs` it is killed. */
  starting?: ReturnType<typeof setTimeout>;
  /** Set when it was killed for not starting within `startMs`: from then on it takes no job,
   * and a `ready` it still manages to write is ignored. */
  hung?: boolean;
  /** The statements it is running, by id, oldest first. One `cancelled` was answered `memory`
   * already and is still stopping: it keeps its place and its deadline, and one that has not
   * stopped by then gets the worker killed. */
  jobs: Map<string, { job: Job; timer: ReturnType<typeof setTimeout>; cancelled?: boolean }>;
  /** The watchdog's memory poll, while it runs a statement. */
  poll?: ReturnType<typeof setInterval>;
  /** Set while it gets back under `workerMemory` after a cancel: when it must have. */
  cancelDeadline?: number;
  /** Set when the watchdog killed it: its jobs are answered already. */
  killed?: boolean;
  /** Set when its process exited: no job goes to it while it waits to be replaced. */
  exited?: boolean;
}

/** A worker on its way out: killed by a watchdog, or exited. */
function going(slot: Slot): boolean {
  return slot.killed === true || slot.exited === true || slot.hung === true;
}

/** A worker that has started and is not going away: it will take a job once it is done. */
function up(slot: Slot): boolean {
  return slot.ready && !going(slot);
}

/** A worker that is still starting: it will be up, or killed at `startMs`. */
function starting(slot: Slot): boolean {
  return !slot.ready && !going(slot);
}

/** Resident memory of `pid` in bytes: `/proc` on Linux, `ps` elsewhere, nothing on Windows. */
export async function residentBytes(pid: number): Promise<number | undefined> {
  if (process.platform === "linux") {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const kb = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1];
      return kb === undefined ? undefined : Number(kb) * 1024;
    } catch {
      return undefined;
    }
  }
  if (process.platform === "win32") return undefined;
  try {
    const ps = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(ps.stdout).text();
    const kb = Number.parseInt(out.trim(), 10);
    return Number.isFinite(kb) ? kb * 1024 : undefined;
  } catch {
    return undefined;
  }
}

const RESTART_MIN_MS = 100;
const RESTART_MAX_MS = 5_000;

/** `ms` in seconds, to a tenth. */
function seconds(ms: number): number {
  return Math.round(ms / 100) / 10;
}

/** The `sql` workers (docs/seshi/session-tools.md, "The worker"): processes, because neither a
 * `bun:sqlite` query nor a Worker thread running one can be stopped from inside. Each runs one
 * query at a time; the watchdog kills one that runs past its deadline or its memory limit,
 * answers its query `timeout` or `memory`, and starts another. */
export class SqlPool {
  private readonly options: Required<Omit<SqlPoolOptions, "log" | "rss" | "env" | "spawn">> &
    Pick<SqlPoolOptions, "log" | "env">;
  private readonly rss: (pid: number) => Promise<number | undefined>;
  private readonly spawnProcess: NonNullable<SqlPoolOptions["spawn"]>;
  private readonly slots: Slot[] = [];
  private readonly queue: Job[] = [];
  private readonly inFlight = new Map<string, number>();
  private readonly home: string;
  private restarts = 0;
  /** Workers that exited and wait out `backoff` before another is started in their place. */
  private restarting = 0;
  private backoff = RESTART_MIN_MS;
  private closed = false;
  private seq = 0;

  constructor(options: SqlPoolOptions) {
    this.options = {
      maxQueue: 8,
      queriesPerWorker: 1,
      cancelGraceMs: 2_000,
      perPrincipal: 2,
      pollMs: 250,
      graceMs: 0,
      startMs: 20_000,
      startsAtOnce: Number.POSITIVE_INFINITY,
      ...options,
    };
    this.rss = options.rss ?? residentBytes;
    this.spawnProcess = options.spawn ?? spawnWorker;
    // The workers' own folder: their HOME and TMPDIR, nothing of this process's.
    this.home = mkdtempSync(join(tmpdir(), "seshi-sql-"));
    this.fill();
  }

  private get wanted(): number {
    return Math.max(1, this.options.workers);
  }

  /** Statements one worker runs at once. */
  private get capacity(): number {
    return Math.max(1, this.options.queriesPerWorker);
  }

  /** Places a worker has for another statement, now or once it has started. */
  private room(slot: Slot): number {
    // While it gets back under `workerMemory` after a cancel, it takes no more: a statement
    // started then would be lost if it is killed at the end of the grace.
    if (going(slot) || slot.cancelDeadline !== undefined) return 0;
    return Math.max(0, this.capacity - slot.jobs.size);
  }

  /** Start workers until there are `workers`, with at most `startsAtOnce` starting at a time;
   * the rest start as those say ready (or go). Never throws: a worker that cannot be started
   * is retried after the backoff, like one that exited before it was ready. */
  private fill(): void {
    while (
      !this.closed &&
      this.slots.length + this.restarting < this.wanted &&
      this.slots.filter(starting).length < Math.max(1, this.options.startsAtOnce)
    ) {
      const slot = this.spawn();
      if (slot === undefined) return;
      this.slots.push(slot);
    }
  }

  /** The workers' environment, built, not inherited: no seshi settings, tokens or keys, only
   * what `env` names for them. */
  private env(): Record<string, string> {
    const env: Record<string, string> = {
      ...this.options.env,
      HOME: this.home,
      TMPDIR: this.home,
      TMP: this.home,
      TEMP: this.home,
    };
    if (process.env.PATH) env.PATH = process.env.PATH;
    // Windows cannot start a process without it.
    for (const key of ["SystemRoot", "SYSTEMROOT"]) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
    return env;
  }

  /** A new worker, or undefined when its process could not be started: then a retry is due
   * after the backoff, and the queries waiting are answered if no other worker is coming. */
  private spawn(): Slot | undefined {
    const [program, ...args] = this.options.command;
    let proc: Subprocess<"pipe", "pipe", "pipe">;
    try {
      proc = this.spawnProcess([program as string, ...args], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: this.env(),
        cwd: this.home,
      });
    } catch (err) {
      const why = `a worker could not be started (${err instanceof Error ? err.message : String(err)})`;
      this.restarts++;
      this.options.log?.(`sql pool: ${why}; retrying in ${this.backoff} ms`);
      this.retryLater();
      this.startFailed(why);
      return undefined;
    }
    const slot: Slot = { proc, ready: false, jobs: new Map() };
    slot.starting = setTimeout(() => {
      if (!starting(slot)) return;
      // Out from now, not when its process has gone: no job goes to it, and a late `ready`
      // from it is ignored.
      slot.hung = true;
      this.options.log?.(
        `sql worker ${proc.pid} did not start within ${seconds(this.options.startMs)} s; replacing it`,
      );
      proc.kill("SIGKILL");
    }, this.options.startMs);
    slot.starting.unref?.();
    void this.readLines(proc.stdout, (line) => this.onLine(slot, line));
    void this.readLines(proc.stderr, (line) =>
      this.options.log?.(`sql worker ${proc.pid}: ${line}`),
    );
    void proc.exited
      .then((code) => this.onExit(slot, code))
      .catch((err) =>
        this.options.log?.(`sql pool: handling a worker's exit failed: ${(err as Error).message}`),
      );
    return slot;
  }

  private async readLines(stream: ReadableStream<Uint8Array>, each: (line: string) => void) {
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for await (const chunk of stream) {
        buffered += decoder.decode(chunk, { stream: true });
        let nl = buffered.indexOf("\n");
        while (nl !== -1) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          if (line.trim() !== "") this.deliver(line, each);
          nl = buffered.indexOf("\n");
        }
      }
    } catch {
      // The process went away; onExit answers what it was running.
    }
  }

  /** One line to its handler. A handler's failure is logged, and never ends the read: this
   * worker's later answers still arrive. */
  private deliver(line: string, each: (line: string) => void): void {
    try {
      each(line);
    } catch (err) {
      this.options.log?.(`sql pool: handling a worker's line failed: ${(err as Error).message}`);
    }
  }

  private onLine(slot: Slot, line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.options.log?.(`sql worker ${slot.proc.pid} wrote a line that is not JSON`);
      return;
    }
    if (typeof message === "object" && message !== null && "ready" in message) {
      // Killed at startMs, or going already: its `ready` changes nothing.
      if (!starting(slot)) return;
      clearTimeout(slot.starting);
      slot.ready = true;
      // The queries waiting first, then the next worker.
      this.pump();
      this.fill();
      return;
    }
    const response = message as SqlWorkerResponse;
    // Only the watchdog's own errors say so: never a worker's, whose words may quote a row.
    if (!response.ok) delete response.error.watchdog;
    const current = slot.jobs.get(response.id);
    if (current === undefined) return;
    clearTimeout(current.timer);
    slot.jobs.delete(response.id);
    this.idle(slot);
    // A cancelled statement was answered already: its stopping only frees its place.
    if (!current.cancelled) {
      this.settle(current.job, response);
      this.backoff = RESTART_MIN_MS;
    }
    this.pump();
  }

  /** Stop the memory poll of a worker that holds no statement. */
  private idle(slot: Slot): void {
    if (slot.jobs.size > 0) return;
    if (slot.poll) clearInterval(slot.poll);
    slot.poll = undefined;
    slot.cancelDeadline = undefined;
  }

  private settle(job: Job, response: SqlWorkerResponse): void {
    this.release(job.principal);
    job.resolve(response.ok ? { ...response, queue_ms: job.queued } : response);
  }

  private release(principal: string): void {
    const left = (this.inFlight.get(principal) ?? 1) - 1;
    if (left <= 0) this.inFlight.delete(principal);
    else this.inFlight.set(principal, left);
  }

  private onExit(slot: Slot, code: number | null): void {
    slot.exited = true;
    clearTimeout(slot.starting);
    const index = this.slots.indexOf(slot);
    this.abandon(slot, () => ({
      kind: "internal",
      message: `the sql worker exited (${code ?? "killed"}) while running the query`,
    }));
    if (this.closed || index === -1) return;
    this.slots.splice(index, 1);
    if (!slot.ready) {
      this.startFailed(
        slot.hung
          ? `a worker did not start within ${seconds(this.options.startMs)} s`
          : `a worker exited (${code ?? "killed"}) before it was ready`,
      );
    }
    this.restarts++;
    if (slot.killed) {
      // The watchdog's kill: replace it at once.
      this.fill();
      return;
    }
    this.options.log?.(
      `sql worker ${slot.proc.pid} exited (${code}); restarting in ${this.backoff} ms`,
    );
    this.retryLater();
  }

  /** Start a worker in place of one that went, after the backoff (100 ms, doubling to 5 s; back
   * to 100 ms once a worker answers). */
  private retryLater(): void {
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, RESTART_MAX_MS);
    this.restarting++;
    setTimeout(() => {
      this.restarting--;
      this.fill();
    }, wait).unref?.();
  }

  /** A worker went before it was ready: when none is up or starting, the queries waiting are
   * answered now, not left for a worker that may fail the same way. */
  private startFailed(why: string): void {
    if (this.slots.some((s) => up(s) || starting(s))) return;
    for (const job of this.queue.splice(0)) {
      this.settle(job, {
        id: "",
        ok: false,
        error: {
          kind: "internal",
          message: `no sql worker could start: ${why}; see the server's log`,
        },
      });
    }
  }

  /** The watchdog: kill `slot`, answer its statement `culprit` (every statement, when none
   * is named) with `kind`, and the rest it was running `internal`: they were lost with it. */
  private kill(slot: Slot, kind: "timeout" | "memory", message: string, culprit?: string): void {
    if (slot.killed || slot.jobs.size === 0) return;
    slot.killed = true;
    this.abandon(slot, (id) =>
      culprit === undefined || id === culprit
        ? { kind, message, watchdog: true }
        : {
            kind: "internal",
            message:
              "another statement in the same sql worker ran past its deadline, and the worker was stopped: try again",
          },
    );
    slot.proc.kill("SIGKILL");
  }

  /** Answer every statement `slot` holds with `errorOf` its id (but those answered already,
   * on a cancel), and let it go. */
  private abandon(slot: Slot, errorOf: (id: string) => SqlWorkerError): void {
    for (const [id, current] of slot.jobs) {
      clearTimeout(current.timer);
      if (!current.cancelled) this.settle(current.job, { id, ok: false, error: errorOf(id) });
    }
    slot.jobs.clear();
    this.idle(slot);
  }

  /** Write one protocol line to `slot`. Throws when its process is going away (EPIPE); a
   * flush that fails later means the same, and its exit answers what it held. */
  private send(slot: Slot, message: unknown): void {
    slot.proc.stdin.write(`${protocolLine(message)}\n`);
    const flushed = slot.proc.stdin.flush();
    if (flushed instanceof Promise) flushed.catch(() => undefined);
  }

  /** The watchdog's memory poll of a worker that runs statements. Past `workerMemory`: a worker
   * of one statement at a time is killed, and its statement answered `memory`. A worker of
   * several is asked to stop its oldest statement first (answered `memory` at once), and
   * killed, its statements answered `memory`, only if it is still past the limit
   * `cancelGraceMs` later. */
  private watch(slot: Slot): void {
    if (slot.poll !== undefined) return;
    const limit = this.options.workerMemory;
    const mib = Math.round(limit / 2 ** 20);
    slot.poll = setInterval(() => {
      void this.rss(slot.proc.pid).then((bytes) => {
        if (bytes === undefined || slot.killed || slot.jobs.size === 0) return;
        if (bytes <= limit) {
          if (slot.cancelDeadline !== undefined) {
            // Back under the limit: it takes statements again.
            slot.cancelDeadline = undefined;
            this.pump();
          }
          return;
        }
        if (this.capacity === 1) {
          this.kill(
            slot,
            "memory",
            `the query used more than ${mib} MiB (search.sql.worker_memory)`,
          );
          return;
        }
        if (slot.cancelDeadline !== undefined) {
          if (Date.now() >= slot.cancelDeadline) {
            this.kill(
              slot,
              "memory",
              `the sql worker's statements used more than ${mib} MiB (search.sql.worker_memory)`,
            );
          }
          return;
        }
        const oldest = [...slot.jobs].find(([, j]) => !j.cancelled);
        if (oldest === undefined) {
          // Only cancelled statements left, still stopping: give them the grace.
          slot.cancelDeadline = Date.now() + this.options.cancelGraceMs;
          return;
        }
        const [id, current] = oldest;
        this.options.log?.(
          `sql worker ${slot.proc.pid} passed ${mib} MiB with ${slot.jobs.size} statements; stopping the oldest`,
        );
        slot.cancelDeadline = Date.now() + this.options.cancelGraceMs;
        current.cancelled = true;
        try {
          this.send(slot, { cancel: id });
        } catch {
          // Going away: onExit answers the rest.
        }
        this.settle(current.job, {
          id,
          ok: false,
          error: {
            kind: "memory",
            watchdog: true,
            message: `the sql worker used more than ${mib} MiB (search.sql.worker_memory), and this statement, its oldest, was stopped`,
          },
        });
      });
    }, this.options.pollMs);
  }

  /** Give the queue's statements to ready workers, each to the one with the most room: spread
   * across the workers before any runs several. */
  private pump(): void {
    if (this.closed) return;
    while (this.queue.length > 0) {
      let best: Slot | undefined;
      for (const slot of this.slots) {
        if (slot.ready && this.room(slot) > (best ? this.room(best) : 0)) best = slot;
      }
      if (best === undefined) return;
      this.assign(best, this.queue.shift() as Job);
    }
  }

  private assign(slot: Slot, job: Job): void {
    const id = `q${++this.seq}`;
    job.queued = Math.round(performance.now() - job.asked);
    const timeout = job.request.limits.timeout_ms;
    const timer = setTimeout(
      () =>
        this.kill(
          slot,
          "timeout",
          `the query was stopped after ${seconds(timeout)} s (search.sql.timeout): narrow it, or add LIMIT`,
          id,
        ),
      timeout + this.options.graceMs,
    );
    const pid = slot.proc.pid;
    slot.jobs.set(id, { job, timer });
    this.watch(slot);
    try {
      this.send(slot, { id, ...job.request });
    } catch (err) {
      // Its process is going away (EPIPE): put the job back for another worker, and make sure
      // this one goes, so onExit replaces it (and answers what else it held).
      clearTimeout(timer);
      slot.jobs.delete(id);
      slot.exited = true;
      slot.proc.kill("SIGKILL");
      this.queue.unshift(job);
      this.options.log?.(
        `sql worker ${pid} could not take a query (${(err as Error).message}); replacing it`,
      );
    }
  }

  /** Run one request on the next free worker. Throws `SqlBusy` when the caller has `allowed`
   * (`perPrincipal` unless the caller says) in flight already, or `maxQueue` are waiting, and `SqlCancelled`
   * when `signal` aborts (the caller's request went away) before a worker took it: it leaves
   * the queue then. A query a worker has taken runs on, bounded by its timeout. */
  run(
    principal: string,
    request: Request,
    signal?: AbortSignal,
    allowed = this.options.perPrincipal,
  ): Promise<SqlPoolResponse> {
    if (this.closed) return Promise.reject(new Error("the sql workers are shut down"));
    if (signal?.aborted) return Promise.reject(new SqlCancelled());
    const mine = this.inFlight.get(principal) ?? 0;
    if (mine >= allowed) {
      return Promise.reject(
        new SqlBusy(
          `you have ${mine} sql queries running or waiting, your most at once; wait for one to finish`,
          "caller",
          allowed,
        ),
      );
    }
    // Waiting: queued beyond the places of the workers that are up or starting, or yet to
    // start.
    const unstarted = Math.max(0, this.wanted - this.slots.length - this.restarting);
    const places = this.slots.reduce((n, s) => n + this.room(s), 0) + unstarted * this.capacity;
    const waiting = this.queue.length - places;
    if (waiting >= this.options.maxQueue) {
      return Promise.reject(
        new SqlBusy(
          `the sql workers are busy, with ${waiting} statements waiting; try again shortly`,
          "queue",
          this.options.maxQueue,
        ),
      );
    }
    this.inFlight.set(principal, mine + 1);
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const at = this.queue.indexOf(job);
        if (at === -1) return;
        this.queue.splice(at, 1);
        this.release(principal);
        reject(new SqlCancelled());
      };
      const job: Job = {
        principal,
        request,
        asked: performance.now(),
        resolve: (response) => {
          signal?.removeEventListener("abort", cancel);
          resolve(response);
        },
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.queue.push(job);
      this.pump();
    });
  }

  status(): SqlPoolStatus {
    return {
      workers: this.slots.length,
      busy: this.slots.filter((s) => s.jobs.size > 0).length,
      queries: this.slots.reduce((n, s) => n + s.jobs.size, 0),
      queued: this.queue.length,
      restarts: this.restarts,
    };
  }

  /** Stop every worker; queries waiting are answered `internal`. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const job of this.queue.splice(0)) {
      this.settle(job, {
        id: "",
        ok: false,
        error: { kind: "internal", message: "the sql workers are shut down" },
      });
    }
    await Promise.all(
      this.slots.map(async (slot) => {
        try {
          slot.proc.stdin.end();
        } catch {
          // Already gone.
        }
        slot.proc.kill("SIGKILL");
        await slot.proc.exited;
      }),
    );
    rmSync(this.home, { recursive: true, force: true });
  }
}
