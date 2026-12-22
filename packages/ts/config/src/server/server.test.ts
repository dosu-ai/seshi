import { describe, expect, it } from "vitest";
import { Secret } from "../secret";
import {
  DEFAULT_DECISION_MAX_TOKENS,
  DEFAULT_MAX_INPUT_CHARS,
  DEFAULT_REDACTOR_MAX_TOKENS,
  DEFAULT_REVIEW_MODEL,
  DEFAULT_REVIEW_TIMEOUT_MS,
  filterFor,
  maxInputCharsOf,
  OPENROUTER_PART_CHARS,
  parseListen,
  type ReviewPolicy,
  resolveSteps,
  type ServerConfig,
  serverConfigSchema,
  signingKeyId,
  visibilityFor,
} from "./index";

const parse = (tree: Record<string, unknown>) =>
  serverConfigSchema.safeParse({ store: { url: "s3://seshi/prod" }, ...tree });

const messages = (tree: Record<string, unknown>) => {
  const result = parse(tree);
  if (result.success) throw new Error("expected issues");
  return result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

const ok = (tree: Record<string, unknown>): ServerConfig => {
  const result = parse(tree);
  if (!result.success) throw new Error(JSON.stringify(result.error.issues));
  return result.data;
};

describe("capture.rebuilds", () => {
  it("is automatic unless set to manual, and takes nothing else", () => {
    expect(ok({}).capture.rebuilds).toBe("automatic");
    expect(ok({ capture: { rebuilds: "manual" } }).capture.rebuilds).toBe("manual");
    expect(ok({ capture: { rebuilds: "automatic" } }).capture.rebuilds).toBe("automatic");
    expect(messages({ capture: { rebuilds: "never" } })[0]).toMatch(/^capture\.rebuilds: /);
    expect(parse({ capture: { rebuilds: true } }).success).toBe(false);
  });
});

describe("search.ready_wait", () => {
  it("waits 30 seconds by default, takes 0 to refuse at once, and refuses more than a minute", () => {
    const wait = (ready_wait?: string) => parse({ search: { ready_wait } });
    expect(wait().data?.search.ready_wait).toBe(30_000);
    expect(wait("0s").data?.search.ready_wait).toBe(0);
    expect(wait("1m").data?.search.ready_wait).toBe(60_000);
    expect(wait("90s").success).toBe(false);
  });
});

describe("search.sql", () => {
  it("has the limits docs/search.md gives by default", () => {
    expect(ok({}).search.sql).toEqual({
      timeout: 15_000,
      memory: 1024 ** 3,
      queries_per_worker: 1,
      max_rows: 1000,
      threads: 2,
      per_caller: 2,
      callers: {},
      members: false,
    });
    expect(
      ok({ search: { sql: { workers: 4, timeout: "30s", memory: "256MiB" } } }).search.sql,
    ).toMatchObject({ workers: 4, timeout: 30_000, memory: 256 * 1024 ** 2 });
  });

  it("takes a per-caller allowance, and its own for named callers, from 1 to 64", () => {
    expect(
      ok({ search: { sql: { per_caller: 3, callers: { "svc:dashboards": 8 } } } }).search.sql,
    ).toMatchObject({ per_caller: 3, callers: { "svc:dashboards": 8 } });
    expect(parse({ search: { sql: { per_caller: 0 } } }).success).toBe(false);
    expect(parse({ search: { sql: { per_caller: 65 } } }).success).toBe(false);
    expect(parse({ search: { sql: { callers: { "svc:dashboards": 0 } } } }).success).toBe(false);
    expect(parse({ search: { sql: { callers: { "": 4 } } } }).success).toBe(false);
  });

  it("refuses members = true on a SQLite index, which is not for production use with members", () => {
    expect(messages({ search: { sql: { members: true } } })).toEqual([
      'search.sql.members: needs backend = "lance": sql on a SQLite index has no wall below its statement check and is not for production use with members (docs/search.md)',
    ]);
    const reader = { access_key_id: "reader", secret_access_key: "reader-secret" };
    expect(
      ok({ search: { backend: "lance", sql: { members: true, storage: reader } } }).search.sql
        .members,
    ).toBe(true);
  });

  it("refuses members = true without a read-only credential, or on a folder index (gate 4)", () => {
    expect(messages({ search: { backend: "lance", sql: { members: true } } })).toEqual([
      "search.sql.members: needs [search.sql.storage], a read-only credential for the index: without one the sql workers hold the index's own, which can write (docs/search.md)",
    ]);
    const folder =
      "search.sql.members: needs the LanceDB index in a bucket: a folder has no credential to narrow, and the sql workers would read and write it with the server's own file access (docs/search.md)";
    expect(
      messages({
        store: { url: "file:///srv/seshi" },
        search: { backend: "lance", sql: { members: true } },
      }),
    ).toEqual([folder]);
    expect(
      messages({
        search: { backend: "lance", lance: { uri: "/srv/index" }, sql: { members: true } },
      }),
    ).toEqual([folder]);
    // Admins' and service tokens' sql keeps working without one, with doctor's warning.
    expect(ok({ store: { url: "file:///srv/seshi" }, search: { backend: "lance" } })).toBeDefined();
  });

  it("takes a read-only storage credential and DuckDB's threads for a LanceDB index only", () => {
    const lance = ok({
      store: { url: "gs://acme/seshi" },
      search: {
        backend: "lance",
        sql: { threads: 4, storage: { service_account_key: "{}" } },
      },
    }).search.sql;
    expect(lance.threads).toBe(4);
    expect(lance.storage?.service_account_key?.reveal()).toBe("{}");
    expect(ok({}).search.sql.threads).toBe(2);
    expect(messages({ search: { sql: { storage: { sas_token: "sv=1" } } } })).toEqual([
      'search.sql.storage: is for backend = "lance": sql on SQLite reads the index file on this disk',
    ]);
    expect(
      messages({ search: { backend: "lance", sql: { storage: { access_key_id: "a" } } } }),
    ).toEqual(["search.sql.storage: access_key_id and secret_access_key go together"]);
    expect(
      messages({
        store: { url: "s3://acme/seshi" },
        search: {
          backend: "lance",
          sql: {
            storage: { impersonate_service_account: "sql-ro@my-proj.iam.gserviceaccount.com" },
          },
        },
      }),
    ).toEqual([expect.stringContaining("impersonate_service_account")]);
    expect(
      messages({
        store: { url: "s3://acme/seshi" },
        search: { backend: "lance", sql: { storage: { role: { arn: "not-an-arn" } } } },
      }),
    ).toEqual([expect.stringContaining("an AWS IAM role ARN")]);
    const gcpImpersonated = ok({
      store: { url: "gs://acme/seshi" },
      search: {
        backend: "lance",
        sql: {
          members: true,
          storage: { impersonate_service_account: "sql-ro@my-proj.iam.gserviceaccount.com" },
        },
      },
    }).search.sql;
    expect(gcpImpersonated.storage?.impersonate_service_account).toBe(
      "sql-ro@my-proj.iam.gserviceaccount.com",
    );
    const awsRole = ok({
      search: {
        backend: "lance",
        sql: {
          members: true,
          storage: {
            role: {
              arn: "arn:aws:iam::123456789012:role/seshi-sql",
              external_id: "ext-1",
              session_name: "adx-sql",
            },
          },
        },
      },
    }).search.sql;
    expect(awsRole.storage?.role?.arn).toBe("arn:aws:iam::123456789012:role/seshi-sql");
    expect(awsRole.storage?.role?.external_id?.reveal()).toBe("ext-1");
    expect(awsRole.storage?.role?.session_name).toBe("adx-sql");
    expect(
      messages({
        store: { url: "gs://acme/seshi" },
        search: {
          backend: "lance",
          sql: {
            storage: {
              impersonate_service_account: "sql-ro@my-proj.iam.gserviceaccount.com",
              service_account_key: "{}",
            },
          },
        },
      }),
    ).toEqual([expect.stringContaining("search.sql.storage: give one kind of credential")]);
    expect(
      messages({
        search: {
          backend: "lance",
          sql: {
            storage: {
              role: { arn: "arn:aws:iam::123456789012:role/seshi-sql" },
              access_key_id: "a",
              secret_access_key: "b",
            },
          },
        },
      }),
    ).toEqual([expect.stringContaining("search.sql.storage: give one kind of credential")]);
  });

  it("refuses limits it cannot keep", () => {
    expect(messages({ search: { sql: { max_rows: 5000, timeout: "100ms", workers: 0 } } })).toEqual(
      [
        "search.sql.workers: Too small: expected number to be >=1",
        "search.sql.timeout: must be at least 1s",
        "search.sql.max_rows: Too big: expected number to be <=1000",
      ],
    );
  });
});

describe("parseListen", () => {
  it("reads host:port, :port and port", () => {
    expect(parseListen(":7200")).toEqual({ hostname: "0.0.0.0", port: 7200 });
    expect(parseListen("7200")).toEqual({ hostname: "0.0.0.0", port: 7200 });
    expect(parseListen("127.0.0.1:0")).toEqual({ hostname: "127.0.0.1", port: 0 });
    expect(parseListen("localhost:80")).toEqual({ hostname: "localhost", port: 80 });
    expect(parseListen("[::1]:8080")).toEqual({ hostname: "::1", port: 8080 });
  });

  it("refuses the rest", () => {
    for (const text of ["", ":", "host", ":65536", "a b:1", "::1:80", "http://x:1"]) {
      expect(parseListen(text)).toBeUndefined();
    }
    expect(messages({ server: { listen: "nope" } })[0]).toContain("server.listen");
  });
});

describe("store", () => {
  it("takes s3, r2, az, gs and file URLs", () => {
    for (const url of [
      "s3://b",
      "s3://b/p/q",
      "r2://b/p",
      "az://c/p",
      "gs://b/p",
      "file:///data",
      "/data",
    ]) {
      expect(serverConfigSchema.safeParse({ store: { url } }).success).toBe(true);
    }
    for (const url of ["http://b", "s3://", "gs://", "ftp://b", "data"]) {
      expect(serverConfigSchema.safeParse({ store: { url } }).success).toBe(false);
    }
  });

  it("takes credentials as secrets", () => {
    const config = ok({
      store: {
        url: "r2://b/p",
        account_id: "acct",
        credentials: { access_key_id: { env: "R2_ID" }, secret_access_key: { file: "/run/k" } },
      },
    });
    expect(config.store.credentials?.access_key_id).toBeInstanceOf(Secret);
    expect(config.store.credentials?.secret_access_key?.ref).toEqual({
      kind: "file",
      path: "/run/k",
    });
  });

  it("takes an Azure account key or SAS token for az://, with the account name", () => {
    const keyed = ok({
      store: {
        url: "az://sessions/prod",
        account_name: "acct",
        credentials: { account_key: { env: "AZURE_KEY" } },
      },
    });
    expect(keyed.store.account_name).toBe("acct");
    expect(keyed.store.credentials?.account_key).toBeInstanceOf(Secret);
    expect(ok({ store: { url: "az://c", credentials: { sas_token: "sv=1&sig=x" } } })).toBeTruthy();
    expect(ok({ store: { url: "az://c" } }).store.credentials).toBeUndefined();
  });

  it("takes a service account key for gs://, or none for Application Default Credentials", () => {
    const keyed = ok({
      store: {
        url: "gs://sessions/prod",
        credentials: { service_account_key: { file: "/k.json" } },
      },
    });
    expect(keyed.store.credentials?.service_account_key).toBeInstanceOf(Secret);
    expect(ok({ store: { url: "gs://b" } }).store.credentials).toBeUndefined();
    expect(messages({ store: { url: "gs://b", credentials: { account_key: "k" } } })).toEqual([
      "store.credentials: a gs:// bucket takes service_account_key, not account_key or sas_token",
    ]);
    expect(
      messages({ store: { url: "s3://b", credentials: { service_account_key: "{}" } } }),
    ).toEqual([
      "store.credentials: an s3:// or r2:// bucket takes access_key_id and secret_access_key, not service_account_key",
    ]);
    expect(
      messages({
        store: { url: "gs://b", credentials: { service_account_key: "{}", access_key_id: "a" } },
      })[0],
    ).toContain("give one kind of key");
  });

  it("refuses mixed keys, half an S3 key, and keys for the other kind of bucket", () => {
    expect(
      messages({ store: { url: "az://c", credentials: { account_key: "k", sas_token: "s" } } }),
    ).toEqual([
      "store.credentials: give one kind of key: access_key_id and secret_access_key (s3://, r2://), account_key or sas_token (az://), service_account_key (gs://)",
    ]);
    expect(messages({ store: { url: "s3://b", credentials: { access_key_id: "a" } } })).toEqual([
      "store.credentials: access_key_id and secret_access_key go together",
    ]);
    expect(
      messages({
        store: { url: "az://c", credentials: { access_key_id: "a", secret_access_key: "s" } },
      }),
    ).toEqual([
      "store.credentials: an az:// bucket takes account_key or sas_token, not access_key_id",
    ]);
    expect(messages({ store: { url: "r2://b", credentials: { sas_token: "s" } } })[0]).toContain(
      "an s3:// or r2:// bucket takes access_key_id",
    );
  });
});

describe("auth", () => {
  it("takes the IdP settings, admins, aliases and session keys", () => {
    const config = ok({
      auth: {
        org_key: { enabled: false },
        oidc: {
          issuer: "https://acme.okta.com",
          client_id: "0oa1",
          audience: "seshi-prod",
          owner_claim: "email",
          admin_group: "seshi-admins",
        },
        admins: ["ops@acme.com"],
        owner_aliases: { "alice-old": "alice@acme.com" },
        session_keys: { k1: "x".repeat(32), k2: { env: "K2" } },
        session_key_id: "k2",
      },
    });
    expect(config.auth.oidc?.owner_claim).toBe("email");
    expect(signingKeyId(config)).toBe("k2");
  });

  it("checks session_key_id against session_keys", () => {
    expect(messages({ auth: { session_keys: { k1: "x" }, session_key_id: "k9" } })).toEqual([
      "auth.session_key_id: names no key in auth.session_keys (k1)",
    ]);
    expect(messages({ auth: { session_keys: { a: "x", b: "y" } } })).toEqual([
      "auth.session_key_id: required when auth.session_keys holds more than one key: which one signs",
    ]);
    expect(signingKeyId(ok({ auth: { session_keys: { only: "x" } } }))).toBe("only");
    expect(signingKeyId(ok({}))).toBeUndefined();
  });

  it("needs a session key to sign with when an IdP is set (X5.9)", () => {
    expect(
      messages({ auth: { oidc: { issuer: "https://acme.okta.com", client_id: "x" } } }),
    ).toEqual(["auth.session_keys: auth.oidc needs a key here to sign session tokens (X5.9)"]);
  });

  it("needs Google's Workspace domains, one sign-in, and a session key with GitHub", () => {
    const keys = { session_keys: { k1: "x".repeat(32) } };
    expect(
      messages({
        auth: { ...keys, oidc: { issuer: "https://accounts.google.com", client_id: "x" } },
      }),
    ).toEqual([
      "auth.oidc.hosted_domains: required with Google's issuer: the Workspace domains whose accounts may sign in; without it any Google account could",
    ]);
    const github = { client_id: "x", orgs: ["acme"] };
    expect(messages({ auth: { github } })).toEqual([
      "auth.session_keys: auth.github needs a key here to sign session tokens (X5.9)",
    ]);
    expect(
      messages({
        auth: { ...keys, github, oidc: { issuer: "https://acme.okta.com", client_id: "x" } },
      }),
    ).toEqual(["auth.github: set auth.oidc or auth.github, not both: one sign-in per server"]);
    expect(messages({ auth: { ...keys, github: { client_id: "x", orgs: [] } } })[0]).toContain(
      "auth.github.orgs",
    );
    expect(
      messages({ auth: { ...keys, github: { ...github, url: "http://github.acme.internal" } } })[0],
    ).toContain("https://");
    expect(
      ok({ auth: { ...keys, github: { ...github, url: "http://127.0.0.1:7301" } } }).auth.github
        ?.url,
    ).toBe("http://127.0.0.1:7301");
    expect(ok({ auth: { ...keys, github } }).auth.github).toMatchObject({
      owner: "login",
      url: "https://github.com",
    });
  });

  it("no longer takes the shared HS256 secret (X5.2)", () => {
    expect(messages({ auth: { legacy_token_secret: "x".repeat(32) } })[0]).toContain(
      "legacy_token_secret",
    );
  });

  it("gives each source's visibility, then default_visibility (X5.10)", () => {
    const config = ok({
      default_visibility: "owner",
      sources: [
        { id: "console", type: "otlp", visibility: "org" },
        { id: "dd", type: "otlp" },
      ],
    });
    expect(visibilityFor(config, "console")).toBe("org");
    expect(visibilityFor(config, "dd")).toBe("owner");
    expect(visibilityFor(config, "upload")).toBe("owner");
  });

  it("wants an https issuer URL", () => {
    expect(messages({ auth: { oidc: { issuer: "acme", client_id: "x" } } })[0]).toContain(
      "auth.oidc.issuer",
    );
  });
});

describe("sources", () => {
  const datadog = {
    id: "datadog-prod",
    type: "datadog",
    api_key: { env: "DD" },
    app_key: { env: "DDA" },
  };

  it("are told apart by type, with their defaults", () => {
    const config = ok({
      sources: [
        { id: "console", type: "otlp", visibility: "owner" },
        datadog,
        { id: "evals", type: "s3", url: "s3://evals/out", include: ["**/*.json"], format: "atif" },
      ],
    });
    expect(config.sources.map((s) => s.type)).toEqual(["otlp", "datadog", "s3"]);
    expect(config.sources[0]).toMatchObject({ quiet_period: 600_000, enabled: true });
    expect(config.sources[1]).toMatchObject({
      site: "datadoghq.com",
      interval: 300_000,
      overlap: 600_000,
      lag: 120_000,
      backfill: 7 * 86_400_000,
      tags: [],
      page_size: 500,
      quiet_period: 600_000,
    });
    expect(config.sources[2]).toMatchObject({ ordered_keys: false, format: "atif" });
  });

  it("read Devin Cloud without downloading full output unless asked", () => {
    const devin = { id: "devin-pat", type: "devin-cloud", token: { env: "DT" }, org_id: "org-1" };
    expect(ok({ sources: [devin] }).sources[0]).toMatchObject({
      max_sessions: 20,
      full_output: false,
    });
    expect(ok({ sources: [{ ...devin, full_output: true }] }).sources[0]).toMatchObject({
      full_output: true,
    });
  });

  it("take Datadog tags as key:value, a bare site, an http(s) API URL and a page size", () => {
    expect(
      ok({
        sources: [
          { ...datadog, tags: ["env:prod", "team:ai:core"], api_url: "http://127.0.0.1:1" },
        ],
      }).sources[0],
    ).toMatchObject({ tags: ["env:prod", "team:ai:core"], api_url: "http://127.0.0.1:1" });
    expect(messages({ sources: [{ ...datadog, tags: ["prod"] }] })[0]).toContain("key:value");
    expect(messages({ sources: [{ ...datadog, tags: ["env:"] }] })[0]).toContain("key:value");
    expect(messages({ sources: [{ ...datadog, site: "https://app.datadoghq.com" }] })[0]).toContain(
      "sources.0.site",
    );
    expect(messages({ sources: [{ ...datadog, api_url: "ftp://x" }] })[0]).toContain(
      "sources.0.api_url",
    );
    expect(messages({ sources: [{ ...datadog, page_size: 5001 }] })[0]).toContain(
      "sources.0.page_size",
    );
  });

  it("want an id of their own, used once, and never 'upload'", () => {
    expect(messages({ sources: [{ ...datadog }, { ...datadog }] })).toEqual([
      "sources.1.id: id 'datadog-prod' is used twice",
    ]);
    expect(messages({ sources: [{ ...datadog, id: "upload" }] })[0]).toContain(
      "'upload' is the id uploads use",
    );
    expect(messages({ sources: [{ ...datadog, id: "Datadog Prod" }] })[0]).toContain(
      "sources.0.id",
    );
    // Its env form must not hold the `__` that separates env levels.
    for (const id of ["dd--prod", "dd-", "-dd", "x".repeat(64)]) {
      expect(messages({ sources: [{ ...datadog, id }] })[0]).toContain("sources.0.id");
    }
    expect(ok({ sources: [{ ...datadog, id: "dd-prod-2" }] }).sources[0]?.id).toBe("dd-prod-2");
  });

  it("refuse fields of another type", () => {
    expect(messages({ sources: [{ id: "o", type: "otlp", api_key: "x" }] })[0]).toContain(
      'Unrecognized key: "api_key"',
    );
  });

  it("refuse an S3 source that reads seshi's own bucket and prefix (F6.4)", () => {
    const own = (url: string, prefix?: string) =>
      messages({ sources: [{ id: "in", type: "s3", url, ...(prefix ? { prefix } : {}) }] });
    expect(own("s3://seshi/prod")[0]).toContain("reads seshi's own bucket");
    expect(own("s3://seshi/prod/inbox")[0]).toContain("reads seshi's own bucket");
    expect(own("s3://seshi", "prod")[0]).toContain("reads seshi's own bucket");
    expect(own("s3://seshi")[0]).toContain("reads seshi's own bucket");
    expect(
      ok({ sources: [{ id: "in", type: "s3", url: "s3://seshi/staging" }] }).sources,
    ).toHaveLength(1);
    expect(
      ok({ sources: [{ id: "in", type: "s3", url: "s3://seshi/production" }] }).sources,
    ).toHaveLength(1);
    expect(
      ok({ sources: [{ id: "in", type: "s3", url: "r2://seshi/prod" }] }).sources,
    ).toHaveLength(1);
  });
});

describe("filter", () => {
  it("is [filter] with each source's overrides", () => {
    const config = ok({
      filter: { min_chars: 500 },
      sources: [
        { id: "console", type: "otlp", filter: { require_user: false } },
        { id: "plain", type: "otlp" },
      ],
    });
    expect(filterFor(config, "console")).toEqual({
      enabled: true,
      min_chars: 500,
      require_user: false,
      require_reply: true,
    });
    expect(filterFor(config, "plain")).toEqual(config.filter);
    expect(filterFor(config, "upload")).toEqual(config.filter);
  });
});

describe("review", () => {
  const decision = { provider: "anthropic", model: "m", api_key: "sk-test" };

  it("takes policies with both steps", () => {
    const config = ok({
      review: {
        policies: [
          {
            id: "default",
            decision: { ...decision, api_key: { env: "ANTHROPIC_API_KEY" } },
            redactor: {
              provider: "openai-compatible",
              model: "local",
              base_url: "http://localhost:8000/v1",
              categories: [{ name: "pii", description: "personal data" }],
            },
          },
        ],
      },
    });
    expect(config.review.policies[0]).toMatchObject({
      on_failure: "drop",
      retries: 3,
      sources: [],
    });
  });

  it("checks ids, prompts and the sources a policy names", () => {
    expect(
      messages({
        review: {
          policies: [
            { id: "a", decision },
            { id: "a", decision, sources: ["nope", "upload"] },
          ],
        },
      }),
    ).toEqual([
      "review.policies.1.id: id 'a' is used twice",
      "review.policies.1.sources.0: no source with id 'nope' (or 'upload' for uploads)",
    ]);
    expect(
      messages({
        review: {
          policies: [{ id: "a", decision: { ...decision, prompt: "x", prompt_file: "/y" } }],
        },
      }),
    ).toEqual(["review.policies.0.decision: prompt or prompt_file, not both"]);
    expect(
      messages({
        review: {
          policies: [
            { id: "a", drop_when: ["Project Falcon"], decision: { ...decision, prompt: "x" } },
            { id: "b", drop_when: [" "], decision },
          ],
        },
      }),
    ).toEqual([
      "review.policies.0.drop_when: drop_when or a decision prompt, not both: the prompt replaces what seshi builds from drop_when",
      "review.policies.1.drop_when.0: not blank",
    ]);
  });

  it("defaults both steps to Claude Haiku 5.5 on the Anthropic API (F3.5)", () => {
    const config = ok({ review: { policies: [{ id: "p", decision: { api_key: "sk-test" } }] } });
    const policy = config.review.policies[0] as ReviewPolicy;
    expect(maxInputCharsOf(policy)).toBe(DEFAULT_MAX_INPUT_CHARS);
    const { decision: d, redactor: r } = resolveSteps(policy);
    expect(d).toMatchObject({
      provider: "anthropic",
      model: DEFAULT_REVIEW_MODEL,
      base_url: "https://api.anthropic.com",
      max_tokens: DEFAULT_DECISION_MAX_TOKENS,
      timeout_ms: DEFAULT_REVIEW_TIMEOUT_MS,
    });
    expect(d.api_key?.reveal()).toBe("sk-test");
    // The redactor inherits the decision step's provider, model, key and endpoint.
    expect(r).toMatchObject({
      provider: "anthropic",
      model: DEFAULT_REVIEW_MODEL,
      base_url: "https://api.anthropic.com",
      max_tokens: DEFAULT_REDACTOR_MAX_TOKENS,
    });
    expect(r.api_key?.reveal()).toBe("sk-test");
  });

  it("does not hand the decision step's key to a redactor on another provider", () => {
    const config = ok({
      review: {
        policies: [
          {
            id: "p",
            decision: { api_key: "sk-test", effort: "low", timeout: "10s" },
            redactor: { provider: "openai-compatible", model: "llama", base_url: "http://gpu/v1" },
          },
        ],
      },
    });
    const { decision: d, redactor: r } = resolveSteps(config.review.policies[0] as ReviewPolicy);
    expect(d).toMatchObject({ effort: "low", timeout_ms: 10_000 });
    expect(r).toMatchObject({
      provider: "openai-compatible",
      model: "llama",
      base_url: "http://gpu/v1",
      api_key: undefined,
      effort: undefined,
      timeout_ms: DEFAULT_REVIEW_TIMEOUT_MS,
    });
  });

  it("does not hand the decision step's key to a redactor with an endpoint of its own", () => {
    // Same provider, another endpoint: the key stays with the decision step.
    expect(
      messages({
        review: {
          policies: [{ id: "p", decision, redactor: { base_url: "https://proxy.example" } }],
        },
      }),
    ).toEqual([
      "review.policies.0.redactor: anthropic needs an api_key (review is off until a provider key is given)",
    ]);
    const config = ok({
      review: {
        policies: [
          {
            id: "p",
            decision: { provider: "openai-compatible", model: "m", api_key: "sk-gw" },
            redactor: { base_url: "http://gpu.internal/v1" },
          },
          // Naming the decision step's own endpoint again is the same endpoint.
          { id: "q", decision, redactor: { base_url: "https://api.anthropic.com" } },
        ],
      },
    });
    const [p, q] = config.review.policies as [ReviewPolicy, ReviewPolicy];
    const local = resolveSteps(p).redactor;
    expect(local).toMatchObject({ provider: "openai-compatible", model: "m" });
    expect(local.base_url).toBe("http://gpu.internal/v1");
    expect(local.api_key).toBeUndefined();
    expect(resolveSteps(q).redactor.api_key?.reveal()).toBe(decision.api_key);
  });

  it("takes typesafe as a decision model, with its own defaults", () => {
    const config = ok({
      review: {
        policies: [
          {
            id: "jev",
            decision: { provider: "typesafe", api_key: "ts-key" },
            redactor: { provider: "anthropic", api_key: "sk-ant" },
          },
          {
            id: "long",
            decision: {
              provider: "typesafe",
              api_key: "ts-key",
              long_context: true,
              thresholds: { redact: 0.3 },
            },
            redactor: { provider: "anthropic", api_key: "sk-ant" },
          },
        ],
      },
    });
    const [jev, long] = config.review.policies as [ReviewPolicy, ReviewPolicy];
    const { decision: d, redactor: r } = resolveSteps(jev);
    expect(d).toMatchObject({
      provider: "typesafe",
      model: "jev-latest",
      base_url: "https://api.typesafe.ai",
      timeout_ms: 10_000,
      long_context: false,
      thresholds: { drop: 0.85, redact: 0.5 },
    });
    expect(r).toMatchObject({ provider: "anthropic", model: DEFAULT_REVIEW_MODEL });
    expect(r.api_key?.reveal()).toBe("sk-ant");
    expect(maxInputCharsOf(jev)).toBe(40_000);
    expect(resolveSteps(long).decision).toMatchObject({
      timeout_ms: 30_000,
      long_context: true,
      thresholds: { drop: 0.85, redact: 0.3 },
    });
    expect(maxInputCharsOf(long)).toBe(DEFAULT_MAX_INPUT_CHARS);
    // An LLM decision step has no thresholds or long context.
    const llm = ok({ review: { policies: [{ id: "p", decision }] } }).review
      .policies[0] as ReviewPolicy;
    expect(resolveSteps(llm).decision.thresholds).toBeUndefined();
    expect(resolveSteps(llm).decision.long_context).toBeUndefined();
  });

  it("takes openai-decisions as a decision model, with its own defaults", () => {
    const luna = { provider: "openai-decisions", api_key: "sk-openai" };
    const config = ok({
      review: {
        policies: [
          { id: "luna", decision: luna, redactor: { provider: "anthropic", api_key: "sk-ant" } },
        ],
      },
    });
    const { decision: d, redactor: r } = resolveSteps(config.review.policies[0] as ReviewPolicy);
    expect(d).toMatchObject({
      provider: "openai-decisions",
      model: "gpt-6-luna",
      base_url: "https://api.openai.com/v1",
      timeout_ms: 10_000,
      thresholds: { drop: 0.91, redact: 0.9 },
    });
    expect(d.long_context).toBeUndefined();
    // Lowering only drop below the default redact brings redact down with it.
    const lower = ok({
      review: {
        policies: [
          {
            id: "low",
            decision: { ...luna, thresholds: { drop: 0.8 } },
            redactor: { provider: "anthropic", api_key: "sk-ant" },
          },
        ],
      },
    });
    expect(resolveSteps(lower.review.policies[0] as ReviewPolicy).decision.thresholds).toEqual({
      drop: 0.8,
      redact: 0.8,
    });
    expect(r).toMatchObject({ provider: "anthropic", model: DEFAULT_REVIEW_MODEL });
    expect(maxInputCharsOf(config.review.policies[0] as ReviewPolicy)).toBe(
      DEFAULT_MAX_INPUT_CHARS,
    );
    expect(
      messages({
        review: {
          policies: [
            { id: "a", decision: luna },
            {
              id: "b",
              decision: { ...luna, long_context: true },
              redactor: { provider: "anthropic", api_key: "k" },
            },
            {
              id: "c",
              decision: { provider: "openai-decisions" },
              redactor: { provider: "anthropic", api_key: "k" },
            },
            {
              id: "d",
              decision: { provider: "anthropic", api_key: "k" },
              redactor: luna,
            },
          ],
        },
      }),
    ).toEqual([
      "review.policies.0.redactor: openai-decisions makes decisions only; name the redactor's provider",
      "review.policies.1.decision: long_context applies to typesafe only",
      "review.policies.2.decision: openai-decisions needs an api_key (review is off until a provider key is given)",
      "review.policies.3.redactor: openai-decisions makes decisions only; name the redactor's provider",
    ]);
  });

  it("takes gemini-decisions as a decision model, with its own defaults", () => {
    const gemini = { provider: "gemini-decisions", api_key: "gm-key" };
    const config = ok({
      review: {
        policies: [
          { id: "g", decision: gemini, redactor: { provider: "anthropic", api_key: "sk-ant" } },
        ],
      },
    });
    const { decision: d } = resolveSteps(config.review.policies[0] as ReviewPolicy);
    expect(d).toMatchObject({
      provider: "gemini-decisions",
      model: "gemini-decision-2",
      base_url: "https://generativelanguage.googleapis.com/v1beta",
      timeout_ms: 10_000,
      thresholds: { drop: 0.75, redact: 0.5 },
    });
    expect(d.long_context).toBeUndefined();
    expect(maxInputCharsOf(config.review.policies[0] as ReviewPolicy)).toBe(
      DEFAULT_MAX_INPUT_CHARS,
    );
    expect(
      messages({
        review: {
          policies: [
            { id: "a", decision: gemini },
            {
              id: "b",
              decision: { ...gemini, max_tokens: 10 },
              redactor: { provider: "anthropic", api_key: "k" },
            },
            {
              id: "c",
              decision: { provider: "gemini-decisions" },
              redactor: { provider: "anthropic", api_key: "k" },
            },
          ],
        },
      }),
    ).toEqual([
      "review.policies.0.redactor: gemini-decisions makes decisions only; name the redactor's provider",
      "review.policies.1.decision: gemini-decisions writes no text, so max_tokens does not apply",
      "review.policies.2.decision: gemini-decisions needs an api_key (review is off until a provider key is given)",
    ]);
  });

  it("takes openrouter-decisions as a decision model, with its own defaults", () => {
    const raven = { provider: "openrouter-decisions", api_key: "or-key" };
    const config = ok({
      review: {
        policies: [
          { id: "r", decision: raven, redactor: { provider: "anthropic", api_key: "sk-ant" } },
        ],
      },
    });
    const policy = config.review.policies[0] as ReviewPolicy;
    expect(resolveSteps(policy).decision).toMatchObject({
      provider: "openrouter-decisions",
      model: "langchain/raven-1",
      base_url: "https://openrouter.ai/api/v1",
      timeout_ms: 10_000,
      thresholds: { drop: 0.7, redact: 0.5 },
    });
    expect(maxInputCharsOf(policy)).toBe(OPENROUTER_PART_CHARS);
    expect(maxInputCharsOf({ ...policy, max_input_chars: 50_000 })).toBe(50_000);
    // Only raven-1 was evaluated at 400k-character parts; another model gets the usual default.
    const other = { ...policy, decision: { ...policy.decision, model: "typesafe/jev-router" } };
    expect(maxInputCharsOf(other)).toBe(DEFAULT_MAX_INPUT_CHARS);
    expect(maxInputCharsOf({ ...other, max_input_chars: 30_000 })).toBe(30_000);
    expect(
      maxInputCharsOf({ ...policy, decision: { ...policy.decision, model: "langchain/raven-1" } }),
    ).toBe(OPENROUTER_PART_CHARS);
    expect(
      messages({
        review: {
          policies: [
            { id: "a", decision: raven },
            {
              id: "b",
              decision: { provider: "openrouter-decisions" },
              redactor: { provider: "anthropic", api_key: "k" },
            },
          ],
        },
      }),
    ).toEqual([
      "review.policies.0.redactor: openrouter-decisions makes decisions only; name the redactor's provider",
      "review.policies.1.decision: openrouter-decisions needs an api_key (review is off until a provider key is given)",
    ]);
  });

  it("refuses typesafe as a redactor, and decision-model keys on an LLM", () => {
    const ts = { provider: "typesafe", api_key: "ts-key" };
    expect(
      messages({
        review: {
          policies: [
            { id: "a", decision: ts },
            {
              id: "b",
              decision: { provider: "typesafe" },
              redactor: { provider: "anthropic", api_key: "k" },
            },
            {
              id: "c",
              decision: { ...ts, max_tokens: 10 },
              redactor: { provider: "anthropic", api_key: "k" },
            },
            { id: "d", decision: { ...decision, thresholds: { drop: 0.8 } } },
            { id: "e", decision: { ...decision, long_context: false } },
            {
              id: "f",
              decision: { ...ts, thresholds: { redact: 0 } },
              redactor: { provider: "anthropic", api_key: "k" },
            },
            {
              id: "g",
              decision: { ...ts, thresholds: { redact: 0.95 } },
              redactor: { provider: "anthropic", api_key: "k" },
            },
            {
              id: "h",
              max_input_chars: 100_000,
              decision: { ...ts, long_context: false },
              redactor: { provider: "anthropic", api_key: "k" },
            },
            {
              id: "i",
              decision: { ...ts, max_input_tokens: 50_000 },
              redactor: { provider: "anthropic", api_key: "k" },
            },
          ],
        },
      }),
    ).toEqual([
      "review.policies.0.redactor: typesafe makes decisions only; name the redactor's provider",
      "review.policies.1.decision: typesafe needs an api_key (review is off until a provider key is given)",
      "review.policies.2.decision: typesafe writes no text, so max_tokens does not apply",
      "review.policies.3.decision: thresholds apply to decision models only (typesafe, openai-decisions, gemini-decisions, openrouter-decisions): an LLM answers with its own label",
      "review.policies.4.decision: long_context applies to typesafe only",
      "review.policies.5.decision.thresholds.redact: Too small: expected number to be >0",
      "review.policies.6.decision: thresholds.redact (0.95) is above thresholds.drop (0.85): a likely drop would be allowed",
      "review.policies.7.max_input_chars: typesafe without long_context reads at most 40000 characters a call: lower max_input_chars, or set long_context = true",
      "review.policies.8.decision: max_input_tokens applies to anthropic only: seshi counts tokens with Anthropic's API",
    ]);
  });

  it("refuses a policy that could not send, or would be refused on every call (F3.5)", () => {
    expect(messages({ review: { policies: [{ id: "p" }] } })).toEqual([
      "review.policies.0.decision: anthropic needs an api_key (review is off until a provider key is given)",
    ]);
    expect(
      messages({
        review: {
          policies: [
            { id: "a", decision: { provider: "openai-compatible", model: "m" } },
            { id: "b", decision: { provider: "openai-compatible", base_url: "http://x/v1" } },
            { id: "c", decision: { provider: "bedrock", model: "m" } },
            {
              id: "d",
              decision: { api_key: "k" },
              redactor: { provider: "openai-compatible", base_url: "http://x/v1", effort: "low" },
            },
          ],
        },
      }),
    ).toEqual([
      "review.policies.0.decision: openai-compatible needs an api_key, or a base_url for a server that takes none",
      "review.policies.1.decision: openai-compatible needs a model",
      "review.policies.2.decision: provider bedrock is not built yet (F3.5): use anthropic, or reach it through an openai-compatible gateway",
      "review.policies.3.redactor: openai-compatible needs a model",
    ]);
    // A local server without a key is fine.
    ok({
      review: {
        policies: [
          {
            id: "p",
            decision: { provider: "openai-compatible", model: "m", base_url: "http://x/v1" },
          },
        ],
      },
    });
  });

  it("checks categories", () => {
    expect(
      messages({
        review: {
          policies: [
            {
              id: "p",
              decision,
              redactor: {
                categories: [
                  { name: "pii", description: "a" },
                  { name: "pii", description: "b" },
                  { name: "Bad Name", description: "c" },
                ],
              },
            },
          ],
        },
      }),
    ).toEqual([
      "review.policies.0.redactor.categories.2.name: lower-case letters and digits, joined by - or _",
      "review.policies.0.redactor.categories.1.name: category 'pii' is named twice",
    ]);
  });
});
