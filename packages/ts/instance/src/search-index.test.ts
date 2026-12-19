import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  checkServerConfig,
  loadConfig,
  type ServerConfig,
  serverConfigSchema,
} from "@seshi/config";
import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import { provideLance } from "@seshi/search";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildInstance, InstanceError, sqlSettings } from "./instance";
import {
  LanceMissing,
  lanceLocation,
  probeSqlCredential,
  revealedAccess,
  searchOpener,
  sqlWorkerEnv,
} from "./search-index";
import { SEARCH_JOB } from "./search-job";

const formats = new FormatRegistry([...BUILTIN_FORMATS]);

function config(toml: string, env: Record<string, string> = {}): ServerConfig {
  return loadConfig(serverConfigSchema, {
    file: "seshi.toml",
    env,
    fs: { readFile: () => toml, mode: () => 0o100600 },
  }).config;
}

const LANCE = '[search]\nbackend = "lance"\n';

describe("the sql workers' environment (sqlWorkerEnv)", () => {
  it("holds nothing on SQLite", () => {
    const sqlite = config(`[store]\nurl = "s3://acme"\n`);
    expect(sqlWorkerEnv(sqlite, "d", { AWS_ACCESS_KEY_ID: "k" })).toBeUndefined();
  });

  it("gives the workers [search.sql.storage] as the index's storage options, and none of the server's keys", () => {
    const c = config(
      `[store]\nurl = "s3://acme/seshi/"\nendpoint = "http://127.0.0.1:9000"\nregion = "eu-west-1"\ncredentials = { access_key_id = "RW", secret_access_key = "RW-SECRET" }\n${LANCE}[search.sql]\nextensions = "/opt/seshi/duckdb"\n[search.sql.storage]\naccess_key_id = "RO"\nsecret_access_key = "RO-SECRET"\n`,
    );
    const worker = sqlWorkerEnv(c, "dep-1", {
      AWS_SESSION_TOKEN: "server-token",
      SESHI_TOKEN: "never",
    });
    expect(worker?.ownCredential).toBe(false);
    expect(JSON.parse(worker?.env.SESHI_SQL_STORAGE as string)).toEqual({
      aws_access_key_id: "RO",
      aws_secret_access_key: "RO-SECRET",
      aws_endpoint: "http://127.0.0.1:9000",
      aws_region: "eu-west-1",
      allow_http: "true",
    });
    expect(worker?.env.SESHI_DUCKDB_EXTENSIONS).toBe("/opt/seshi/duckdb");
    expect(JSON.stringify(worker)).not.toContain("RW");
    expect(JSON.stringify(worker)).not.toContain("server-token");
    expect(JSON.stringify(worker)).not.toContain("never");
  });

  it("falls back to the index's own credential, and says it is not read-only", () => {
    const gs = config(`[store]\nurl = "gs://b/p"\n${LANCE}`);
    const worker = sqlWorkerEnv(gs, "d", { GOOGLE_APPLICATION_CREDENTIALS: "/k.json" });
    expect(worker).toEqual({
      env: { SESHI_SQL_STORAGE: "{}", GOOGLE_APPLICATION_CREDENTIALS: "/k.json" },
      ownCredential: true,
    });
    const key = config(
      `[store]\nurl = "gs://b/p"\n${LANCE}[search.sql.storage]\nservice_account_key = "{\\"ro\\": 1}"\n`,
    );
    expect(sqlWorkerEnv(key, "d", { GOOGLE_APPLICATION_CREDENTIALS: "/k.json" })).toEqual({
      env: { SESHI_SQL_STORAGE: JSON.stringify({ google_service_account_key: '{"ro": 1}' }) },
      ownCredential: false,
    });
    const folder = config(`[store]\nurl = "file:///srv/seshi"\n${LANCE}`);
    // A folder needs no secret: the worker's environment names no storage at all.
    expect(sqlWorkerEnv(folder, "d", {})).toEqual({ env: {}, ownCredential: false });
  });

  it("refuses a credential for another kind of bucket", () => {
    expect(() =>
      config(`[store]\nurl = "s3://acme"\n${LANCE}[search.sql.storage]\nsas_token = "sv=1"\n`),
    ).toThrow(/search\.sql\.storage/);
    expect(() =>
      config(
        `[store]\nurl = "s3://acme"\n${LANCE}[search.sql.storage]\nimpersonate_service_account = "ro@p.iam.gserviceaccount.com"\n`,
      ),
    ).toThrow(/impersonate_service_account/);
    expect(() =>
      config(
        `[store]\nurl = "gs://acme"\n${LANCE}[search.sql.storage]\nrole = { arn = "arn:aws:iam::123456789012:role/ro" }\n`,
      ),
    ).toThrow(/role applies to an s3/);
    expect(() =>
      config(
        `[store]\nurl = "r2://acme"\naccount_id = "abc"\n${LANCE}[search.sql.storage]\nrole = { arn = "arn:aws:iam::123456789012:role/ro" }\n`,
      ),
    ).toThrow(/role applies to an s3/);
  });

  it("refuses sending AWS role credentials to a non-AWS S3 endpoint and rejects GCS emulator during probe", async () => {
    const customEndpoint = config(
      `[store]\nurl = "s3://acme"\nendpoint = "http://127.0.0.1:9000"\n${LANCE}[search.sql.storage]\nrole = { arn = "arn:aws:iam::123456789012:role/ro" }\n`,
    );
    expect(() => sqlWorkerEnv(customEndpoint, "d", {})).toThrow(/non-AWS endpoint/);
    expect(await probeSqlCredential(customEndpoint, "d", {})).toEqual({
      result: "unknown",
      error: expect.stringContaining("non-AWS endpoint"),
    });

    const gcs = config(
      `[store]\nurl = "gs://acme"\n${LANCE}[search.sql.storage]\nimpersonate_service_account = "ro@p.iam.gserviceaccount.com"\n`,
    );
    expect(
      await probeSqlCredential(gcs, "d", { STORAGE_EMULATOR_HOST: "http://127.0.0.1:4443" }),
    ).toEqual({
      result: "unknown",
      error: expect.stringContaining("Google Cloud Storage only"),
    });
  });

  it("mints short-lived read-only GCS tokens per query via impersonate_service_account and keeps worker env empty", async () => {
    const c = config(
      `[store]\nurl = "gs://acme-sessions"\n${LANCE}[search.lance]\nuri = "gs://acme-search/search"\n[search.sql]\nextensions = "/opt/seshi/duckdb"\n[search.sql.storage]\nimpersonate_service_account = "adx-seshi-sql@p.iam.gserviceaccount.com"\n`,
    );
    const fetch = async (input: string) => {
      if (input.includes("/computeMetadata/v1/")) {
        return new Response(JSON.stringify({ access_token: "caller", expires_in: 3600 }));
      }
      return new Response(
        JSON.stringify({ accessToken: "ro-gcs-token", expireTime: "2099-01-01T00:00:00Z" }),
      );
    };
    const worker = sqlWorkerEnv(c, "dep-1", { HOME: "/nobody" }, { fetch });
    expect(worker?.ownCredential).toBe(false);
    expect(worker?.env).toEqual({ SESHI_DUCKDB_EXTENSIONS: "/opt/seshi/duckdb" });
    expect(await worker?.storageOptions?.()).toEqual({ google_storage_token: "ro-gcs-token" });

    // probeSqlCredential uses the impersonated token: write 403 + list 200 => read-only.
    const probeFetch = async (input: string, init?: RequestInit) => {
      if (input.includes("/computeMetadata/v1/")) {
        return new Response(JSON.stringify({ access_token: "caller", expires_in: 3600 }));
      }
      if (input.includes(":generateAccessToken")) {
        return new Response(
          JSON.stringify({ accessToken: "ro-gcs-token", expireTime: "2099-01-01T00:00:00Z" }),
        );
      }
      expect((init?.headers as Record<string, string>)?.authorization).toBe("Bearer ro-gcs-token");
      if (init?.method === "POST") return new Response("denied", { status: 403 });
      return new Response(JSON.stringify({ items: [] }));
    };
    expect(
      await probeSqlCredential(c, "dep-1", { HOME: "/nobody" }, undefined, { fetch: probeFetch }),
    ).toEqual({ result: "read-only" });
  });

  it("impersonates as the identity that reads the index, not [store]'s key for another bucket", async () => {
    const key = JSON.stringify({
      type: "service_account",
      client_email: "store@p.iam.gserviceaccount.com",
      private_key: "not used",
    }).replaceAll('"', '\\"');
    const c = config(
      `[store]\nurl = "gs://acme-sessions"\ncredentials = { service_account_key = "${key}" }\n${LANCE}[search.lance]\nuri = "gs://acme-search/search"\n[search.sql.storage]\nimpersonate_service_account = "ro@p.iam.gserviceaccount.com"\n`,
    );
    const seen: string[] = [];
    const fetch = async (input: string) => {
      seen.push(input);
      if (input.includes("/computeMetadata/v1/")) {
        return new Response(JSON.stringify({ access_token: "ambient", expires_in: 3600 }));
      }
      return new Response(
        JSON.stringify({ accessToken: "ro", expireTime: "2099-01-01T00:00:00Z" }),
      );
    };
    const worker = sqlWorkerEnv(c, "d", { HOME: "/nobody" }, { fetch });
    expect(await worker?.storageOptions?.()).toEqual({ google_storage_token: "ro" });
    expect(seen[0]).toContain("/computeMetadata/v1/");
    expect(seen.some((url) => url.includes("oauth2.googleapis.com"))).toBe(false);
  });

  it("assumes an AWS IAM role per query via role and keeps server keys out of worker env", async () => {
    const c = config(
      `[store]\nurl = "s3://acme-sessions"\nregion = "us-west-2"\n${LANCE}[search.lance]\nuri = "s3://acme-search/search"\nregion = "us-west-2"\n[search.sql.storage]\nrole = { arn = "arn:aws:iam::123456789012:role/adx-seshi-sql" }\n`,
    );
    const stsXml = `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
      <AssumeRoleResult><Credentials>
        <AccessKeyId>ASIASQLRO</AccessKeyId>
        <SecretAccessKey>ro-secret</SecretAccessKey>
        <SessionToken>ro-session-tok</SessionToken>
        <Expiration>2099-01-01T00:00:00Z</Expiration>
      </Credentials></AssumeRoleResult></AssumeRoleResponse>`;
    const fetch = async (input: string) => {
      if (input.startsWith("http://169.254.170.2/")) {
        return new Response(
          JSON.stringify({
            AccessKeyId: "ASIAPARENT",
            SecretAccessKey: "parent-secret",
            Token: "parent-tok",
            Expiration: "2099-01-01T00:00:00Z",
          }),
        );
      }
      return new Response(stsXml);
    };
    const worker = sqlWorkerEnv(
      c,
      "dep-1",
      { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task" },
      { fetch },
    );
    expect(worker?.ownCredential).toBe(false);
    expect(worker?.env).toEqual({});
    expect(await worker?.storageOptions?.()).toEqual({
      aws_region: "us-west-2",
      aws_access_key_id: "ASIASQLRO",
      aws_secret_access_key: "ro-secret",
      aws_session_token: "ro-session-tok",
    });

    // probeSqlCredential uses the assumed role: PUT 403 + GET list 200 => read-only.
    const probeFetch = async (input: string, init?: RequestInit) => {
      if (
        input.startsWith("http://169.254.170.2/") ||
        input.includes("sts.us-west-2.amazonaws.com")
      ) {
        return fetch(input);
      }
      expect((init?.headers as Record<string, string>)?.["x-amz-security-token"]).toBe(
        "ro-session-tok",
      );
      if (init?.method === "PUT")
        return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      return new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
    };
    expect(
      await probeSqlCredential(
        c,
        "dep-1",
        { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task" },
        undefined,
        { fetch: probeFetch },
      ),
    ).toEqual({ result: "read-only" });
  });

  it("resolves ambient AWS roles (ECS task role, EKS Pod Identity, EC2 IMDSv2) in the parent when [search.sql.storage] is unset", async () => {
    const c = config(`[store]\nurl = "s3://acme-sessions"\nregion = "us-west-2"\n${LANCE}`);
    const ecsFetch = async (input: string) => {
      expect(input).toBe("http://169.254.170.2/v2/credentials/task");
      return new Response(
        JSON.stringify({
          AccessKeyId: "ASIAECS",
          SecretAccessKey: "ecs-secret",
          Token: "ecs-tok",
          Expiration: "2099-01-01T00:00:00Z",
        }),
      );
    };
    const ecsWorker = sqlWorkerEnv(
      c,
      "dep-1",
      { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task" },
      { fetch: ecsFetch },
    );
    expect(ecsWorker?.ownCredential).toBe(true);
    expect(ecsWorker?.env).toEqual({});
    expect(await ecsWorker?.storageOptions?.()).toEqual({
      aws_region: "us-west-2",
      aws_access_key_id: "ASIAECS",
      aws_secret_access_key: "ecs-secret",
      aws_session_token: "ecs-tok",
    });

    const imdsFetch = async (input: string, init?: RequestInit) => {
      if (init?.method === "PUT") return new Response("imds-session");
      if (input.endsWith("/security-credentials/")) return new Response("ec2-role\n");
      return new Response(
        JSON.stringify({
          Code: "Success",
          AccessKeyId: "ASIAEC2",
          SecretAccessKey: "ec2-secret",
          Token: "ec2-tok",
          Expiration: "2099-01-01T00:00:00Z",
        }),
      );
    };
    const imdsWorker = sqlWorkerEnv(c, "dep-1", {}, { fetch: imdsFetch });
    expect(imdsWorker?.ownCredential).toBe(true);
    expect(imdsWorker?.env).toEqual({});
    expect(await imdsWorker?.storageOptions?.()).toEqual({
      aws_region: "us-west-2",
      aws_access_key_id: "ASIAEC2",
      aws_secret_access_key: "ec2-secret",
      aws_session_token: "ec2-tok",
    });

    // Non-AWS S3 endpoint does not call roleCredentials.
    const custom = config(
      `[store]\nurl = "s3://acme-sessions"\nendpoint = "http://127.0.0.1:9000"\n${LANCE}`,
    );
    const customWorker = sqlWorkerEnv(custom, "dep-1", {});
    expect(customWorker?.storageOptions).toBeUndefined();
    expect(customWorker?.ownCredential).toBe(true);

    // Unsupported IRSA env defers failure into storageOptions() so non-SQL commands still start
    // on a split store+index while SQL workers never fall back to an unrestricted credential_chain.
    const irsaWorker = sqlWorkerEnv(c, "dep-1", {
      AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/token",
    });
    await expect(irsaWorker?.storageOptions?.()).rejects.toThrow(/AWS_WEB_IDENTITY_TOKEN_FILE/);

    // Disabling IMDS without static keys or container URI also fails on query rather than leaking
    // an unrestricted credential_chain into a worker whose AWS_EC2_METADATA_DISABLED was stripped.
    const disabledWorker = sqlWorkerEnv(c, "dep-1", { AWS_EC2_METADATA_DISABLED: "true" });
    await expect(disabledWorker?.storageOptions?.()).rejects.toThrow(
      /needs AWS credentials for sql workers/,
    );
  });
});

describe("lanceLocation (F10.9)", () => {
  it("puts the index under search/<deployment> in a folder store", () => {
    const c = config(`[store]\nurl = "file:///srv/seshi"\n${LANCE}`);
    expect(lanceLocation(c, "dep-1", {})).toEqual({
      uri: "/srv/seshi/search/dep-1",
      storageOptions: {},
    });
  });

  it("gives LanceDB [store]'s S3 keys as options, never in the URI", () => {
    const c = config(
      `[store]\nurl = "s3://acme/seshi/"\nendpoint = "http://127.0.0.1:9000"\nregion = "eu-west-1"\ncredentials = { access_key_id = "AKID", secret_access_key = "SECRET" }\n${LANCE}`,
    );
    const where = lanceLocation(c, "dep-1", {});
    expect(where.uri).toBe("s3://acme/seshi/search/dep-1");
    expect(where.uri).not.toContain("SECRET");
    expect(where.storageOptions).toEqual({
      aws_access_key_id: "AKID",
      aws_secret_access_key: "SECRET",
      aws_endpoint: "http://127.0.0.1:9000",
      aws_region: "eu-west-1",
      allow_http: "true",
    });
  });

  it("reads the same environment the store does: S3_*, AWS_*, R2_*", () => {
    const s3 = config(`[store]\nurl = "s3://acme"\n${LANCE}`);
    expect(
      lanceLocation(s3, "d", {
        S3_ACCESS_KEY_ID: "k",
        S3_SECRET_ACCESS_KEY: "s",
        S3_SESSION_TOKEN: "t",
        AWS_SESSION_TOKEN: "unrelated",
        AWS_REGION: "us-west-2",
      }).storageOptions,
    ).toEqual({
      aws_access_key_id: "k",
      aws_secret_access_key: "s",
      aws_session_token: "t",
      aws_region: "us-west-2",
    });
    expect(
      lanceLocation(s3, "d", {
        AWS_ACCESS_KEY_ID: "ak",
        AWS_SECRET_ACCESS_KEY: "as",
        AWS_SESSION_TOKEN: "at",
        AWS_REGION: "us-west-2",
      }).storageOptions,
    ).toEqual({
      aws_access_key_id: "ak",
      aws_secret_access_key: "as",
      aws_session_token: "at",
      aws_region: "us-west-2",
    });
    expect(() => lanceLocation(s3, "d", { AWS_ACCESS_KEY_ID: "half" })).toThrow(
      /AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/,
    );
    const r2 = config(`[store]\nurl = "r2://acme/p"\naccount_id = "abc"\n${LANCE}`);
    expect(
      lanceLocation(r2, "d", {
        R2_ACCESS_KEY_ID: "rk",
        R2_SECRET_ACCESS_KEY: "rs",
        AWS_SESSION_TOKEN: "unrelated",
      }),
    ).toEqual({
      uri: "s3://acme/p/search/d",
      storageOptions: {
        aws_access_key_id: "rk",
        aws_secret_access_key: "rs",
        aws_endpoint: "https://abc.r2.cloudflarestorage.com",
        aws_region: "auto",
      },
    });
  });

  it("maps Azure and Google keys to their own options", () => {
    const az = config(
      `[store]\nurl = "az://sessions/p"\naccount_name = "acct"\ncredentials = { sas_token = "?sv=1&sig=x" }\n${LANCE}`,
    );
    expect(lanceLocation(az, "d", {})).toEqual({
      uri: "az://sessions/p/search/d",
      storageOptions: { azure_storage_account_name: "acct", azure_storage_sas_token: "sv=1&sig=x" },
    });
    const gs = config(
      `[store]\nurl = "gs://b/p"\ncredentials = { service_account_key = "{}" }\n${LANCE}`,
    );
    expect(lanceLocation(gs, "d", {})).toEqual({
      uri: "gs://b/p/search/d",
      storageOptions: { google_service_account_key: "{}" },
    });
  });

  it("finds Azure's account, endpoint and key as the store does, workload identity included", () => {
    const az = config(`[store]\nurl = "az://sessions/p"\n${LANCE}`);
    expect(
      lanceLocation(az, "d", {
        AZURE_STORAGE_CONNECTION_STRING:
          "DefaultEndpointsProtocol=http;AccountName=acct;AccountKey=k3y;BlobEndpoint=http://127.0.0.1:10000/acct",
      }).storageOptions,
    ).toEqual({
      azure_storage_account_name: "acct",
      azure_storage_account_key: "k3y",
      azure_storage_endpoint: "http://127.0.0.1:10000/acct",
      allow_http: "true",
    });
    expect(
      lanceLocation(az, "d", {
        AZURE_STORAGE_ACCOUNT: "acct",
        AZURE_FEDERATED_TOKEN_FILE: "/var/run/token",
        AZURE_CLIENT_ID: "client",
        AZURE_TENANT_ID: "tenant",
      }).storageOptions,
    ).toEqual({
      azure_storage_account_name: "acct",
      azure_federated_token_file: "/var/run/token",
      azure_client_id: "client",
      azure_tenant_id: "tenant",
    });
    expect(() => lanceLocation(az, "d", {})).toThrow(/storage account name/);
  });

  it("refuses a gs:// index behind an emulator or another endpoint, which LanceDB cannot reach", () => {
    const gs = config(`[store]\nurl = "gs://b/p"\n${LANCE}`);
    expect(lanceLocation(gs, "d", {})).toEqual({ uri: "gs://b/p/search/d", storageOptions: {} });
    expect(() => lanceLocation(gs, "d", { STORAGE_EMULATOR_HOST: "127.0.0.1:4443" })).toThrow(
      /LanceDB talks to Google Cloud Storage only/,
    );
    const other = config(`[store]\nurl = "gs://b/p"\nendpoint = "http://gcs.internal"\n${LANCE}`);
    expect(() => lanceLocation(other, "d", {})).toThrow(/search.lance.uri to a folder/);
    // Google's own endpoint, named, is fine.
    const google = config(
      `[store]\nurl = "gs://b/p"\nendpoint = "https://storage.googleapis.com"\n${LANCE}`,
    );
    expect(lanceLocation(google, "d", {}).uri).toBe("gs://b/p/search/d");
  });

  it("takes search.lance.uri with its own keys, or [store]'s for another prefix of the same bucket", () => {
    const store = `[store]\nurl = "s3://acme/seshi"\ncredentials = { access_key_id = "STORE", secret_access_key = "S" }\n`;
    const same = config(`${store}${LANCE}[search.lance]\nuri = "s3://acme/index"\n`);
    expect(lanceLocation(same, "d", {})).toMatchObject({
      uri: "s3://acme/index",
      storageOptions: { aws_access_key_id: "STORE" },
    });
    const other = config(
      `${store}${LANCE}[search.lance]\nuri = "s3://elsewhere/index"\nregion = "us-east-2"\ncredentials = { access_key_id = "OWN", secret_access_key = "O" }\n`,
    );
    expect(lanceLocation(other, "d", {}).storageOptions).toMatchObject({
      aws_access_key_id: "OWN",
      aws_region: "us-east-2",
    });
    expect(revealedAccess(other)).toMatchObject({ region: "us-east-2" });
    // Another bucket with no keys of its own does not borrow [store]'s.
    const bare = config(`${store}${LANCE}[search.lance]\nuri = "s3://elsewhere/index"\n`);
    expect(lanceLocation(bare, "d", {}).storageOptions.aws_access_key_id).toBeUndefined();
    const folder = config(`${store}${LANCE}[search.lance]\nuri = "file:///var/lib/seshi"\n`);
    expect(lanceLocation(folder, "d", {}).uri).toBe("/var/lib/seshi");
  });
});

describe("[search.lance] config", () => {
  it("refuses keys for a uri it does not have, and keys of the wrong kind", () => {
    const store = '[store]\nurl = "s3://acme"\n';
    expect(() => config(`${store}${LANCE}[search.lance]\nregion = "x"\n`)).toThrow(ConfigError);
    expect(() =>
      config(
        `${store}${LANCE}[search.lance]\nuri = "az://c/p"\ncredentials = { access_key_id = "a", secret_access_key = "b" }\n`,
      ),
    ).toThrow(/account_key or sas_token/);
  });

  it("warns that search.path is not read with LanceDB", () => {
    const c = config(`[store]\nurl = "s3://acme"\n${LANCE}path = "/tmp/x.sqlite"\n`);
    expect(checkServerConfig(c).warnings.join("\n")).toContain("search.path is not read");
  });
});

describe("searchOpener and the search job's placement (F10.8)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seshi-search-index-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const toml = (backend: string) =>
    `[store]\nurl = "file://${join(dir, "bucket")}"\n[search]\nbackend = "${backend}"\n[search.lance]\nread_consistency = "2s"\nmax_scored_rows = 500\n`;

  it("SQLite needs no opener", () => {
    expect(
      searchOpener(config(toml("sqlite")), { deployment: "d", env: {}, readOnly: false }),
    ).toBeUndefined();
  });

  it("a binary without LanceDB refuses backend = lance, saying which build has it", async () => {
    expect(() =>
      searchOpener(config(toml("lance")), { deployment: "d", env: {}, readOnly: true }),
    ).toThrow(LanceMissing);
    await expect(
      buildInstance(config(toml("lance")), { formats, env: {}, id: "t" }),
    ).rejects.toThrow(InstanceError);
  });

  it("opens LanceDB read-only on API instances; the worker alone runs the indexer", async () => {
    const opened: {
      readOnly?: boolean;
      readConsistency?: number;
      optimizeCommits?: number;
      optimizeRows?: number;
      scanRows?: number;
      maxScoredRows?: number;
      log?: unknown;
    }[] = [];
    provideLance((options) => {
      opened.push(options);
      return () => Promise.reject(new Error("not opened in this test"));
    });
    const c = config(toml("lance"));
    const jobsOf = async (roles: ("api" | "worker")[]) => {
      const instance = await buildInstance(c, { formats, env: {}, id: "t", roles });
      try {
        return {
          shared: instance.search?.shared,
          job: instance.jobs.list().find((j) => j.name === SEARCH_JOB)?.placement,
        };
      } finally {
        await instance.close();
      }
    };
    expect(await jobsOf(["api"])).toEqual({ shared: true, job: undefined });
    expect(await jobsOf(["worker"])).toEqual({ shared: true, job: "worker" });
    expect(await jobsOf(["api", "worker"])).toEqual({ shared: true, job: "worker" });
    expect(opened.map((o) => o.readOnly)).toEqual([true, false, false]);
    expect(opened[0]).toMatchObject({
      readConsistency: 2,
      optimizeCommits: 64,
      optimizeRows: 10_000,
      maxScoredRows: 500,
    });
    // Unset, so the index scans what is too few to start a compaction (optimize_rows - 1).
    expect(opened[0]?.scanRows).toBeUndefined();
    // The API instance logs too: it says when its searches stop scanning unindexed rows.
    expect(opened[0]?.log).toBeDefined();
    expect(opened[1]?.log).toBeDefined();

    // SQLite: every API instance indexes its own file; a worker without the api role, none.
    const sqlite = config(`${toml("sqlite")}`, { SESHI_SEARCH__PATH: ":memory:" });
    const api = await buildInstance(sqlite, { formats, env: {}, id: "t", roles: ["worker"] });
    expect(api.jobs.list().some((j) => j.name === SEARCH_JOB)).toBe(false);
    await api.close();
  });
});

describe("[search.sql] callers (sqlSettings)", () => {
  const config = (callers: Record<string, number>) =>
    serverConfigSchema.parse({
      store: { url: "s3://seshi/prod" },
      search: { sql: { per_caller: 3, callers } },
    });

  it("takes owner ids, and refuses a key that could never match a caller", () => {
    expect(sqlSettings(config({ "svc:dashboards": 8, "alice@example.com": 4 }), 2)).toMatchObject({
      perCaller: 3,
      callers: { "svc:dashboards": 8, "alice@example.com": 4 },
    });
    expect(() => sqlSettings(config({ "svc:Dashboards": 8 }), 2)).toThrow(
      /search.sql.callers: 'svc:Dashboards' is not an owner id/,
    );
  });
});
