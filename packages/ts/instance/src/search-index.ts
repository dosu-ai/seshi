import { fileURLToPath } from "node:url";
import {
  type BucketCredentials,
  type RevealedBucketCredentials,
  revealBucketCredentials,
  type ServerConfig,
  type SqlStorageCredentials,
  sqlStorageMismatch,
} from "@seshi/config";
import type { Fetch } from "@seshi/model";
import { lanceBackend, type OpenIndex } from "@seshi/search";
import {
  AccessDenied,
  type AwsCredentialSource,
  assumedRoleCredentials,
  CLOUD_PLATFORM_SCOPE,
  credentialsFileToken,
  envAwsCredentials,
  GCS_READONLY_SCOPE,
  impersonatedServiceAccountToken,
  isAwsEndpoint,
  openStore,
  parseCredentialsFile,
  resolveAzureAccess,
  roleCredentials,
  type Store,
  StoreError,
} from "@seshi/store";
import type { Logger } from "./log";

/** Where the LanceDB index is and how it is reached: a URI LanceDB takes, with no credentials
 * in it, and its `storageOptions` (F10.9). */
export interface LanceLocation {
  uri: string;
  storageOptions: Record<string, string>;
}

/** What a bucket is reached with: `[store]`'s fields, or `[search.lance]`'s for its own uri. */
interface Access {
  region?: string;
  endpoint?: string;
  account_id?: string;
  account_name?: string;
  credentials?: BucketCredentials;
}

type Env = Readonly<Record<string, string | undefined>>;

const SEARCH_PREFIX = "search";

function under(url: string, ...parts: string[]): string {
  return [url.replace(/\/+$/, ""), ...parts].join("/");
}

