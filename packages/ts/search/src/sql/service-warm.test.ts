import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { provideSql, type SqlEngine } from "../backends";
import { LOCAL_VIEWER } from "../viewer";
import { SqlService } from "./service";

const dir = mkdtempSync(join(tmpdir(), "seshi-sql-warm-"));
const log = join(dir, "workers.log");
const script = join(dir, "worker.ts");
// A stand-in for a DuckDB worker: 200 ms to warm, then it answers every query with 1. It logs
// `spawn`, `ready` and an `answer` for each query.
writeFileSync(
  script,
  `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, "spawn\\n");
await Bun.sleep(200);
appendFileSync(${JSON.stringify(log)}, "ready\\n");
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
    appendFileSync(${JSON.stringify(log)}, "answer\\n");
    answer({ id: request.id, ok: true, columns: [{ name: "n", type: "BIGINT" }], rows: [[1]], truncated: false, elapsed_ms: 0 });
  }
}
`,
);

// This process carries "DuckDB": the pool runs `script` as its workers.
provideSql({
  script,
  warm: async () => {},
  run: async (request) => ({ id: request.id, ok: false, error: { kind: "internal", message: "" } }),
} satisfies SqlEngine);

const services: SqlService[] = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.close()));
  writeFileSync(log, "");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function service(
  backend: "lance" | "sqlite",
  more: { command?: string[]; log?: (line: string) => void } = {},
): SqlService {
  const made = new SqlService({
    ...more,
    search: {
      status: async () => ({
        backend,
        location: join(dir, "index"),
        ready: true,
        sessions: 0,
        events: 0,
      }),
      sqlTables: async () => ({
        sessions: join(dir, "sessions.lance"),
        events: join(dir, "events.lance"),
        llm_calls: join(dir, "llm_calls.lance"),
      }),
    },
    settings: { workers: 2 },
  });
  services.push(made);
  return made;
}

function events(): string[] {
  return readFileSync(log, "utf8").split("\n").filter(Boolean);
}

const caller = { viewer: LOCAL_VIEWER, as: "ops", role: "admin", key: "ops" };

describe("starting the sql workers with the server (SqlService.warm)", () => {
  writeFileSync(log, "");

  it("starts a LanceDB index's DuckDB workers before any query, one at a time", async () => {
    const sql = service("lance");
    sql.warm("lance");
    expect(sql.status()).toBeDefined();
    while (events().length < 4) await Bun.sleep(20);
    expect(events()).toEqual(["spawn", "ready", "spawn", "ready"]);
    // The first query goes to a worker that is up already: no worker starts for it.
    const answer = await sql.query(caller, { sql: "SELECT count(*) AS n FROM sessions" });
    expect(answer.rows).toEqual([[1]]);
    expect(events()).toEqual(["spawn", "ready", "spawn", "ready", "answer"]);
  });

  it("starts the server when a worker cannot be started, and answers the query what failed", async () => {
    const logged: string[] = [];
    const sql = service("lance", {
      command: [join(dir, "no-such-seshi"), "sql-worker"],
      log: (line) => logged.push(line),
    });
    // As `seshi serve` calls it: it does not throw.
    expect(() => sql.warm("lance")).not.toThrow();
    expect(logged.join("\n")).toMatch(/could not be started/);
    await expect(sql.query(caller, { sql: "SELECT 1" })).rejects.toThrow(/could not be started/);
    expect(sql.status()?.restarts).toBeGreaterThan(0);
  });

  it("leaves a SQLite index's workers to start with the first query", async () => {
    const sql = service("sqlite");
    sql.warm("sqlite");
    expect(sql.status()).toBeUndefined();
    await Bun.sleep(300);
    expect(events()).toEqual([]);
  });

  it("starts nothing once closed", async () => {
    const sql = service("lance");
    await sql.close();
    sql.warm("lance");
    expect(sql.status()).toBeUndefined();
  });
});
