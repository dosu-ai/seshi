/** `as` and `own_only` (a service with `sql` asking as an owner) on a LanceDB index, with a fake
 * worker that answers with the views it was given, so the scope a statement runs under shows
 * without DuckDB. The real DuckDB runs are in `@seshi/sql`'s hostile suite and
 * tests/search/sql-lance-deploy.test.ts. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnerAliases, type Principal } from "@seshi/auth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provideSql, type SqlEngine } from "../backends";
import { SqlBusy } from "./pool";
import { type SqlOnBehalf, SqlService, type SqlSettings, sqlCallerFor } from "./service";

let dir: string;
let worker: string[];
const services: SqlService[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-sql-as-"));
  // Answers each statement with its views, after the ms a `SLEEP n` statement names.
  const file = join(dir, "worker.ts");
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
    const ms = Number(/^SLEEP (\\d+)$/.exec(request.sql)?.[1] ?? 0);
    setTimeout(() => answer({ id: request.id, ok: true, columns: [{ name: "views", type: "VARCHAR" }], rows: [[request.setup.views.join("\\n")]], truncated_by: null, elapsed_ms: ms }), ms);
  }
}
`,
  );
  worker = [process.execPath, file];
  // This process "carries DuckDB", so the service takes a LanceDB index; the fake never loads it.
  provideSql({} as SqlEngine);
});

afterAll(async () => {
  await Promise.all(services.map((s) => s.close()));
  rmSync(dir, { recursive: true, force: true });
});

function service(options: { ownCredential?: boolean; settings?: Partial<SqlSettings> } = {}) {
  const made = new SqlService({
    search: {
      status: async () => ({
        backend: "lance",
        location: "s3://b/i",
        ready: true,
        sessions: 0,
        events: 0,
      }),
      sqlTables: async () => ({
        sessions: "s3://b/sessions.lance",
        events: "s3://b/events.lance",
        llm_calls: "s3://b/llm_calls.lance",
      }),
    },
    command: worker,
    settings: { workers: 2, queriesPerWorker: 4, ...options.settings },
    ...(options.ownCredential ? { ownCredential: true } : {}),
  });
  services.push(made);
  return made;
}

const adx: Principal = {
  kind: "service",
  owner: "svc:adx",
  owner_basis: "verified",
  role: "service",
  scopes: new Set(["sql"]),
  credential: "service",
  credential_id: "t1",
  claims: {},
};

const asOwner = (onBehalf: SqlOnBehalf, aliases?: OwnerAliases) =>
  sqlCallerFor(adx, aliases, onBehalf);

async function viewsOf(sql: SqlService, onBehalf: SqlOnBehalf): Promise<string> {
  const answer = await sql.query(asOwner(onBehalf), { sql: "SELECT 1" });
  return answer.rows[0]?.[0] as string;
}

describe("a service asking as an owner (as, own_only)", () => {
  it("builds that owner's viewer, resolved through aliases, and its own key", () => {
    const caller = asOwner({ as: "alice@x.io" }, new OwnerAliases({ "alice@x.io": "alice" }));
    expect(caller).toMatchObject({ as: "alice", role: "member", by: "svc:adx" });
    expect(caller.key).not.toBe(asOwner({ as: "bob" }).key);
    expect(caller.key).not.toBe("alice");
    expect(caller.viewer).toMatchObject({ everything: false, own: ["alice", "alice@x.io"] });
    expect(caller.viewer.canRead({ owner: "bob", visibility: "owner" })).toBe(false);
    expect(caller.viewer.canRead({ owner: "bob", visibility: "org" })).toBe(true);
    const mine = asOwner({ as: "alice", ownOnly: true });
    expect(mine.viewer.ownOnly).toBe(true);
    expect(mine.viewer.canRead({ owner: "bob", visibility: "org" })).toBe(false);
    expect(mine.viewer.canRead({ owner: "alice", visibility: "owner" })).toBe(true);
  });

  it("runs the statement in views of that owner's sessions and the org's, or theirs only", async () => {
    const sql = service();
    const shared = await viewsOf(sql, { as: "alice" });
    expect(shared).toContain("visibility = 'org' OR s.owner IN ('alice')");
    const own = await viewsOf(sql, { as: "alice", ownOnly: true });
    expect(own).toContain("s.owner IN ('alice')");
    expect(own).not.toContain("visibility = 'org'");
    // The service itself sees everything: no owner in its views.
    const all = await sql.query(sqlCallerFor(adx), { sql: "SELECT 1" });
    expect(all.rows[0]?.[0]).not.toContain("owner IN");
  });

  it("says who it answered as, through which service, and whether own sessions only", async () => {
    const sql = service();
    const answer = await sql.query(asOwner({ as: "alice", ownOnly: true }), { sql: "SELECT 1" });
    expect(answer.scope).toMatchObject({
      as: "alice",
      role: "member",
      by: "svc:adx",
      own_only: true,
    });
    const schema = await sql.schema(asOwner({ as: "alice" }));
    expect(schema.scope).toMatchObject({ as: "alice", role: "member", by: "svc:adx" });
    expect(schema.scope.own_only).toBeUndefined();
    expect(answer.limits).toEqual({ max_rows: 1_000, max_bytes: 1024 * 1024, timeout_ms: 15_000 });
  });

  it("is refused where the workers hold the bucket's own credential", async () => {
    const sql = service({ ownCredential: true });
    await expect(sql.query(asOwner({ as: "alice" }), { sql: "SELECT 1" })).rejects.toMatchObject({
      code: "sql_unavailable",
      message: expect.stringContaining("[search.sql.storage]"),
    });
    await expect(sql.schema(asOwner({ as: "alice" }))).rejects.toMatchObject({
      code: "sql_unavailable",
    });
    // The service's own statements are answered as before.
    expect((await sql.query(sqlCallerFor(adx), { sql: "SELECT 1" })).rows).toHaveLength(1);
  });

  it("gives each owner the service asks as their own allowance", async () => {
    const sql = service({ settings: { perCaller: 2 } });
    const slow = { sql: "SLEEP 800" };
    const held = [
      sql.query(asOwner({ as: "alice" }), slow),
      sql.query(asOwner({ as: "alice" }), slow),
      sql.query(asOwner({ as: "bob" }), slow),
      sql.query(asOwner({ as: "bob" }), slow),
    ];
    const third = sql.query(asOwner({ as: "alice", ownOnly: true }), slow);
    await expect(third).rejects.toBeInstanceOf(SqlBusy);
    await expect(third).rejects.toMatchObject({
      code: "sql_busy",
      message:
        "svc:adx as alice has 2 sql statements running or waiting, the most at once (search.sql.per_caller = 2): wait for one to finish",
    });
    await Promise.all(held);
  });

  it("counts the service's own allowance from [search.sql.callers] for each owner", async () => {
    const sql = service({ settings: { perCaller: 1, callers: { "svc:adx": 3 } } });
    const slow = { sql: "SLEEP 600" };
    const held = [1, 2, 3].map(() => sql.query(asOwner({ as: "alice" }), slow));
    held.push(sql.query(asOwner({ as: "bob" }), slow));
    await expect(sql.query(asOwner({ as: "alice" }), slow)).rejects.toMatchObject({
      message: expect.stringContaining('(search.sql.callers."svc:adx" = 3)'),
    });
    await Promise.all(held);
  });
});
