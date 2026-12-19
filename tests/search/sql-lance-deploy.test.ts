/** `sql` on a LanceDB index as a `-sql` server deploys it (docs/seshi/session-tools.md, phase
 * 4): the worker (main-server.ts, in its own process) writes the index to the bucket, and an API
 * instance with DuckDB (`provideSql`, as main-server-sql.ts gives it) answers `POST /v1/sql`
 * and `GET /v1/sql/schema` from its own `sql` workers, which hold only `[search.sql.storage]`.
 * Admins and service tokens given the `sql` scope get answers. A member's sign-in session gets
 * them only with `[search.sql] members = true`, which needs a credential that cannot write where
 * the index lives (gate 4): refused on a folder and with CI's one writing key, and served on
 * Azure with a read-only SAS, where the member sees their own sessions and the org's. On a
 * folder in every run, and on S3 and Azure where `SESHI_TEST_*` names one (CI's rustfs and
 * Azurite). */

import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "@seshi/api";
import { CREDENTIAL_SCOPES } from "@seshi/auth";
import { HttpSeshi, ServerError } from "@seshi/client";
import { ConfigError, loadServerConfig } from "@seshi/config";
import { buildInstance, type Instance } from "@seshi/instance";
import { lanceIndex } from "@seshi/lance";
import type { SqlResult } from "@seshi/model";
import { provideLance } from "@seshi/search";
import { duckdbSql, provideSql } from "@seshi/sql";
import { lanceExtensions } from "@seshi/sql/testing";
import { AZURE_API_VERSION, FetchAzureBlobClient } from "@seshi/store";
import { sqlServerChecks, sqlStatus } from "seshi/doctor-sql";
import { buildFormats } from "seshi/integrations";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");

const s3 = {
  endpoint: process.env.SESHI_TEST_S3_ENDPOINT,
  bucket: process.env.SESHI_TEST_S3_BUCKET,
  region: process.env.SESHI_TEST_S3_REGION ?? "us-east-1",
  key: process.env.SESHI_TEST_S3_ACCESS_KEY,
  secret: process.env.SESHI_TEST_S3_SECRET_KEY,
  sessionToken: process.env.SESHI_TEST_S3_SESSION_TOKEN,
  useRole: process.env.SESHI_TEST_S3_USE_ROLE === "1",
};
if (s3.useRole && (s3.key || s3.secret)) {
  throw new Error(
    "SESHI_TEST_S3_USE_ROLE=1 cannot be combined with SESHI_TEST_S3_ACCESS_KEY / SESHI_TEST_S3_SECRET_KEY",
  );
}
const s3StaticConfigured = Boolean(!s3.useRole && s3.bucket && s3.key && s3.secret);
const s3RoleConfigured = Boolean(s3.bucket && s3.useRole);

const AWS_ROLE_ENV_KEYS = [
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
  "AWS_EC2_METADATA_DISABLED",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
] as const;

function awsRoleEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of AWS_ROLE_ENV_KEYS) {
    const v = process.env[k];
    if (v) out[k] = v;
  }
  return out;
}
const azure = {
  endpoint: process.env.SESHI_TEST_AZURE_ENDPOINT,
  account: process.env.SESHI_TEST_AZURE_ACCOUNT,
  key: process.env.SESHI_TEST_AZURE_KEY,
  container: process.env.SESHI_TEST_AZURE_CONTAINER ?? "seshi-test",
};