function bucketOf(url: string): string {
  return url.replace(/^[a-z0-9]+:\/\//, "").split("/")[0] ?? "";
}

function schemeOf(url: string): string {
  return url.startsWith("/") ? "file" : (url.match(/^([a-z0-9]+):\/\//)?.[1] ?? "");
}

/** What `search.lance.uri` is reached with: `[search.lance]`'s own keys and endpoint, or, for
 * a uri in the store's bucket (another prefix) that names none, `[store]`'s. Without a uri,
 * `[store]`'s. */
function accessFor(config: ServerConfig): Access {
  const lance = config.search.lance;
  const store = config.store.url;
  if (lance.uri === undefined) return config.store;
  const own: Access = {
    ...(lance.region ? { region: lance.region } : {}),
    ...(lance.endpoint ? { endpoint: lance.endpoint } : {}),
    ...(lance.account_id ? { account_id: lance.account_id } : {}),
    ...(lance.account_name ? { account_name: lance.account_name } : {}),
    ...(lance.credentials ? { credentials: lance.credentials } : {}),
  };
  const sameBucket =
    schemeOf(lance.uri) === schemeOf(store) &&
    schemeOf(store) !== "file" &&
    bucketOf(lance.uri) === bucketOf(store);
  if (!sameBucket) return own;
  if (Object.keys(own).length === 0) return config.store;
  // On the same bucket, keep [store]'s routing (region/endpoint/account) unless overridden.
  return {
    ...(config.store.region ? { region: config.store.region } : {}),
    ...(config.store.endpoint ? { endpoint: config.store.endpoint } : {}),
    ...(config.store.account_id ? { account_id: config.store.account_id } : {}),
    ...(config.store.account_name ? { account_name: config.store.account_name } : {}),
    ...own,
  };
}

/** The index's location for `config` (F10.9): `search/<deployment>` in the store's bucket with
 * `[store]`'s keys, or `search.lance.uri` (see `accessFor`). */
export function lanceLocation(config: ServerConfig, deployment: string, env: Env): LanceLocation {
  const url = config.search.lance.uri ?? under(config.store.url, SEARCH_PREFIX, deployment);
  return lanceUri(url, accessFor(config), env);
}

/** `search.lance.uri`'s keys and endpoint as `openStore` takes them (`seshi doctor`'s write
 * probe). */
export function revealedAccess(config: ServerConfig): {
  region?: string;
  endpoint?: string;
  accountId?: string;
  accountName?: string;
  credentials?: RevealedBucketCredentials;
} {
  const access = accessFor(config);
  return {
    ...(access.region ? { region: access.region } : {}),
    ...(access.endpoint ? { endpoint: access.endpoint } : {}),
    ...(access.account_id ? { accountId: access.account_id } : {}),
    ...(access.account_name ? { accountName: access.account_name } : {}),
    ...(access.credentials ? { credentials: revealBucketCredentials(access.credentials) } : {}),
  };
}

/** A store URL as LanceDB takes it, and the `storageOptions` that reach it, from `access` and
 * the same environment variables the store reads (`[store]`'s documented fallbacks). */
export function lanceUri(url: string, access: Access, env: Env): LanceLocation {
  const keys: RevealedBucketCredentials | undefined = access.credentials
    ? revealBucketCredentials(access.credentials)
    : undefined;
  const options: Record<string, string> = {};
  const set = (name: string, value: string | undefined) => {
    if (value !== undefined && value !== "") options[name] = value;
  };
  const scheme = schemeOf(url);
  if (scheme === "file") {
    return {
      uri: url.startsWith("/") ? url : fileURLToPath(url.replace(/^file:\/\/(?!\/)/, "file:///")),
      storageOptions: {},
    };
  }
  if (scheme === "s3" || scheme === "r2") {
    const r2 = scheme === "r2";
    const s3Keys = keys && "accessKeyId" in keys ? keys : undefined;
    const resolved = s3Keys ?? envAwsCredentials(env, { scheme });
    set("aws_access_key_id", resolved?.accessKeyId);
    set("aws_secret_access_key", resolved?.secretAccessKey);
    set("aws_session_token", resolved?.sessionToken);
    const accountId = access.account_id ?? (r2 ? env.R2_ACCOUNT_ID : undefined);
    const endpoint =
      access.endpoint ??
      (r2 && accountId
        ? `https://${accountId}.r2.cloudflarestorage.com`
        : (env.S3_ENDPOINT ?? env.AWS_ENDPOINT));
    set("aws_endpoint", endpoint);
    set(
      "aws_region",
      access.region ??
        (r2 ? "auto" : (env.S3_REGION ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-east-1")),
    );
    if (endpoint?.startsWith("http://")) set("allow_http", "true");
    return { uri: `s3://${url.slice(url.indexOf("://") + 3)}`, storageOptions: options };
  }
  if (scheme === "az") {
    // The account, endpoint and key exactly as the store finds them: config, then
    // AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_KEY, AZURE_STORAGE_SAS_TOKEN and the connection
    // string, then workload identity.
    const azure = resolveAzureAccess(url, {
      ...(access.account_name ? { account: access.account_name } : {}),
      ...(access.endpoint ? { endpoint: access.endpoint } : {}),
      ...(keys && ("accountKey" in keys || "sasToken" in keys) ? { credentials: keys } : {}),
      env: { ...env },
    });
    set("azure_storage_account_name", azure.account);
    const credentials = azure.credentials;
    if ("accountKey" in credentials) set("azure_storage_account_key", credentials.accountKey);
    else if ("sasToken" in credentials) {
      set("azure_storage_sas_token", credentials.sasToken.replace(/^\?/, ""));
    } else {
      // Workload identity: LanceDB's client exchanges the same federated token itself.
      set("azure_federated_token_file", env.AZURE_FEDERATED_TOKEN_FILE);
      set("azure_client_id", env.AZURE_CLIENT_ID);
      set("azure_tenant_id", env.AZURE_TENANT_ID);
    }
    if (azure.endpoint) {
      set("azure_storage_endpoint", azure.endpoint);
      if (azure.endpoint.startsWith("http://")) set("allow_http", "true");
    }
    return { uri: url, storageOptions: options };
  }
  if (scheme === "gs") {
    // LanceDB's GCS client takes no endpoint option, and cannot write to fake-gcs-server
    // (checked on 25 November 2026, 1.49 to 1.56): an index beside an emulated or other GCS
    // endpoint would go to Google's instead. Refuse rather than write somewhere else.
    const endpoint = access.endpoint ?? env.STORAGE_EMULATOR_HOST;
    if (endpoint !== undefined && endpoint !== "" && !/storage\.googleapis\.com/.test(endpoint)) {
      throw new Error(
        `search.backend = "lance" cannot reach ${url} through ${endpoint}: LanceDB talks to Google Cloud Storage only, not an emulator or another endpoint; set search.lance.uri to a folder or another bucket`,
      );
    }
    // Without a key, LanceDB's client finds Application Default Credentials itself
    // (GOOGLE_APPLICATION_CREDENTIALS, or the metadata server), as the store does.
    if (keys && "serviceAccountKey" in keys) {
      set("google_service_account_key", keys.serviceAccountKey);
    }
    return { uri: url, storageOptions: options };
  }
  throw new Error(`search.lance: ${url} is not a store URL LanceDB takes`);
}

export interface SearchOpenOptions {
  deployment: string;
  env: Env;
  /** An API instance, or a CLI that only reads: never writes the index (F10.8). */
  readOnly: boolean;
  /** Structured upkeep logs from the LanceDB backend. */
  log?: Logger;
}

/** Thrown when `[search] backend = "lance"` meets a binary built without LanceDB. */
export class LanceMissing extends Error {
  constructor() {
    super(
      'search.backend = "lance" needs the server build of seshi, which carries LanceDB: the container image (ghcr.io/dosu-ai/seshi), or the seshi-server-linux-* release archives. This binary has SQLite only.',
    );
    this.name = "LanceMissing";
  }
}

/** The index opener for `config`'s backend: undefined for SQLite (SearchService's own), the
 * LanceDB opener otherwise. */
export function searchOpener(
  config: ServerConfig,
  options: SearchOpenOptions,
): OpenIndex | undefined {
  if (config.search.backend !== "lance") return undefined;
  const open = lanceBackend();
  if (open === undefined) throw new LanceMissing();
  const where = lanceLocation(config, options.deployment, options.env);
  const lance = config.search.lance;
  return open({
    uri: where.uri,
    ...(Object.keys(where.storageOptions).length > 0
      ? { storageOptions: where.storageOptions }
      : {}),
    readConsistency: lance.read_consistency / 1000,
    optimizeEvery: lance.optimize,
    optimizeCommits: lance.optimize_commits,
    optimizeRows: lance.optimize_rows,
    batchBytes: lance.batch_bytes,
    scanRows: lance.scan_rows,
    scrubEvery: lance.scrub,
    maxScoredRows: lance.max_scored_rows,
    maxRecentRows: lance.max_recent_rows,
    prefix: lance.prefix,
    indexCache: lance.index_cache,
    metadataCache: lance.metadata_cache,
    readOnly: options.readOnly,
    ...(options.log ? { log: options.log } : {}),
  });
}

/** The environment variable a `sql` worker reads its storage options from: Lance's
 * `storage_options` as JSON, which it gives DuckDB's `lance` extension as a secret. */
export const SQL_STORAGE_ENV = "SESHI_SQL_STORAGE";
/** Where DuckDB's extensions are (`<dir>/<version>/<platform>/lance.duckdb_extension`), when not
 * beside the binary: `[search.sql] extensions`. */
export const DUCKDB_EXTENSIONS_ENV = "SESHI_DUCKDB_EXTENSIONS";

export interface SqlDelegationOptions {
  fetch?: Fetch;
  now?: () => Date;
  iamEndpoint?: string;
  stsEndpoint?: string;
}

function isDelegatedStorage(storage: SqlStorageCredentials): boolean {
  return storage.impersonate_service_account !== undefined || storage.role !== undefined;
}

function baseS3Credentials(config: ServerConfig):
  | {
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
    }
  | undefined {
  const credentials = accessFor(config).credentials;
  if (!credentials) return undefined;
  const revealed = revealBucketCredentials(credentials);
  return "accessKeyId" in revealed ? revealed : undefined;
}

function baseGcsToken(
  config: ServerConfig,
  delegation: SqlDelegationOptions,
): (() => Promise<string>) | undefined {
  const credentials = accessFor(config).credentials;
  if (!credentials) return undefined;
  const revealed = revealBucketCredentials(credentials);
  if (!("serviceAccountKey" in revealed)) return undefined;
  return credentialsFileToken(
    parseCredentialsFile(revealed.serviceAccountKey, "service_account_key"),
    {
      scope: CLOUD_PLATFORM_SCOPE,
      ...(delegation.fetch ? { fetch: delegation.fetch } : {}),
      ...(delegation.now ? { now: delegation.now } : {}),
    },
  );
}

function assertAwsRoleEndpoint(
  url: string,
  endpoint: string | undefined,
  delegation: SqlDelegationOptions,
): void {
  if (delegation.stsEndpoint !== undefined) return;
  if (endpoint && !isAwsEndpoint(endpoint)) {
    throw new Error(
      `search.sql.storage: role credentials are not sent to non-AWS endpoint ${endpoint} for ${url}`,
    );
  }
}

/** A delegated `[search.sql.storage]` (`impersonate_service_account`, `role`) for the index at
 * `url`: its renewing source, minted in this process under the identity that reads the index,
 * and the Lance storage options the workers get from it per query. Undefined for static keys.
 * Throws for an endpoint the credential must not be sent to. */
type Delegated =
  | {
      kind: "gcs";
      token: () => Promise<string>;
      storageOptions: () => Promise<Record<string, string>>;
    }
  | {
      kind: "s3";
      credentials: AwsCredentialSource;
      storageOptions: () => Promise<Record<string, string>>;
    };

function delegatedStorage(
  config: ServerConfig,
  url: string,
  storage: SqlStorageCredentials,
  env: Env,
  delegation: SqlDelegationOptions,
): Delegated | undefined {
  if (!isDelegatedStorage(storage)) return undefined;
  const access = accessFor(config);
  const common = {
    ...(delegation.fetch ? { fetch: delegation.fetch } : {}),
    ...(delegation.now ? { now: delegation.now } : {}),
  };
  // Also refuses a gs:// index behind an emulator or another endpoint.
  const base = lanceUri(url, { ...access, credentials: undefined }, withoutKeys(env));
  if (storage.impersonate_service_account !== undefined) {
    const sourceToken = baseGcsToken(config, delegation);
    const token = impersonatedServiceAccountToken(storage.impersonate_service_account, env, {
      scopes: [GCS_READONLY_SCOPE],
      ...(sourceToken ? { sourceToken } : {}),
      ...common,
      ...(delegation.iamEndpoint ? { iamEndpoint: delegation.iamEndpoint } : {}),
    });
    return {
      kind: "gcs",
      token,
      storageOptions: async () => ({ google_storage_token: await token() }),
    };
  }
  if (storage.role !== undefined) {
    assertAwsRoleEndpoint(url, base.storageOptions.aws_endpoint, delegation);
    const baseCredentials = baseS3Credentials(config);
    const region = access.region ?? env.S3_REGION ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
    const credentials = assumedRoleCredentials({
      roleArn: storage.role.arn,
      ...(storage.role.session_name ? { sessionName: storage.role.session_name } : {}),
      ...(storage.role.external_id ? { externalId: storage.role.external_id.reveal() } : {}),
      ...(baseCredentials ? { baseCredentials } : {}),
      ...(region ? { region } : {}),
      ...(delegation.stsEndpoint ? { endpoint: delegation.stsEndpoint } : {}),
      env,
      ...common,
    });
    return {
      kind: "s3",
      credentials,
      storageOptions: async () => {
        const assumed = await credentials();
        return {
          ...base.storageOptions,
          aws_access_key_id: assumed.accessKeyId,
          aws_secret_access_key: assumed.secretAccessKey,
          ...(assumed.sessionToken ? { aws_session_token: assumed.sessionToken } : {}),
        };
      },
    };
  }
  return undefined;
}

/** The `sql` workers' environment on a LanceDB index (docs/seshi/session-tools.md, "The lance
 * extension and the worker's credential"): the storage options of `[search.sql.storage]`, the
 * read-only credential (static in `SESHI_SQL_STORAGE`, or delegated short-lived options minted per
 * query by `storageOptions`), or without one the index's own (`ownCredential`, which the server
 * warns of for a bucket); and where DuckDB's extensions are (`[search.sql] extensions`). Undefined
 * for SQLite, whose workers hold nothing. The variables are the worker's own: never set in the
 * server's environment, where `SESHI_*` names settings. */
export function sqlWorkerEnv(
  config: ServerConfig,
  deployment: string,
  env: Env,
  delegation: SqlDelegationOptions = {},
):
  | {
      env: Record<string, string>;
      ownCredential: boolean;
      storageOptions?: () => Promise<Record<string, string>>;
    }
  | undefined {
  if (config.search.backend !== "lance") return undefined;
  const storage = config.search.sql.storage;
  const url = config.search.lance.uri ?? under(config.store.url, SEARCH_PREFIX, deployment);
  const mismatch = sqlStorageMismatch(url, storage);
  if (mismatch) throw new Error(`search.sql.storage: ${mismatch}`);
  const extensions = config.search.sql.extensions;
  const delegated = storage && delegatedStorage(config, url, storage, env, delegation);
  if (delegated) {
    return {
      env: extensions ? { [DUCKDB_EXTENSIONS_ENV]: extensions } : {},
      ownCredential: false,
      storageOptions: delegated.storageOptions,
    };
  }
  const where = storage
    ? // Only the read-only keys: none of the server's own, from config or its environment.
      lanceUri(url, { ...accessFor(config), credentials: storage }, withoutKeys(env))
    : lanceLocation(config, deployment, env);
  const folder = schemeOf(url) === "file";
  // Without [search.sql.storage] on an AWS S3 index using an ambient IAM role (ECS task role,
  // EKS Pod Identity, or EC2 IMDSv2), sql workers run with a stripped environment that does not
  // carry AWS_CONTAINER_* or AWS_EC2_METADATA_DISABLED. Resolve and renew the role in the parent
  // and pass short-lived storage options per query, matching the delegated role path above.
  if (
    !storage &&
    schemeOf(url) === "s3" &&
    !where.storageOptions.aws_access_key_id &&
    isAwsEndpoint(where.storageOptions.aws_endpoint)
  ) {
    let role: AwsCredentialSource | undefined;
    let roleErr: unknown;
    try {
      role = roleCredentials(env, {
        ...(delegation.fetch ? { fetch: delegation.fetch } : {}),
        ...(delegation.now ? { now: delegation.now } : {}),
      });
    } catch (err) {
      roleErr = err;
    }
    const missing =
      roleErr ??
      (!role
        ? new StoreError(
            `${url} needs AWS credentials for sql workers (static keys, [search.sql.storage], an ECS task role, EKS Pod Identity, or EC2 instance metadata)`,
          )
        : undefined);
    if (missing) {
      // Defer the error to SQL query execution so non-SQL commands/roles on a split store+index
      // still start, while SQL workers never fall back to an unrestricted credential_chain.
      return {
        env: extensions ? { [DUCKDB_EXTENSIONS_ENV]: extensions } : {},
        ownCredential: true,
        storageOptions: async () => {
          throw missing;
        },
      };
    }
    const activeRole = role as AwsCredentialSource;
    return {
      env: extensions ? { [DUCKDB_EXTENSIONS_ENV]: extensions } : {},
      ownCredential: true,
      storageOptions: async () => {
        const creds = await activeRole();
        return {
          ...where.storageOptions,
          aws_access_key_id: creds.accessKeyId,
          aws_secret_access_key: creds.secretAccessKey,
          ...(creds.sessionToken ? { aws_session_token: creds.sessionToken } : {}),
        };
      },
    };
  }
  // A folder index needs no secret; a bucket gets one even without keys (the machine's own).
  const out: Record<string, string> = folder
    ? {}
    : { [SQL_STORAGE_ENV]: JSON.stringify(where.storageOptions) };
  // Application Default Credentials from a key file: the index's own credential on GCS.
  if (!storage && schemeOf(url) === "gs" && env.GOOGLE_APPLICATION_CREDENTIALS) {
    out.GOOGLE_APPLICATION_CREDENTIALS = env.GOOGLE_APPLICATION_CREDENTIALS;
  }
  if (extensions) out[DUCKDB_EXTENSIONS_ENV] = extensions;
  // A folder index has no credential to narrow; a bucket's own credential can write.
  return { env: out, ownCredential: storage === undefined && !folder };
}

/** `[search.sql.storage]`, the sql workers' static read-only credential, as `openStore` takes it
 * at the index's location, and with none of the server's own keys from its environment. Undefined
 * without one, for delegated credentials (`impersonate_service_account`, `role`), or for an index
 * that is not on a LanceDB bucket. */
export function sqlCredentialAccess(
  config: ServerConfig,
  deployment: string,
  env: Env,
): { url: string; options: ReturnType<typeof revealedAccess> & { env: Env } } | undefined {
  const storage = config.search.sql.storage;
  if (config.search.backend !== "lance" || storage === undefined || isDelegatedStorage(storage)) {
    return undefined;
  }
  const url = config.search.lance.uri ?? under(config.store.url, SEARCH_PREFIX, deployment);
  if (schemeOf(url) === "file") return undefined;
  const { credentials: _own, ...access } = revealedAccess(config);
  return {
    url,
    options: { ...access, credentials: revealBucketCredentials(storage), env: withoutKeys(env) },
  };
}

/** What `probeSqlCredential` found: `[search.sql.storage]` was refused a write where the index
 * lives (`read-only`), was let write (`writes`), or the probe could not tell (`unknown`, with
 * why). */
export type SqlCredentialProbe =
  | { result: "read-only" }
  | { result: "writes" }
  | { result: "unknown"; error: string };

/** Where the probe tries to write: the index's root, and a path shaped like a Lance table's
 * data, so a credential let write `*.lance/*` alone is caught too. Fixed names, so a credential
 * that may put but not delete leaves these two behind however often a refused server restarts. */
const SQL_PROBE_KEYS = [".seshi-sql-probe", ".seshi-sql-probe-table/probe.lance/data/probe"];

/** Try to write, with `[search.sql.storage]` alone, where the LanceDB index lives, and delete
 * what was written: what `seshi doctor` reports and `seshi serve` refuses `members` on. Refused
 * every write, it must still list the index: a wrong or expired key is refused writes too.
 * Undefined with no credential to probe (none set, or a folder index). `store` stands in for the
 * index's location in tests. */
export async function probeSqlCredential(
  config: ServerConfig,
  deployment: string,
  env: Env,
  store?: Store,
  delegation: SqlDelegationOptions = {},
): Promise<SqlCredentialProbe | undefined> {
  const storage = config.search.sql.storage;
  if (config.search.backend !== "lance" || storage === undefined) return undefined;
  const url = config.search.lance.uri ?? under(config.store.url, SEARCH_PREFIX, deployment);
  if (schemeOf(url) === "file") return undefined;
  const why = (err: unknown) => (err instanceof Error ? err.message : String(err));
  let target: Store;
  if (store) {
    target = store;
  } else {
    const mismatch = sqlStorageMismatch(url, storage);
    if (mismatch) return { result: "unknown", error: `search.sql.storage: ${mismatch}` };
    const fetch = delegation.fetch ? { fetch: delegation.fetch } : {};
    try {
      const delegated = delegatedStorage(config, url, storage, env, delegation);
      if (delegated) {
        const { credentials: _own, ...access } = revealedAccess(config);
        const credentials =
          delegated.kind === "gcs" ? { token: delegated.token } : await delegated.credentials();
        target = openStore(url, { ...access, credentials, env: withoutKeys(env), ...fetch }).store;
      } else {
        // Static keys: defined here, since the index is in a bucket and storage is set.
        const fixed = sqlCredentialAccess(config, deployment, env);
        if (fixed === undefined) return undefined;
        target = openStore(fixed.url, { ...fixed.options, ...fetch }).store;
      }
    } catch (err) {
      return { result: "unknown", error: why(err) };
    }
  }
  for (const key of SQL_PROBE_KEYS) {
    try {
      await target.put(key, new TextEncoder().encode("seshi: may the sql workers write here?\n"));
    } catch (err) {
      if (err instanceof AccessDenied) continue;
      return { result: "unknown", error: why(err) };
    }
    await target.delete(key).catch(() => undefined);
    return { result: "writes" };
  }
  try {
    await target.list("", { limit: 1 });
  } catch (err) {
    return {
      result: "unknown",
      error: `it was refused a write, but could not list the index either (a wrong or expired key?): ${why(err)}`,
    };
  }
  return { result: "read-only" };
}

/** `env` without the keys the store and LanceDB read from it, so a read-only credential is not
 * topped up with the server's own (a session token beside another key, say). Endpoints and
 * regions stay. */
function withoutKeys(env: Env): Env {
  const keys =
    /^(AWS|S3|R2)_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)$|^AZURE_STORAGE_(KEY|SAS_TOKEN|CONNECTION_STRING)$|^AZURE_(FEDERATED_TOKEN_FILE|CLIENT_ID|TENANT_ID|CLIENT_SECRET)$|^GOOGLE_(APPLICATION_CREDENTIALS|SERVICE_ACCOUNT.*)$/;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !keys.test(name)));
}
