import { describe, expect, it } from "vitest";
import {
  AwsCredentialsError,
  containerCredentials,
  describeAwsCredentialSource,
  envAwsCredentials,
  instanceCredentials,
  isAwsEndpoint,
  roleCredentials,
} from "./aws-credentials";
import { StoreError } from "./store";

const NOW = new Date("2026-11-26T12:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const MINUTE = 60 * 1000;

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
}

function recorder(respond: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const request = {
      method: init?.method ?? "GET",
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    seen.push(request);
    return respond(request);
  };
  return { seen, fetch };
}

const keys = (id: string, expiration: string) =>
  new Response(
    JSON.stringify({
      AccessKeyId: id,
      SecretAccessKey: `secret-${id}`,
      Token: `token-${id}`,
      Expiration: expiration,
      RoleArn: "arn:aws:iam::123456789012:role/seshi",
    }),
  );

/** A clock the test moves. */
function clock() {
  let now = NOW.getTime();
  return { now: () => new Date(now), advance: (ms: number) => (now += ms) };
}

describe("an ECS task's credentials", () => {
  const ecs = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task-1" };

  it("are asked of ECS's agent at the relative URI, and kept until five minutes before they expire", async () => {
    const time = clock();
    let n = 0;
    const { seen, fetch } = recorder(() => keys(`ASIA${++n}`, at(60 * MINUTE)));
    const source = containerCredentials(ecs, { fetch, now: time.now });
    expect(await source?.()).toEqual({
      accessKeyId: "ASIA1",
      secretAccessKey: "secret-ASIA1",
      sessionToken: "token-ASIA1",
    });
    expect(seen).toEqual([
      { method: "GET", url: "http://169.254.170.2/v2/credentials/task-1", headers: {} },
    ]);

    time.advance(54 * MINUTE);
    expect((await source?.())?.accessKeyId).toBe("ASIA1");
    expect(seen).toHaveLength(1);

    time.advance(1 * MINUTE + 1);
    expect((await source?.())?.accessKeyId).toBe("ASIA2");
    expect(seen).toHaveLength(2);
  });

  it("are kept for half their life when they come with less than ten minutes left", async () => {
    const time = clock();
    let n = 0;
    const { seen, fetch } = recorder(() => keys(`ASIA${++n}`, at(4 * MINUTE)));
    const source = containerCredentials(ecs, { fetch, now: time.now });
    await source?.();
    time.advance(2 * MINUTE - 1);
    expect((await source?.())?.accessKeyId).toBe("ASIA1");
    time.advance(2);
    expect((await source?.())?.accessKeyId).toBe("ASIA2");
    expect(seen).toHaveLength(2);
  });

  it("are fetched once for callers that ask at the same time", async () => {
    const { seen, fetch } = recorder(() => keys("ASIA1", at(60 * MINUTE)));
    const source = containerCredentials(ecs, { fetch, now: () => NOW });
    const all = await Promise.all([source?.(), source?.(), source?.()]);
    expect(all.map((c) => c?.accessKeyId)).toEqual(["ASIA1", "ASIA1", "ASIA1"]);
    expect(seen).toHaveLength(1);
  });

  it("are asked for again on the next call after a failure", async () => {
    let fail = true;
    const { seen, fetch } = recorder(() =>
      fail ? new Response("agent starting", { status: 500 }) : keys("ASIA1", at(60 * MINUTE)),
    );
    const source = containerCredentials(ecs, { fetch, now: () => NOW });
    const err = await source?.().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AwsCredentialsError);
    expect(err).toBeInstanceOf(StoreError);
    expect(String((err as Error).message)).toContain("500: agent starting");
    fail = false;
    expect((await source?.())?.accessKeyId).toBe("ASIA1");
    expect(seen).toHaveLength(2);
  });

  it("say which endpoint did not answer in time, and why one could not be reached", async () => {
    const hangs = containerCredentials(ecs, {
      timeoutMs: 10,
      fetch: (_url: string, init?: RequestInit) =>
        new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    });
    await expect(hangs?.()).rejects.toThrow(/169\.254\.170\.2 did not answer within 0\.01 s/);
    const refused = containerCredentials(ecs, {
      fetch: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    await expect(refused?.()).rejects.toThrow(
      /could not reach 169\.254\.170\.2: connect ECONNREFUSED/,
    );
  });

  it("refuse an answer without keys, or one that is not JSON", async () => {
    const empty = containerCredentials(ecs, {
      fetch: async () => new Response(JSON.stringify({ Token: "t" })),
    });
    await expect(empty?.()).rejects.toThrow(/no AccessKeyId and SecretAccessKey/);
    const html = containerCredentials(ecs, { fetch: async () => new Response("<html>") });
    await expect(html?.()).rejects.toThrow(/not JSON/);
  });

  it("are not looked for without a container URI", () => {
    expect(containerCredentials({})).toBeUndefined();
  });
});

describe("container credentials at a full URI (EKS Pod Identity)", () => {
  const eks = { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials" };

  it("send the token from the token file, read again at each renewal", async () => {
    const time = clock();
    let file = "token-1\n";
    const { seen, fetch } = recorder(() => keys("ASIA1", at(10 * MINUTE)));
    const source = containerCredentials(
      { ...eks, AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/var/run/token" },
      {
        fetch,
        now: time.now,
        readFile: (path) => {
          expect(path).toBe("/var/run/token");
          return file;
        },
      },
    );
    await source?.();
    file = "token-2";
    time.advance(6 * MINUTE);
    await source?.();
    expect(seen.map((s) => [s.url, s.headers.authorization])).toEqual([
      ["http://169.254.170.23/v1/credentials", "token-1"],
      ["http://169.254.170.23/v1/credentials", "token-2"],
    ]);
  });

  it("send AWS_CONTAINER_AUTHORIZATION_TOKEN when there is no token file", async () => {
    const { seen, fetch } = recorder(() => keys("ASIA1", at(60 * MINUTE)));
    await containerCredentials(
      { ...eks, AWS_CONTAINER_AUTHORIZATION_TOKEN: "Basic abc" },
      { fetch },
    )?.();
    expect(seen[0]?.headers.authorization).toBe("Basic abc");
  });

  it("take https anywhere, and plain http only to the agents or this machine", () => {
    const uri = (value: string) => ({ AWS_CONTAINER_CREDENTIALS_FULL_URI: value });
    for (const ok of [
      "https://creds.example/x",
      "http://169.254.170.2/x",
      "http://[fd00:ec2::23]/x",
      "http://127.0.0.1:51679/x",
      "http://localhost:8080/x",
      "http://[::1]/x",
    ]) {
      expect(containerCredentials(uri(ok))).toBeTypeOf("function");
    }
    expect(() => containerCredentials(uri("http://creds.example/x"))).toThrow(/must be https/);
    expect(() => containerCredentials(uri("not a url"))).toThrow(/is not a URL/);
  });

  it("are the relative URI's when both are set, as the AWS SDKs do", async () => {
    const { seen, fetch } = recorder(() => keys("ASIA1", at(60 * MINUTE)));
    await containerCredentials(
      { ...eks, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x" },
      { fetch },
    )?.();
    expect(seen[0]?.url).toBe("http://169.254.170.2/v2/credentials/x");
  });
});

describe("an EC2 instance's credentials (IMDSv2)", () => {
  function imds(role = "seshi-role", expiration = at(6 * 60 * MINUTE)) {
    let n = 0;
    return recorder(({ method, url }) => {
      if (method === "PUT" && url.endsWith("/latest/api/token")) {
        return new Response(`session-${++n}\n`);
      }
      if (url.endsWith("/security-credentials/")) {
        return role ? new Response(`${role}\n`) : new Response("", { status: 404 });
      }
      if (url.endsWith(`/security-credentials/${role}`)) {
        return new Response(
          JSON.stringify({
            Code: "Success",
            Type: "AWS-HMAC",
            AccessKeyId: `ASIA${n}`,
            SecretAccessKey: "s",
            Token: "t",
            Expiration: expiration,
          }),
        );
      }
      return new Response("", { status: 404 });
    });
  }

  it("take a session token, find the role, then fetch its keys with the token", async () => {
    const { seen, fetch } = imds();
    const source = instanceCredentials({}, { fetch, now: () => NOW });
    expect(await source?.()).toEqual({
      accessKeyId: "ASIA1",
      secretAccessKey: "s",
      sessionToken: "t",
    });
    expect(seen).toEqual([
      {
        method: "PUT",
        url: "http://169.254.169.254/latest/api/token",
        headers: { "x-aws-ec2-metadata-token-ttl-seconds": "21600" },
      },
      {
        method: "GET",
        url: "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
        headers: { "x-aws-ec2-metadata-token": "session-1" },
      },
      {
        method: "GET",
        url: "http://169.254.169.254/latest/meta-data/iam/security-credentials/seshi-role",
        headers: { "x-aws-ec2-metadata-token": "session-1" },
      },
    ]);
  });

  it("are renewed with a new session token five minutes before they expire", async () => {
    const time = clock();
    const { seen, fetch } = imds("seshi-role", at(60 * MINUTE));
    const source = instanceCredentials({}, { fetch, now: time.now });
    await source?.();
    time.advance(56 * MINUTE);
    expect((await source?.())?.accessKeyId).toBe("ASIA2");
    expect(seen.filter((s) => s.method === "PUT")).toHaveLength(2);
  });

  it("ask for the role by the name IMDS lists, unencoded", async () => {
    const { seen, fetch } = imds("seshi+prod=a,b@c");
    await instanceCredentials({}, { fetch })?.();
    expect(seen.at(-1)?.url).toBe(
      "http://169.254.169.254/latest/meta-data/iam/security-credentials/seshi+prod=a,b@c",
    );
  });

  it("wait a second, and say why IMDS may not have answered", async () => {
    const source = instanceCredentials(
      {},
      {
        fetch: (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
          ),
      },
    );
    const started = Date.now();
    await expect(source?.()).rejects.toThrow(
      /169\.254\.169\.254 did not answer within 1 s \(off EC2, give keys; in a container on EC2, the instance's metadata hop limit must be 2 or more\)/,
    );
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("say so when the instance has no role", async () => {
    const { fetch } = imds("");
    await expect(instanceCredentials({}, { fetch })?.()).rejects.toThrow(/has no IAM role/);
  });

  it("refuse an answer whose Code is not Success", async () => {
    const source = instanceCredentials(
      {},
      {
        fetch: async (url: string, init?: RequestInit) => {
          if (init?.method === "PUT") return new Response("session");
          if (url.endsWith("/")) return new Response("seshi-role");
          return new Response(JSON.stringify({ Code: "AssumeRoleUnauthorizedAccess" }));
        },
      },
    );
    await expect(source?.()).rejects.toThrow(/AssumeRoleUnauthorizedAccess/);
  });

  it("go to the endpoint the environment names, or IMDS's IPv6 address", async () => {
    const custom = imds();
    await instanceCredentials(
      { AWS_EC2_METADATA_SERVICE_ENDPOINT: "http://imds.test:1338/" },
      { fetch: custom.fetch },
    )?.();
    expect(custom.seen[0]?.url).toBe("http://imds.test:1338/latest/api/token");
    const v6 = imds();
    await instanceCredentials(
      { AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE: "IPv6" },
      { fetch: v6.fetch },
    )?.();
    expect(v6.seen[0]?.url).toBe("http://[fd00:ec2::254]/latest/api/token");
  });

  it("are not looked for when instance metadata is turned off", () => {
    expect(instanceCredentials({ AWS_EC2_METADATA_DISABLED: "true" })).toBeUndefined();
  });

  it("retries once on a transient 503 from IMDSv2", async () => {
    let tokenCalls = 0;
    const { seen, fetch } = recorder(({ method, url }) => {
      if (method === "PUT" && url.endsWith("/latest/api/token")) {
        tokenCalls++;
        return tokenCalls === 1
          ? new Response("busy", { status: 503 })
          : new Response("session-ok\n");
      }
      if (url.endsWith("/security-credentials/")) return new Response("seshi-role\n");
      return keys("ASIARETRY", at(60 * MINUTE));
    });
    const source = instanceCredentials({}, { fetch, now: () => NOW, retryDelayMs: 0 });
    expect((await source?.())?.accessKeyId).toBe("ASIARETRY");
    expect(seen.filter((s) => s.method === "PUT")).toHaveLength(2);
  });

  it("keeps serving unexpired cached credentials when a renewal fails transiently, backs off before retrying, and fails once expired", async () => {
    const time = clock();
    let fail = false;
    let issued = 0;
    const { seen, fetch } = recorder(({ method, url }) => {
      if (fail) return new Response("imds blip", { status: 503 });
      if (method === "PUT") return new Response(`session-${++issued}`);
      if (url.endsWith("/security-credentials/")) return new Response("seshi-role\n");
      return keys(`ASIA${issued}`, new Date(time.now().getTime() + 60 * MINUTE).toISOString());
    });
    const source = instanceCredentials({}, { fetch, now: time.now, retryDelayMs: 0 });
    expect((await source?.())?.accessKeyId).toBe("ASIA1");

    // Inside the 5-minute renewal window, still unexpired: transient failure returns cached ASIA1
    // and backs off for 30s instead of hammering IMDS on every subsequent call.
    time.advance(56 * MINUTE);
    fail = true;
    const beforeBurst = seen.length;
    expect((await source?.())?.accessKeyId).toBe("ASIA1");
    const afterFirstFail = seen.length;
    expect(afterFirstFail).toBeGreaterThan(beforeBurst);
    expect((await source?.())?.accessKeyId).toBe("ASIA1");
    expect((await source?.())?.accessKeyId).toBe("ASIA1");
    expect(seen.length).toBe(afterFirstFail);

    // After the 30s cooldown, once IMDS recovers, the next call picks up fresh ASIA2.
    time.advance(31 * 1000);
    fail = false;
    expect((await source?.())?.accessKeyId).toBe("ASIA2");

    // An already-expired refresh response must not replace still-valid cached credentials,
    // and must be rejected when no valid cached credentials exist.
    const expClock = clock();
    let expCalls = 0;
    const expiredSource = instanceCredentials(
      {},
      {
        fetch: async (url, init) => {
          if (init?.method === "PUT") return new Response("s");
          if (url.endsWith("/security-credentials/")) return new Response("seshi-role\n");
          expCalls++;
          if (expCalls === 1) {
            return keys(
              "ASIA-GOOD",
              new Date(expClock.now().getTime() + 60 * MINUTE).toISOString(),
            );
          }
          return keys("ASIA-EXPIRED", new Date(expClock.now().getTime() - 60_000).toISOString());
        },
        now: expClock.now,
        retryDelayMs: 0,
      },
    );
    expect((await expiredSource?.())?.accessKeyId).toBe("ASIA-GOOD");
    expClock.advance(56 * MINUTE);
    // Inside the 5-minute window: expired refresh is ignored, ASIA-GOOD stays cached with cooldown.
    expect((await expiredSource?.())?.accessKeyId).toBe("ASIA-GOOD");
    expect(expCalls).toBe(2);
    expect((await expiredSource?.())?.accessKeyId).toBe("ASIA-GOOD");
    expect(expCalls).toBe(2);

    // Past expiry: a failed renewal must throw instead of returning expired keys.
    time.advance(61 * MINUTE);
    fail = true;
    await expect(source?.()).rejects.toThrow(/503: imds blip/);
  });
});

describe("envAwsCredentials", () => {
  it("resolves R2_*, S3_*, then AWS_* without mixing session tokens across prefixes", () => {
    expect(
      envAwsCredentials(
        {
          R2_ACCESS_KEY_ID: "rk",
          R2_SECRET_ACCESS_KEY: "rs",
          AWS_SESSION_TOKEN: "aws-tok",
          S3_SESSION_TOKEN: "s3-tok",
        },
        { scheme: "r2" },
      ),
    ).toEqual({ accessKeyId: "rk", secretAccessKey: "rs" });

    expect(
      envAwsCredentials({
        S3_ACCESS_KEY_ID: "sk",
        S3_SECRET_ACCESS_KEY: "ss",
        AWS_SESSION_TOKEN: "aws-tok",
      }),
    ).toEqual({ accessKeyId: "sk", secretAccessKey: "ss" });

    expect(
      envAwsCredentials({
        S3_ACCESS_KEY_ID: "sk",
        S3_SECRET_ACCESS_KEY: "ss",
        S3_SESSION_TOKEN: "s3-tok",
        AWS_SESSION_TOKEN: "aws-tok",
      }),
    ).toEqual({ accessKeyId: "sk", secretAccessKey: "ss", sessionToken: "s3-tok" });

    expect(
      envAwsCredentials({
        AWS_ACCESS_KEY_ID: "ak",
        AWS_SECRET_ACCESS_KEY: "as",
        AWS_SESSION_TOKEN: "aws-tok",
        S3_SESSION_TOKEN: "s3-tok",
      }),
    ).toEqual({ accessKeyId: "ak", secretAccessKey: "as", sessionToken: "aws-tok" });

    expect(envAwsCredentials({})).toBeUndefined();
  });

  it("refuses half-set key pairs instead of silently falling through to a role", () => {
    expect(() => envAwsCredentials({ R2_ACCESS_KEY_ID: "rk" }, { scheme: "r2" })).toThrow(
      /R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY/,
    );
    expect(() => envAwsCredentials({ S3_ACCESS_KEY_ID: "sk" })).toThrow(
      /S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY/,
    );
    expect(() => envAwsCredentials({ AWS_ACCESS_KEY_ID: "ak" })).toThrow(
      /AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/,
    );
    expect(() => envAwsCredentials({ AWS_SECRET_ACCESS_KEY: "as" })).toThrow(
      /AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/,
    );
  });
});

describe("describeAwsCredentialSource", () => {
  it("identifies config, env, container, IMDSv2, and misconfigured sources", () => {
    expect(
      describeAwsCredentialSource({ scheme: "s3", hasConfigCredentials: true, env: {} }),
    ).toEqual({
      source: "config ([store.credentials])",
      status: "ok",
    });
    expect(
      describeAwsCredentialSource({
        scheme: "s3",
        env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/x" },
      }),
    ).toEqual({
      source: "ECS task role (AWS_CONTAINER_CREDENTIALS_RELATIVE_URI)",
      status: "ok",
    });
    expect(
      describeAwsCredentialSource({
        scheme: "s3",
        env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials" },
      }),
    ).toEqual({
      source: "container credentials / EKS Pod Identity (AWS_CONTAINER_CREDENTIALS_FULL_URI)",
      status: "ok",
    });
    expect(describeAwsCredentialSource({ scheme: "s3", env: {} })).toEqual({
      source: "EC2 instance role (IMDSv2)",
      status: "ok",
    });
    expect(
      describeAwsCredentialSource({
        scheme: "s3",
        env: { AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/token" },
      }).status,
    ).toBe("fail");
    expect(
      describeAwsCredentialSource({
        scheme: "s3",
        env: { AWS_ACCESS_KEY_ID: "only-id" },
      }).status,
    ).toBe("fail");
    expect(
      describeAwsCredentialSource({
        scheme: "s3",
        endpoint: "http://127.0.0.1:9000",
        env: {},
      }).status,
    ).toBe("fail");
    expect(
      describeAwsCredentialSource({
        scheme: "s3",
        env: { AWS_EC2_METADATA_DISABLED: "true" },
      }).status,
    ).toBe("fail");
    expect(
      describeAwsCredentialSource({
        scheme: "s3",
        env: { AWS_DEFAULT_PROFILE: "corp" },
      }),
    ).toMatchObject({
      source: "AWS_DEFAULT_PROFILE (corp)",
      status: "fail",
      detail: expect.stringContaining("AWS_DEFAULT_PROFILE"),
    });
    expect(
      describeAwsCredentialSource({
        scheme: "s3",
        env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://evil.example/creds" },
      }).status,
    ).toBe("fail");
    expect(envAwsCredentials({ AWS_ACCESS_KEY_ID: "   " })).toBeUndefined();
  });
});

describe("a role's credentials", () => {
  it("are the container's when there is a container URI, else the instance's", async () => {
    const { seen, fetch } = recorder(({ method }) =>
      method === "PUT" ? new Response("session") : keys("ASIA1", at(60 * MINUTE)),
    );
    await roleCredentials({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/x" }, { fetch })?.();
    expect(seen.map((s) => s.url)).toEqual(["http://169.254.170.2/v2/x"]);
    expect(roleCredentials({})).toBeTypeOf("function");
    expect(roleCredentials({ AWS_EC2_METADATA_DISABLED: "true" })).toBeUndefined();
  });

  it("name the keys that were missing when the instance role is the last place looked", async () => {
    const source = roleCredentials(
      {},
      {
        fetch: async () => {
          throw new Error("connect EHOSTUNREACH");
        },
      },
    );
    await expect(source?.()).rejects.toThrow(
      /^no keys \(credentials, or AWS_\* \/ S3_\* in the environment\) and no ECS task role, and the instance role's credentials \(EC2 instance metadata\): could not reach 169\.254\.169\.254/,
    );
  });

  it("refuse a profile rather than use the instance's role in its place", () => {
    expect(() => roleCredentials({ AWS_PROFILE: "readonly" })).toThrow(
      /AWS_PROFILE is set \(readonly\).*does not read profiles/,
    );
    expect(() => roleCredentials({ AWS_DEFAULT_PROFILE: "x" })).toThrow(/AWS_PROFILE is set/);
  });

  it("refuse a web identity rather than fall through to the node's instance role", () => {
    const irsa = {
      AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/secrets/eks.amazonaws.com/serviceaccount/token",
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/seshi",
    };
    expect(() => roleCredentials(irsa)).toThrow(/AWS_WEB_IDENTITY_TOKEN_FILE.*not support/);
    expect(() =>
      roleCredentials({ ...irsa, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/x" }),
    ).toThrow(/EKS Pod Identity/);
  });
});

describe("AWS's own endpoints", () => {
  it("are the default one and hosts under amazonaws.com, and nothing else", () => {
    for (const aws of [
      undefined,
      "https://s3.us-east-2.amazonaws.com",
      "https://s3-fips.us-east-1.amazonaws.com",
      "https://bucket.vpce-0a1b-2c3d.s3.us-east-1.vpce.amazonaws.com",
      "https://s3.cn-north-1.amazonaws.com.cn",
    ]) {
      expect(isAwsEndpoint(aws)).toBe(true);
    }
    for (const other of [
      "http://127.0.0.1:9000",
      "https://minio.internal",
      "https://acct.r2.cloudflarestorage.com",
      "https://amazonaws.com.evil.example",
      "https://notamazonaws.com",
      "not a url",
    ]) {
      expect(isAwsEndpoint(other)).toBe(false);
    }
  });
});
