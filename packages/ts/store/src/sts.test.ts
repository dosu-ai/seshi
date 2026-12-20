import { describe, expect, it } from "vitest";
import { AwsCredentialsError } from "./aws-credentials";
import { S3HttpError } from "./s3-fetch";
import { assumedRoleCredentials, assumeRole } from "./sts";

const credentials = { accessKeyId: "AKID", secretAccessKey: "secret" };

const OK = `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleResult><Credentials>
    <AccessKeyId>ASIAEXAMPLE</AccessKeyId>
    <SecretAccessKey>s3cr3t</SecretAccessKey>
    <SessionToken>tok&amp;en</SessionToken>
    <Expiration>2026-11-14T13:00:00Z</Expiration>
  </Credentials></AssumeRoleResult></AssumeRoleResponse>`;

function sts(respond: () => Response) {
  const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    seen.push({
      url: input,
      headers: init?.headers as Record<string, string>,
      body: new TextDecoder().decode(init?.body as Uint8Array),
    });
    return respond();
  };
  return { fetch, seen };
}

describe("assumeRole", () => {
  it("posts a signed AssumeRole with the external id and returns the role's keys", async () => {
    const { fetch, seen } = sts(() => new Response(OK));
    const keys = await assumeRole({
      roleArn: "arn:aws:iam::123456789012:role/seshi-read",
      sessionName: "seshi-evals",
      externalId: "ext-1",
      credentials,
      fetch,
    });
    expect(keys).toEqual({
      accessKeyId: "ASIAEXAMPLE",
      secretAccessKey: "s3cr3t",
      sessionToken: "tok&en",
      expiration: new Date("2026-11-14T13:00:00Z"),
    });
    expect(seen[0]?.url).toBe("https://sts.amazonaws.com/");
    const form = new URLSearchParams(seen[0]?.body);
    expect(Object.fromEntries(form)).toEqual({
      Action: "AssumeRole",
      Version: "2011-06-15",
      RoleArn: "arn:aws:iam::123456789012:role/seshi-read",
      RoleSessionName: "seshi-evals",
      DurationSeconds: "3600",
      ExternalId: "ext-1",
    });
    expect(seen[0]?.headers.authorization).toContain("/us-east-1/sts/aws4_request");
    expect(seen[0]?.headers["content-type"]).toContain("x-www-form-urlencoded");
  });

  it("uses the regional endpoint when a region is set", async () => {
    const { fetch, seen } = sts(() => new Response(OK));
    await assumeRole({ roleArn: "r", sessionName: "s", credentials, region: "eu-west-1", fetch });
    expect(seen[0]?.url).toBe("https://sts.eu-west-1.amazonaws.com/");
    expect(seen[0]?.headers.authorization).toContain("/eu-west-1/sts/aws4_request");
    expect(new URLSearchParams(seen[0]?.body).has("ExternalId")).toBe(false);
  });

  it("throws STS's refusal, and an answer without keys", async () => {
    const denied = sts(
      () =>
        new Response(
          "<ErrorResponse><Error><Code>AccessDenied</Code><Message>no</Message></Error></ErrorResponse>",
          { status: 403 },
        ),
    );
    const err = await assumeRole({
      roleArn: "r",
      sessionName: "s",
      credentials,
      fetch: denied.fetch,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(S3HttpError);
    expect((err as S3HttpError).code).toBe("AccessDenied");
    expect(String(err)).toContain("403 AccessDenied: no");
    const empty = sts(() => new Response("<AssumeRoleResponse/>"));
    await expect(
      assumeRole({ roleArn: "r", sessionName: "s", credentials, fetch: empty.fetch }),
    ).rejects.toThrow(/without credentials/);
  });
});

describe("assumedRoleCredentials", () => {
  it("assumes the role with ECS container credentials, caches, and renews five minutes before expiry", async () => {
    let time = Date.parse("2026-11-29T12:00:00Z");
    const now = () => new Date(time);
    let calls = 0;
    const seen: string[] = [];
    const fetch = async (input: string) => {
      seen.push(input);
      if (input.startsWith("http://169.254.170.2/")) {
        return new Response(
          JSON.stringify({
            AccessKeyId: "ASIATASK",
            SecretAccessKey: "task-secret",
            Token: "task-tok",
            Expiration: new Date(time + 3600_000).toISOString(),
          }),
        );
      }
      calls++;
      const exp = new Date(time + 3600_000).toISOString();
      return new Response(`<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
        <AssumeRoleResult><Credentials>
          <AccessKeyId>ASIASQL${calls}</AccessKeyId>
          <SecretAccessKey>sql-secret-${calls}</SecretAccessKey>
          <SessionToken>sql-tok-${calls}</SessionToken>
          <Expiration>${exp}</Expiration>
        </Credentials></AssumeRoleResult></AssumeRoleResponse>`);
    };
    const source = assumedRoleCredentials({
      roleArn: "arn:aws:iam::123456789012:role/adx-seshi-sql",
      region: "us-west-2",
      env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc" },
      fetch,
      now,
    });
    expect(await source()).toEqual({
      accessKeyId: "ASIASQL1",
      secretAccessKey: "sql-secret-1",
      sessionToken: "sql-tok-1",
    });
    expect(await source()).toEqual({
      accessKeyId: "ASIASQL1",
      secretAccessKey: "sql-secret-1",
      sessionToken: "sql-tok-1",
    });
    expect(calls).toBe(1);
    expect(seen).toEqual([
      "http://169.254.170.2/v2/credentials/abc",
      "https://sts.us-west-2.amazonaws.com/",
    ]);
    time += 56 * 60 * 1000;
    expect((await source()).accessKeyId).toBe("ASIASQL2");
    expect(calls).toBe(2);
  });

  it("throws AwsCredentialsError when no base AWS credentials exist", async () => {
    const source = assumedRoleCredentials({
      roleArn: "arn:aws:iam::123456789012:role/adx-seshi-sql",
      env: { AWS_EC2_METADATA_DISABLED: "true" },
    });
    await expect(source()).rejects.toThrow(AwsCredentialsError);
  });

  it("wraps STS HTTP refusals into AwsCredentialsError (not S3HttpError) and honors AWS_ENDPOINT_URL_STS and cn-* endpoints", async () => {
    const denied = sts(
      () =>
        new Response(
          "<ErrorResponse><Error><Code>AccessDenied</Code><Message>denied</Message></Error></ErrorResponse>",
          { status: 403 },
        ),
    );
    const source = assumedRoleCredentials({
      roleArn: "arn:aws:iam::123456789012:role/adx-seshi-sql",
      region: "cn-north-1",
      env: { S3_ACCESS_KEY_ID: "AKID", S3_SECRET_ACCESS_KEY: "secret", AWS_SESSION_TOKEN: "stale" },
      fetch: denied.fetch,
    });
    const err = await source().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AwsCredentialsError);
    expect(err).not.toBeInstanceOf(S3HttpError);
    expect(denied.seen[0]?.url).toBe("https://sts.cn-north-1.amazonaws.com.cn/");
    // S3_* keys must not be paired with an unrelated AWS_SESSION_TOKEN.
    expect(denied.seen[0]?.headers["x-amz-security-token"]).toBeUndefined();

    const custom = sts(() => new Response(OK));
    const viaEnv = assumedRoleCredentials({
      roleArn: "arn:aws:iam::123456789012:role/adx-seshi-sql",
      region: "us-west-2",
      env: {
        AWS_ACCESS_KEY_ID: "AKID",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_ENDPOINT_URL_STS: "https://sts.internal.example",
      },
      fetch: custom.fetch,
    });
    await viaEnv();
    expect(custom.seen[0]?.url).toBe("https://sts.internal.example/");
  });

  it("aborts a hung STS exchange at timeoutMs, clears the shared refresh, and retries on the next call", async () => {
    let attempts = 0;
    const source = assumedRoleCredentials({
      roleArn: "arn:aws:iam::123456789012:role/adx-seshi-sql",
      region: "us-west-2",
      timeoutMs: 25,
      env: { AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "secret" },
      fetch: (_input, init) => {
        attempts++;
        if (attempts === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          });
        }
        return Promise.resolve(new Response(OK));
      },
    });
    const [first, second] = await Promise.allSettled([source(), source()]);
    expect(attempts).toBe(1);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("rejected");
    expect((first as PromiseRejectedResult).reason).toBeInstanceOf(AwsCredentialsError);

    // Once the timed-out refresh clears, the next caller retries and succeeds.
    expect(await source()).toEqual({
      accessKeyId: "ASIAEXAMPLE",
      secretAccessKey: "s3cr3t",
      sessionToken: "tok&en",
    });
    expect(attempts).toBe(2);
  });

  it("uses the regional STS endpoint from AWS_REGION when options.region is unset, keeps global STS signing us-east-1, and rejects half-set env keys", async () => {
    const regional = sts(() => new Response(OK));
    const source = assumedRoleCredentials({
      roleArn: "arn:aws:iam::123456789012:role/adx-seshi-sql",
      env: {
        AWS_ACCESS_KEY_ID: "AKID",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_REGION: "",
        AWS_DEFAULT_REGION: "eu-west-1",
      },
      fetch: regional.fetch,
    });
    await source();
    expect(regional.seen[0]?.url).toBe("https://sts.eu-west-1.amazonaws.com/");

    // Explicit global STS endpoint keeps signing with us-east-1 even when options.region or
    // AWS_REGION is set.
    const global = sts(() => new Response(OK));
    const globalSource = assumedRoleCredentials({
      roleArn: "arn:aws:iam::123456789012:role/adx-seshi-sql",
      region: "eu-west-1",
      env: {
        AWS_ACCESS_KEY_ID: "AKID",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_REGION: "eu-west-1",
        AWS_ENDPOINT_URL_STS: "https://sts.amazonaws.com",
      },
      fetch: global.fetch,
    });
    await globalSource();
    expect(global.seen[0]?.url).toBe("https://sts.amazonaws.com/");
    expect(global.seen[0]?.headers.authorization).toContain("/us-east-1/sts/aws4_request");

    // Invalid region name is rejected before constructing an STS hostname.
    const badRegion = assumedRoleCredentials({
      roleArn: "arn:aws:iam::123456789012:role/adx-seshi-sql",
      env: {
        AWS_ACCESS_KEY_ID: "AKID",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_REGION: "evil.example/",
      },
      fetch: regional.fetch,
    });
    await expect(badRegion()).rejects.toThrow(/invalid AWS region/);

    const halfSet = assumedRoleCredentials({
      roleArn: "arn:aws:iam::123456789012:role/adx-seshi-sql",
      env: { AWS_ACCESS_KEY_ID: "AKID" },
      fetch: regional.fetch,
    });
    await expect(halfSet()).rejects.toThrow(/AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/);
  });
});