const unique = () =>
  `sql-deploy-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

interface Variant {
  name: string;
  skip: boolean;
  store(dir: string): string;
  /** `[search.sql.storage]`: the workers' own credential, or a wrong one. */
  storage?(right: boolean): string;
  /** `[search.sql.storage]` that can read and list the index but not write: what members'
   * sql needs. Only where the emulator can make one (Azurite's SAS; rustfs has one key). */
  readOnly?(): string;
}

const VARIANTS: Variant[] = [
  {
    name: "a folder",
    skip: false,
    store: (dir) => `[store]\nurl = "file://${join(dir, "bucket")}"\n`,
  },
  {
    name: "S3",
    skip: !(s3StaticConfigured || s3RoleConfigured),
    store: () =>
      [
        "[store]",
        `url = "s3://${s3.bucket}/${unique()}"`,
        ...(s3.endpoint ? [`endpoint = "${s3.endpoint}"`] : []),
        `region = "${s3.region}"`,
        ...(s3StaticConfigured
          ? [
              `credentials = { access_key_id = "${s3.key}", secret_access_key = "${s3.secret}"${s3.sessionToken ? `, session_token = "${s3.sessionToken}"` : ""} }`,
            ]
          : []),
        "",
      ].join("\n"),
    ...(s3StaticConfigured
      ? {
          storage: (right: boolean) =>
            `access_key_id = "${right ? s3.key : "nobody"}"\nsecret_access_key = "${right ? s3.secret : "wrong"}"${right && s3.sessionToken ? `\nsession_token = "${s3.sessionToken}"` : ""}\n`,
        }
      : {}),
  },
  {
    name: "Azure Blob Storage",
    skip: !(azure.endpoint && azure.account && azure.key),
    store: () =>
      [
        "[store]",
        `url = "az://${azure.container}/${unique()}"`,
        `account_name = "${azure.account}"`,
        `endpoint = "${azure.endpoint}"`,
        `credentials = { account_key = "${azure.key}" }`,
        "",
      ].join("\n"),
    storage: (right) =>
      `account_key = "${right ? azure.key : Buffer.from("wrong key").toString("base64")}"\n`,
    readOnly: () => `sas_token = "${accountSas("rl")}"\n`,
  },
];

/** An account SAS for the blob service with `permissions` (`rl`: read and list), signed with
 * the account key, as tests/store/azure-live.test.ts makes one. */
function accountSas(permissions: string): string {
  const params = {
    sv: AZURE_API_VERSION,
    ss: "b",
    srt: "sco",
    sp: permissions,
    se: new Date(Date.now() + 60 * 60 * 1000).toISOString().replace(/\.\d+Z$/, "Z"),
    spr: azure.endpoint?.startsWith("https:") ? "https" : "https,http",
  };
  const toSign = [
    azure.account,
    params.sp,
    params.ss,
    params.srt,
    "",
    params.se,
    "",
    params.spr,
    params.sv,
    "",
    "",
  ].join("\n");
  const sig = createHmac("sha256", Buffer.from(azure.key as string, "base64"))
    .update(toSign)
    .digest("base64");
  return new URLSearchParams({ ...params, sig }).toString();
}

const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
function log(prompt: string): string {
  const ts = new Date(Date.now() - 3_600_000).toISOString();
  return (
    line({ role: "meta", source: "trajectory" }) +
    line({ role: "user", content: `${prompt} ${"context ".repeat(260)}`, timestamp: ts }) +
    line({ role: "assistant", content: "on it", timestamp: ts })
  );
}

async function until<T>(read: () => Promise<T | undefined>, what: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await read();
      if (value !== undefined) return value;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
    }
    await Bun.sleep(200);
  }
}

provideLance(lanceIndex);
provideSql(duckdbSql);

describe.each(VARIANTS)("sql on a LanceDB index served from $name", (variant) => {
  let dir: string;
  let env: Record<string, string>;
  let extensions: string;
  let worker: Bun.Subprocess<"ignore", "pipe", "pipe">;
  let workerLog = "";
  const apis: Instance[] = [];
  let as: (api: Instance, token: string, user?: string) => HttpSeshi;
  let orgKey: string;
  let adminToken: string;
  let api: Instance;
  /** A member's sign-in session token, as the IdP exchange signs one on `on`. */
  async function memberSession(on: Instance, owner: string): Promise<string> {
    const signed = await on.auth.sessions?.sign({
      owner,
      role: "member",
      scopes: [...CREDENTIAL_SCOPES.member_session],
    });
    if (!signed) throw new Error("the test config signs session tokens");
    return signed.token;
  }

  /** The store, the same for every instance (a bucket variant names a fresh prefix each call). */
  let store: string;
  function config(storage?: string, extensionsAt = extensions, members = false): string {
    store ??= variant.store(dir);
    return [
      store,
      "[auth.session_keys]",
      `k1 = "${"k".repeat(32)}"`,
      "",
      "[search]",
      'backend = "lance"',
      'interval = "200ms"',
      "",
      "[search.lance]",
      'read_consistency = "0s"',
      "",
      "[search.sql]",
      // Where the API's sql workers find DuckDB's lance extension (beside the binary in the
      // -sql image).
      `extensions = "${extensionsAt}"`,
      `members = ${members}`,
      "",
      ...(storage ? ["[search.sql.storage]", storage] : []),
      "[worker]",
      'heartbeat_interval = "1s"',
      "",
    ].join("\n");
  }

  let written = 0;
  function write(text: string): string {
    const path = join(dir, `seshi-${written++}.toml`);
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  }

  async function instance(text: string): Promise<Instance> {
    const path = write(text);
    const made = await buildInstance(loadServerConfig({ configFlag: path, env }).config, {
      sqlWorkers: 1,
      formats: buildFormats(),
      roles: ["api"],
      id: `api-${apis.length}`,
      env,
    });
    apis.push(made);
    return made;
  }

  beforeAll(async () => {
    if (variant.skip) return;
    dir = mkdtempSync(join(tmpdir(), "seshi-sql-deploy-"));
    env = {
      HOME: dir,
      PATH: process.env.PATH ?? "",
      // Ambient AWS role env vars (ECS task role, EKS Pod Identity, custom IMDS endpoint) when
      // running the S3 variant in role mode; static AWS_* / S3_* keys are intentionally excluded.
      ...(variant.name === "S3" && s3RoleConfigured ? awsRoleEnv() : {}),
    };
    extensions = await lanceExtensions();
    if (variant.name === "Azure Blob Storage") {
      await new FetchAzureBlobClient({
        account: azure.account as string,
        container: azure.container,
        endpoint: azure.endpoint as string,
        credentials: { accountKey: azure.key as string },
      }).createContainer();
    }
    const text = config(variant.storage?.(true));
    api = await instance(text);
    const apps = new Map<Instance, ReturnType<typeof createApp>>();
    as = (on, token, user) => {
      let app = apps.get(on);
      if (!app) {
        app = createApp(on);
        apps.set(on, app);
      }
      const served = app;
      return new HttpSeshi({
        server: "http://seshi.test",
        token,
        ...(user ? { user } : {}),
        fetch: (url, init) => served.fetch(new Request(url, init)),
      });
    };
    const init = await api.auth.initAdmin({ owner: "ops" });
    orgKey = init.org_key?.token as string;
    adminToken = init.admin?.token as string;

    const workerConfig = join(dir, "worker.toml");
    writeFileSync(workerConfig, text, { mode: 0o600 });
    worker = Bun.spawn(
      [
        process.execPath,
        "run",
        join(ROOT, "apps/seshi/src/main-server.ts"),
        "serve",
        "--config",
        workerConfig,
        "--roles",
        "worker",
        "--listen",
        "127.0.0.1:0",
      ],
      { cwd: dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    for (const stream of [worker.stdout, worker.stderr]) {
      void (async () => {
        for await (const chunk of stream) workerLog += new TextDecoder().decode(chunk);
      })();
    }
    await as(api, orgKey, "alice").ingest({
      format: "trajectory",
      session_id: "pay",
      transcript: log("deploy the payments service"),
    });
    await as(api, orgKey, "bob").ingest({
      format: "trajectory",
      session_id: "docs",
      transcript: log("deploy the docs site"),
    });
  }, 120_000);

  afterAll(async () => {
    if (variant.skip) return;
    worker?.kill();
    await worker?.exited;
    for (const made of apis) await made.close(1000);
    rmSync(dir, { recursive: true, force: true });
  });

  let lastSql = "";
  async function sql(client: HttpSeshi, statement: string): Promise<SqlResult | undefined> {
    try {
      return await client.sql({ sql: statement });
    } catch (err) {
      // 503 while the worker builds the first generation.
      if (err instanceof ServerError && err.status === 503) {
        lastSql = err.message;
        return undefined;
      }
      throw err;
    }
  }

  it.skipIf(variant.skip)(
    "answers an admin and a service token with the sql scope from the worker's index",
    async () => {
      const admin = as(api, adminToken);
      const sessions = await until(async () => {
        const r = await sql(admin, "SELECT owner, agent FROM sessions ORDER BY owner");
        return r && r.rows.length === 2 ? r : undefined;
      }, "the worker to index both sessions").catch((err) => {
        throw new Error(`${(err as Error).message} (${lastSql})\nworker:\n${workerLog}`);
      });
      expect(sessions.rows).toEqual([
        ["alice", "trajectory"],
        ["bob", "trajectory"],
      ]);
      expect(sessions.index).toMatchObject({ backend: "lance", dialect: "duckdb" });
      expect(sessions.scope).toMatchObject({ as: "ops", role: "admin" });

      const prompts = await admin.sql({
        sql: "SELECT e.owner, left(e.text, 27) FROM events e WHERE e.role = 'user' ORDER BY e.owner",
      });
      expect(prompts.rows).toEqual([
        ["alice", "deploy the payments service"],
        ["bob", "deploy the docs site contex"],
      ]);

      const schema = await admin.sqlSchema();
      expect(schema.dialect).toBe("duckdb");
      expect(schema.ddl).toContain("TIMESTAMPTZ");

      const service = await api.auth.issue(
        { kind: "service", service: "reports", scopes: ["sql"] },
        await api.auth.authenticate(adminToken),
      );
      const counted = await as(api, service.token).sql({
        sql: "SELECT count(*) AS n FROM sessions",
      });
      expect(counted.rows).toEqual([[2]]);
      expect(counted.scope.role).toBe("service");

      await expect(
        admin.sql({ sql: "SELECT * FROM read_text('/etc/passwd')" }),
      ).rejects.toMatchObject({
        status: 400,
        code: "sql_refused",
      });
    },
    120_000,
  );

  it.skipIf(variant.skip)(
    "refuses members without [search.sql] members = true, and the org key's always",
    async () => {
      for (const member of [as(api, await memberSession(api, "alice")), as(api, orgKey, "alice")]) {
        await expect(member.sql({ sql: "SELECT count(*) FROM sessions" })).rejects.toMatchObject({
          code: "forbidden",
          message: expect.stringContaining("needs the sql scope"),
        });
        await expect(member.sqlSchema()).rejects.toMatchObject({ code: "forbidden" });
      }
    },
  );

  it.skipIf(variant.skip || variant.storage === undefined)(
    "reads the bucket with [search.sql.storage] only: a wrong key there reads nothing",
    async () => {
      await until(async () => {
        const r = await sql(as(api, adminToken), "SELECT count(*) FROM sessions");
        return r?.rows[0]?.[0] === 2 ? r : undefined;
      }, "the index");
      const wrong = await instance(config(variant.storage?.(false)));
      const answer = as(wrong, adminToken).sql({ sql: "SELECT count(*) FROM sessions" });
      await expect(answer).rejects.toBeInstanceOf(ServerError);
      await expect(answer).rejects.not.toMatchObject({ code: "sql_refused" });
    },
    120_000,
  );

  it.skipIf(variant.skip)(
    "passes seshi doctor's sql checks: lance loads, the workers read, and the credential is checked",
    async () => {
      await until(async () => {
        const r = await sql(as(api, adminToken), "SELECT count(*) FROM sessions");
        return r?.rows[0]?.[0] === 2 ? r : undefined;
      }, "the index");
      const checks = await sqlServerChecks(api, api.config, { env });
      const sqlCheck = checks.find((c) => c.id === "sql");
      expect(sqlCheck, JSON.stringify(checks)).toMatchObject({
        status: "ok",
        summary: expect.stringMatching(/^DuckDB read the LanceDB index in \d+ ms \(2 sessions\)$/),
      });
      // CI's rustfs and Azurite have one key, which can write: the doctor says so. An ambient-role
      // bucket without [search.sql.storage] warns that sql workers use the index's own credential.
      // A folder has no credential to narrow.
      const isFolder = variant.name === "a folder";
      const credential = checks.find((c) => c.id === "sql-credential");
      if (isFolder) expect(credential).toBeUndefined();
      else if (variant.storage === undefined) {
        expect(credential).toMatchObject({
          status: "warn",
          summary: expect.stringContaining("[search.sql.storage]"),
        });
      } else {
        expect(credential).toMatchObject({
          status: "fail",
          summary: expect.stringContaining("can write where the index lives"),
        });
      }
      expect(checks.find((c) => c.id === "sql-workers")).toMatchObject({
        status: "ok",
        summary: expect.stringMatching(/^this check's: 1 started, 0 busy, 0 queued, 0 restarted$/),
      });
      expect(sqlStatus(api)).toMatchObject({
        engine: "duckdb",
        ...(isFolder ? {} : { credential: variant.storage ? "read-only" : "index" }),
      });
      // The api process's own workers, as its GET /v1/admin/jobs reports them.
      expect((await api.status()).sql).toMatchObject({ workers: 1, restarts: 0 });
    },
    120_000,
  );

  it.skipIf(variant.skip)(
    "fails seshi doctor's sql check when the lance extension is not where it looks",
    async () => {
      await until(async () => {
        const r = await sql(as(api, adminToken), "SELECT count(*) FROM sessions");
        return r?.rows[0]?.[0] === 2 ? r : undefined;
      }, "the index");
      const empty = mkdtempSync(join(tmpdir(), "seshi-no-extensions-"));
      try {
        const bare = await instance(config(variant.storage?.(true), empty));
        const checks = await sqlServerChecks(bare, bare.config, { env });
        expect(checks.find((c) => c.id === "sql")).toMatchObject({
          status: "fail",
          summary: expect.stringContaining("DuckDB's lance extension did not load"),
        });
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it.skipIf(variant.skip || variant.storage === undefined)(
    "fails seshi doctor's sql check when [search.sql.storage] cannot read the index",
    async () => {
      await until(async () => {
        const r = await sql(as(api, adminToken), "SELECT count(*) FROM sessions");
        return r?.rows[0]?.[0] === 2 ? r : undefined;
      }, "the index");
      const wrong = await instance(config(variant.storage?.(false)));
      const checks = await sqlServerChecks(wrong, wrong.config, { env });
      expect(checks.find((c) => c.id === "sql")?.status).toBe("fail");
      // Refused a write too, but it could not read either.
      expect(checks.find((c) => c.id === "sql-credential")?.status).not.toBe("ok");
    },
    120_000,
  );
  it.skipIf(variant.skip || variant.readOnly !== undefined)(
    "refuses to start with members = true on a folder, or with a key that can write",
    async () => {
      if (variant.storage === undefined) {
        // A folder: no credential to narrow, which the config refuses.
        expect(() =>
          loadServerConfig({ configFlag: write(config(undefined, extensions, true)), env }),
        ).toThrow(ConfigError);
        return;
      }
      // CI's rustfs has one key, which can write: the start-up check refuses it.
      await expect(instance(config(variant.storage(true), extensions, true))).rejects.toThrow(
        "[search.sql.storage] can write where the LanceDB index lives",
      );
    },
    120_000,
  );

  it.skipIf(variant.skip || variant.readOnly === undefined)(
    "answers a member with members = true and a read-only credential: their own sessions and the org's",
    async () => {
      const admin = as(api, adminToken);
      // Only bob may read this one: alice's sql may never show it.
      await as(api, orgKey, "bob").ingest({
        format: "trajectory",
        session_id: "salaries",
        transcript: log("review the salary bands"),
        visibility: "owner",
      });
      await until(async () => {
        const r = await sql(admin, "SELECT count(*) FROM sessions");
        return r?.rows[0]?.[0] === 3 ? r : undefined;
      }, "the worker to index bob's owner-only session");

      const members = await instance(config(variant.readOnly?.(), extensions, true));
      const alice = as(members, await memberSession(members, "alice"));
      const sessions = await alice.sql({
        sql: "SELECT owner, session_id FROM sessions ORDER BY owner, session_id",
      });
      expect(sessions.scope).toMatchObject({ as: "alice", role: "member" });
      expect(sessions.rows).toEqual([
        ["alice", "pay"],
        ["bob", "docs"],
      ]);
      const text = await alice.sql({
        sql: "SELECT count(*) FILTER (WHERE text LIKE '%salary%'), count(DISTINCT archive_id) FROM events",
      });
      expect(text.rows).toEqual([[0, 2]]);
      const schema = await alice.sqlSchema();
      expect(schema.scope).toMatchObject({ as: "alice", role: "member" });
      // bob sees his own owner-only session; an admin's answer is unchanged.
      const bob = as(members, await memberSession(members, "bob"));
      expect((await bob.sql({ sql: "SELECT count(*) FROM sessions" })).rows).toEqual([[3]]);
      expect(
        (await as(members, adminToken).sql({ sql: "SELECT count(*) FROM sessions" })).rows,
      ).toEqual([[3]]);
      // A member's runtime error says nothing of the value it failed on.
      await expect(
        alice.sql({ sql: "SELECT CAST('Out of Memory Error: ' || text AS INTEGER) FROM events" }),
      ).rejects.toMatchObject({
        code: "sql_runtime",
        message: "the statement failed while running",
      });
      // The doctor agrees with the start-up check.
      const checks = await sqlServerChecks(members, members.config, { env });
      expect(checks.find((c) => c.id === "sql-credential")).toMatchObject({ status: "ok" });
    },
    120_000,
  );

  it.skipIf(variant.skip)(
    "answers a service as an owner: their own sessions and the org's, or with own_only theirs only",
    async () => {
      const admin = as(api, adminToken);
      // Only bob may read this one: a service asking as alice may never show it. (Last: the
      // tests before count the sessions.)
      await as(api, orgKey, "bob").ingest({
        format: "trajectory",
        session_id: "plans",
        transcript: log("plan the reorg"),
        visibility: "owner",
      });
      await until(async () => {
        const r = await sql(admin, "SELECT count(*) FROM sessions WHERE session_id = 'plans'");
        return r?.rows[0]?.[0] === 1 ? r : undefined;
      }, "the worker to index bob's owner-only session");

      const adx = await api.auth.issue(
        { kind: "service", service: "adx", scopes: ["sql"] },
        await api.auth.authenticate(adminToken),
      );
      const service = as(api, adx.token);
      const statement = "SELECT owner, session_id FROM sessions ORDER BY owner, session_id";
      const isFolder = variant.name === "a folder";
      if (!isFolder && variant.storage === undefined) {
        // Without [search.sql.storage], sql workers hold the bucket's own ambient role, so
        // service impersonation (`as`) must be refused with 501.
        await expect(service.sql({ sql: statement, as: "alice" })).rejects.toMatchObject({
          status: 501,
          code: "sql_unavailable",
        });
        await expect(service.sqlSchema({ as: "alice", own_only: true })).rejects.toMatchObject({
          status: 501,
          code: "sql_unavailable",
        });
      } else {
        // On a bucket, `api` holds [search.sql.storage]; a folder has no credential to narrow.
        const alice = await service.sql({ sql: statement, as: "alice" });
        expect(alice.scope).toMatchObject({ as: "alice", role: "member", by: "svc:adx" });
        expect(alice.rows).toEqual([
          ["alice", "pay"],
          ["bob", "docs"],
        ]);
        const text = await service.sql({
          sql: "SELECT count(*) FILTER (WHERE text LIKE '%reorg%') FROM events",
          as: "alice",
        });
        expect(text.rows).toEqual([[0]]);
        const own = await service.sql({ sql: statement, as: "alice", own_only: true });
        expect(own.scope).toMatchObject({ as: "alice", own_only: true });
        expect(own.rows).toEqual([["alice", "pay"]]);
        const bob = await service.sql({ sql: statement, as: "bob", own_only: true });
        expect(bob.rows.map((r) => r[1])).toContain("plans");
        const schema = await service.sqlSchema({ as: "alice", own_only: true });
        expect(schema.scope).toMatchObject({ as: "alice", by: "svc:adx", own_only: true });
      }

      // Only a service may ask as someone.
      await expect(admin.sql({ sql: statement, as: "alice" })).rejects.toMatchObject({
        code: "forbidden",
        message: "only a service token may send as",
      });
      if (variant.storage !== undefined) {
        // A bucket whose sql workers hold the index's own credential, which can write: refused.
        const writable = await instance(config());
        const refused = as(writable, adx.token).sql({ sql: statement, as: "alice" });
        await expect(refused).rejects.toMatchObject({
          status: 501,
          code: "sql_unavailable",
          message: expect.stringContaining("[search.sql.storage]"),
        });
      }
    },
    120_000,
  );
});
