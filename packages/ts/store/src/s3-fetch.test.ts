import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { gzipJsonDeterministic } from "./json";
import { publishObject } from "./publish";
import { parseS3Url, S3Store } from "./s3";
import {
  AccessDenied,
  PreconditionFailed,
  StoreError,
  StoreUnsupported,
  updateObject,
} from "./store";

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
}

/** A fetch that records each request and answers from `respond`. */
function fakeFetch(respond: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    const request = {
      method: init?.method ?? "GET",
      url: input,
      headers: init?.headers as Record<string, string>,
    };
    seen.push(request);
    return respond(request);
  };
  return { fetch, seen };
}

const credentials = { accessKeyId: "AKID", secretAccessKey: "secret" };

describe("S3Store over fetch", () => {
  it("addresses AWS virtual-hosted, signed for the region", async () => {
    const { fetch, seen } = fakeFetch(() => new Response("hi"));
    const store = S3Store.fromUrl("s3://acme/archive", { region: "eu-west-1", credentials, fetch });
    expect(await store.get("owners/a/x.json")).toEqual({
      body: new TextEncoder().encode("hi"),
      etag: "",
    });
    expect(seen[0]?.url).toBe("https://acme.s3.eu-west-1.amazonaws.com/archive/owners/a/x.json");
    expect(seen[0]?.headers.authorization).toContain("/eu-west-1/s3/aws4_request");
  });

  it("addresses R2 path-style on the account's endpoint, signed for region auto", async () => {
    const { fetch, seen } = fakeFetch(() => new Response(null, { status: 200 }));
    const store = S3Store.fromUrl("r2://acme/p", { accountId: "abc123", credentials, fetch });
    await store.put("k.json", new TextEncoder().encode("{}"), { contentType: "application/json" });
    expect(seen[0]?.method).toBe("PUT");
    expect(seen[0]?.url).toBe("https://abc123.r2.cloudflarestorage.com/acme/p/k.json");
    expect(seen[0]?.headers.authorization).toContain("/auto/s3/aws4_request");
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
  });

  it("addresses an explicit endpoint path-style", async () => {
    const { fetch, seen } = fakeFetch(() => new Response(null, { status: 404 }));
    const store = S3Store.fromUrl("s3://b", {
      endpoint: "http://127.0.0.1:9000/",
      credentials,
      fetch,
    });
    expect(await store.get("missing")).toBeNull();
    expect(seen[0]?.url).toBe("http://127.0.0.1:9000/b/missing");
  });

  it("stats with the unquoted etag, null when absent", async () => {
    const { fetch } = fakeFetch(({ url }) =>
      url.endsWith("/there")
        ? new Response(null, { headers: { etag: '"abc"', "content-length": "5" } })
        : new Response(null, { status: 404 }),
    );
    const store = S3Store.fromUrl("s3://b", { credentials, fetch });
    expect(await store.stat("there")).toEqual({ size: 5, etag: "abc" });
    expect(await store.stat("gone")).toBeNull();
  });

  it("lists with ListObjectsV2, strips the prefix and decodes keys", async () => {
    const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated>
      <Contents><Key>p/owners/a/1&amp;2.json</Key></Contents>
      <Contents><Key>p/owners/a/3.json</Key></Contents></ListBucketResult>`;
    const { fetch, seen } = fakeFetch(() => new Response(xml));
    const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
    expect(await store.list("owners/a/", { startAfter: "owners/a/0.json", limit: 2 })).toEqual({
      keys: ["owners/a/1&2.json", "owners/a/3.json"],
      truncated: true,
    });
    const url = new URL(seen[0]?.url as string);
    expect(url.searchParams.get("list-type")).toBe("2");
    expect(url.searchParams.get("prefix")).toBe("p/owners/a/");
    expect(url.searchParams.get("start-after")).toBe("p/owners/a/0.json");
    expect(url.searchParams.get("max-keys")).toBe("2");
  });

  it("takes an empty ListBucketResult as no keys, and refuses a 200 that is not a well-formed one", async () => {
    const answer = {
      body: `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListBucketResult>`,
    };
    const { fetch } = fakeFetch(() => new Response(answer.body));
    const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
    expect(await store.list("owners/a/")).toEqual({ keys: [], truncated: false });
    answer.body = "<ListBucketResult/>";
    expect(await store.list("owners/a/")).toEqual({ keys: [], truncated: false });
    for (const body of [
      "<!doctype html><html><body>Sign in</body></html>",
      "<ListBucketResult>",
      '<?xml version="1.0"?><ListBucketResult><Contents><Key>p/owners/a/1.json</Key>',
      "<ListBucketResult><Contents><Key>p/owners/a/1.json</Key></ListBucketResult>",
    ]) {
      answer.body = body;
      await expect(store.list("owners/a/")).rejects.toThrow(/invalid ListObjectsV2 response/);
    }
  });

  it("treats a missing object on delete as done", async () => {
    const { fetch } = fakeFetch(() => new Response(null, { status: 404 }));
    await expect(S3Store.fromUrl("s3://b", { credentials, fetch }).delete("x")).resolves.toBe(
      undefined,
    );
  });

  it("reports S3's error code as a StoreError", async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response("<Error><Code>AccessDenied</Code><Message>nope</Message></Error>", {
          status: 403,
        }),
    );
    const err = await S3Store.fromUrl("s3://b", { credentials, fetch })
      .put("k", new Uint8Array())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect(String((err as StoreError).cause)).toContain("403 AccessDenied: nope");
  });

  it("refuses to start without credentials, and reads them from the env it is given", async () => {
    expect(() =>
      S3Store.fromUrl("r2://b", { accountId: "a", fetch: async () => new Response(), env: {} }),
    ).toThrow(/R2_ACCESS_KEY_ID/);
    const { fetch, seen } = fakeFetch(() => new Response(null, { status: 404 }));
    const store = S3Store.fromUrl("r2://b", {
      accountId: "a",
      fetch,
      env: { R2_ACCESS_KEY_ID: "R2KEY", R2_SECRET_ACCESS_KEY: "s" },
    });
    await store.get("k");
    expect(seen[0]?.headers.authorization).toContain("Credential=R2KEY/");
  });
});

describe("S3Store as the role it runs as", () => {
  const ECS = "http://169.254.170.2/v2/credentials/task-1";
  const roleKeys = (id: string, expiresInMs: number) =>
    new Response(
      JSON.stringify({
        AccessKeyId: id,
        SecretAccessKey: "secret",
        Token: `token-${id}`,
        Expiration: new Date(Date.now() + expiresInMs).toISOString(),
      }),
    );
  const keyId = (seen: Seen) => /Credential=(\w+)\//.exec(seen.headers.authorization ?? "")?.[1];

  it("signs with an ECS task role's keys when it is given none, and asks again when they are due", async () => {
    let issued = 0;
    // The first keys are already due for renewal; the second last an hour.
    const { fetch, seen } = fakeFetch(({ url }) =>
      url === ECS
        ? roleKeys(`ASIA${++issued}`, issued === 1 ? 0 : 3_600_000)
        : new Response(null, { status: 404 }),
    );
    const store = S3Store.fromUrl("s3://acme/archive", {
      region: "us-east-2",
      fetch,
      env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task-1" },
    });
    await store.get("a");
    await store.get("b");
    await store.get("c");
    expect(seen.map((s) => (s.url === ECS ? "ecs" : "bucket"))).toEqual([
      "ecs",
      "bucket",
      "ecs",
      "bucket",
      "bucket",
    ]);
    const toBucket = seen.filter((s) => s.url !== ECS);
    expect(toBucket.map(keyId)).toEqual(["ASIA1", "ASIA2", "ASIA2"]);
    expect(toBucket[0]?.headers["x-amz-security-token"]).toBe("token-ASIA1");
    expect(toBucket[0]?.headers.authorization).toContain("/us-east-2/s3/aws4_request");
  });

  it("signs with the EC2 instance role's keys when there is no container URI", async () => {
    const { fetch, seen } = fakeFetch(({ method, url }) => {
      if (url.startsWith("http://169.254.169.254/")) {
        if (method === "PUT") return new Response("session");
        if (url.endsWith("/security-credentials/")) return new Response("seshi");
        return roleKeys("ASIAEC2", 3_600_000);
      }
      return new Response(null, { status: 404 });
    });
    await S3Store.fromUrl("s3://acme", { region: "us-east-1", fetch, env: {} }).get("k");
    const last = seen.at(-1);
    expect(last && keyId(last)).toBe("ASIAEC2");
  });

  it("prefers keys in the environment to a role, as the AWS SDKs do", async () => {
    const { fetch, seen } = fakeFetch(() => new Response(null, { status: 404 }));
    await S3Store.fromUrl("s3://acme", {
      fetch,
      env: {
        AWS_ACCESS_KEY_ID: "AKIAENV",
        AWS_SECRET_ACCESS_KEY: "s",
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task-1",
      },
    }).get("k");
    expect(seen.map((s) => s.url)).toEqual(["https://acme.s3.us-east-1.amazonaws.com/k"]);
    expect(seen[0] && keyId(seen[0])).toBe("AKIAENV");
  });

  it("reports a role it cannot get keys for as a store failure, not the bucket's answer", async () => {
    const { fetch } = fakeFetch(() => new Response("no", { status: 500 }));
    const err = await S3Store.fromUrl("s3://acme", {
      fetch,
      env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task-1" },
    })
      .get("k")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect(String((err as StoreError).cause)).toContain("task role's credentials (ECS): 500");
  });

  it("does not send a role's keys to an S3-compatible endpoint, but does to a VPC endpoint", async () => {
    const { fetch, seen } = fakeFetch(({ url }) =>
      url === ECS ? roleKeys("ASIA1", 3_600_000) : new Response(null, { status: 404 }),
    );
    const env = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task-1" };
    expect(() =>
      S3Store.fromUrl("s3://b", { endpoint: "http://127.0.0.1:9000", fetch, env }),
    ).toThrow(/a role's keys are not sent to http:\/\/127\.0\.0\.1:9000/);
    expect(() =>
      S3Store.fromUrl("s3://b", { fetch, env: { ...env, S3_ENDPOINT: "https://minio.internal" } }),
    ).toThrow(/not sent to https:\/\/minio\.internal/);
    expect(seen).toEqual([]);
    await S3Store.fromUrl("s3://b", {
      endpoint: "https://bucket.vpce-0a1b.s3.us-east-1.vpce.amazonaws.com",
      fetch,
      env,
    }).get("k");
    expect(seen.at(-1) && keyId(seen.at(-1) as Seen)).toBe("ASIA1");
  });

  it("refuses to start with no keys and no role to ask, and never asks one for r2://", () => {
    const fetch = async () => new Response();
    expect(() =>
      S3Store.fromUrl("s3://b", { fetch, env: { AWS_EC2_METADATA_DISABLED: "true" } }),
    ).toThrow(/ECS task role, EKS Pod Identity, or EC2 instance role/);
    expect(() =>
      S3Store.fromUrl("r2://b", {
        accountId: "a",
        fetch,
        env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task-1" },
      }),
    ).toThrow(/R2_ACCESS_KEY_ID/);
  });

  it("refuses half-set env keys instead of falling through to a role, and never mixes AWS_SESSION_TOKEN into S3_* or R2_* keys", async () => {
    const { fetch, seen } = fakeFetch(() => new Response(null, { status: 404 }));
    expect(() =>
      S3Store.fromUrl("s3://b", { fetch, env: { AWS_ACCESS_KEY_ID: "AKIAONLY" } }),
    ).toThrow(/AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/);
    expect(() => S3Store.fromUrl("s3://b", { fetch, env: { S3_ACCESS_KEY_ID: "S3ONLY" } })).toThrow(
      /S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY/,
    );

    await S3Store.fromUrl("s3://b", {
      fetch,
      env: {
        S3_ACCESS_KEY_ID: "S3ID",
        S3_SECRET_ACCESS_KEY: "S3SEC",
        AWS_SESSION_TOKEN: "unrelated-aws-token",
      },
    }).get("k");
    expect(seen.at(-1)?.headers["x-amz-security-token"]).toBeUndefined();

    await S3Store.fromUrl("r2://b", {
      accountId: "acct",
      fetch,
      env: {
        R2_ACCESS_KEY_ID: "R2ID",
        R2_SECRET_ACCESS_KEY: "R2SEC",
        AWS_SESSION_TOKEN: "unrelated-aws-token",
      },
    }).get("k");
    expect(seen.at(-1)?.headers["x-amz-security-token"]).toBeUndefined();
  });
});

describe("S3Store conditional writes", () => {
  it("returns the etag with the object and from a PUT", async () => {
    const { fetch } = fakeFetch(({ method }) =>
      method === "GET"
        ? new Response("hi", { headers: { etag: '"abc"' } })
        : new Response(null, { headers: { etag: 'W/"def"' } }),
    );
    const store = S3Store.fromUrl("s3://b", { credentials, fetch });
    expect((await store.get("k"))?.etag).toBe("abc");
    expect(await store.put("k", new Uint8Array())).toEqual({ etag: "def" });
  });

  it("sends If-None-Match and If-Match (quoted), signed with the request", async () => {
    const { fetch, seen } = fakeFetch(() => new Response(null));
    const store = S3Store.fromUrl("s3://b", { credentials, fetch });
    await store.put("a", new Uint8Array(), { ifNoneMatch: "*" });
    await store.put("b", new Uint8Array(), { ifMatch: "abc" });
    await store.delete("c", { ifMatch: "def" });
    await store.put("d", new Uint8Array());
    expect(seen[0]?.headers["if-none-match"]).toBe("*");
    expect(seen[0]?.headers.authorization).toContain("if-none-match");
    expect(seen[1]?.headers["if-match"]).toBe('"abc"');
    expect(seen[2]?.headers["if-match"]).toBe('"def"');
    expect(seen[3]?.headers["if-match"]).toBeUndefined();
    expect(seen[3]?.headers["if-none-match"]).toBeUndefined();
  });

  it("turns 412, and S3's 409 ConditionalRequestConflict, into PreconditionFailed", async () => {
    const answers = [
      new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 }),
      new Response("<Error><Code>ConditionalRequestConflict</Code></Error>", { status: 409 }),
      new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 }),
      new Response("<Error><Code>OperationAborted</Code></Error>", { status: 409 }),
    ];
    const { fetch } = fakeFetch(() => answers.shift() as Response);
    const store = S3Store.fromUrl("s3://b", { credentials, fetch });
    await expect(store.put("k", new Uint8Array(), { ifNoneMatch: "*" })).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
    await expect(store.put("k", new Uint8Array(), { ifMatch: "x" })).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
    await expect(store.delete("k", { ifMatch: "x" })).rejects.toBeInstanceOf(PreconditionFailed);
    const other = await store.put("k", new Uint8Array()).catch((e: unknown) => e);
    expect(other).toBeInstanceOf(StoreError);
    expect(other).not.toBeInstanceOf(PreconditionFailed);
  });

  it("reads S3's 404 NoSuchKey on an If-Match PUT as a failed condition, and only then", async () => {
    const answers = [
      new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 }),
      new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 }),
    ];
    const { fetch } = fakeFetch(() => answers.shift() as Response);
    const store = S3Store.fromUrl("s3://b", { credentials, fetch });
    await expect(store.put("k", new Uint8Array(), { ifMatch: "x" })).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
    const plain = await store.put("k", new Uint8Array()).catch((e: unknown) => e);
    expect(plain).toBeInstanceOf(StoreError);
    expect(plain).not.toBeInstanceOf(PreconditionFailed);
  });

  it("runs read-modify-write against a bucket that honours the conditions", async () => {
    const bucket = new Map<string, Uint8Array>();
    const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");
    const fetch = async (input: string, init?: RequestInit) => {
      const key = new URL(input).pathname;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const current = bucket.get(key);
      const tag = current ? `"${md5(current)}"` : undefined;
      if (init?.method === "GET") {
        return current
          ? new Response(current as BodyInit, { headers: { etag: tag as string } })
          : new Response(null, { status: 404 });
      }
      if (headers["if-none-match"] === "*" && current) return new Response(null, { status: 412 });
      if (headers["if-match"] !== undefined && headers["if-match"] !== tag) {
        return new Response(null, { status: 412 });
      }
      await new Promise((r) => setTimeout(r, Math.random() * 2));
      const body = new Uint8Array(init?.body as Uint8Array);
      // Re-check after the delay, as a bucket applies the condition atomically.
      const now = bucket.get(key);
      if ((now ? `"${md5(now)}"` : undefined) !== tag) return new Response(null, { status: 412 });
      bucket.set(key, body);
      return new Response(null, { headers: { etag: `"${md5(body)}"` } });
    };
    const store = S3Store.fromUrl("s3://b", { credentials, fetch, endpoint: "http://s3.test" });
    const dec = (b?: Uint8Array) => (b ? new TextDecoder().decode(b) : "0");
    await Promise.all(
      Array.from({ length: 8 }, () =>
        updateObject(
          store,
          "n",
          (current) => new TextEncoder().encode(String(Number(dec(current?.body)) + 1)),
          { retries: 50, sleep: () => new Promise((r) => setTimeout(r, Math.random() * 2)) },
        ),
      ),
    );
    expect(dec((await store.get("n"))?.body)).toBe("8");
  });
});

describe("publishObject on S3 under SSE-KMS", () => {
  it("reads a write back when S3's ETag is 32 hex digits that are not the MD5", async () => {
    // S3's answer for an object encrypted with a KMS key: its ETag is not the body's MD5.
    const KMS_ETAG = "db00d9567d7828e49057b66a261a2807";
    let stored: Uint8Array | undefined;
    const kms = { "x-amz-server-side-encryption": "aws:kms", etag: `"${KMS_ETAG}"` };
    const fetch = async (_input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      seen.push(method);
      if (method === "PUT") {
        stored = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
        return new Response(null, { headers: kms });
      }
      if (!stored) return new Response(null, { status: 404 });
      if (method === "HEAD") {
        return new Response(null, {
          headers: { ...kms, "content-length": String(stored.length) },
        });
      }
      return new Response(stored as BodyInit, { headers: kms });
    };
    const seen: string[] = [];
    const store = S3Store.fromUrl("s3://b/p", { region: "us-east-1", credentials, fetch });
    const body = gzipJsonDeterministic({ trace: "a trace" });
    expect(createHash("md5").update(body).digest("hex")).not.toBe(KMS_ETAG);
    expect((await publishObject(store, "t.json.gz", body, "application/gzip")).outcome).toBe(
      "written",
    );
    // Read what is there, write, then verify: the ETag says nothing, so read it back.
    expect(seen).toEqual(["GET", "PUT", "HEAD", "GET"]);
  });
});

describe("S3Store object versions", () => {
  it("lists versions and delete markers with prefix stripping and pagination markers", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <ListVersionsResult>
        <IsTruncated>true</IsTruncated>
        <NextKeyMarker>p/owners/a/sessions/s1/trace.1.json.gz</NextKeyMarker>
        <NextVersionIdMarker>v2</NextVersionIdMarker>
        <Version>
          <Key>p/owners/a/sessions/s1/metadata.json</Key>
          <VersionId>v3</VersionId>
          <IsLatest>true</IsLatest>
        </Version>
        <Version>
          <Key>p/owners/a/sessions/s1/metadata.json</Key>
          <VersionId>v1</VersionId>
          <IsLatest>false</IsLatest>
        </Version>
        <DeleteMarker>
          <Key>p/owners/a/sessions/s1/trace.1.json.gz</Key>
          <VersionId>v2</VersionId>
          <IsLatest>true</IsLatest>
        </DeleteMarker>
      </ListVersionsResult>`;
    const { fetch, seen } = fakeFetch(() => new Response(xml));
    const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
    const page = await store.listVersions("owners/a/sessions/s1/", {
      keyMarker: "owners/a/sessions/s1/a",
      versionIdMarker: "v0",
      limit: 50,
    });
    expect(page).toEqual({
      versions: [
        {
          key: "owners/a/sessions/s1/metadata.json",
          versionId: "v3",
          isLatest: true,
          deleteMarker: false,
        },
        {
          key: "owners/a/sessions/s1/metadata.json",
          versionId: "v1",
          isLatest: false,
          deleteMarker: false,
        },
        {
          key: "owners/a/sessions/s1/trace.1.json.gz",
          versionId: "v2",
          isLatest: true,
          deleteMarker: true,
        },
      ],
      truncated: true,
      nextKeyMarker: "owners/a/sessions/s1/trace.1.json.gz",
      nextVersionIdMarker: "v2",
    });
    const url = new URL(seen[0]?.url as string);
    expect(url.searchParams.has("versions")).toBe(true);
    expect(url.searchParams.get("prefix")).toBe("p/owners/a/sessions/s1/");
    expect(url.searchParams.get("max-keys")).toBe("50");
    expect(url.searchParams.get("key-marker")).toBe("p/owners/a/sessions/s1/a");
    expect(url.searchParams.get("version-id-marker")).toBe("v0");
  });

  it("deletes a specific object version and distinguishes 204 from 404", async () => {
    const { fetch, seen } = fakeFetch(({ url }) =>
      url.includes("versionId=gone")
        ? new Response(null, { status: 404 })
        : new Response(null, { status: 204 }),
    );
    const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
    expect(await store.deleteVersion("owners/a/sessions/s1/trace.1.json.gz", "v1+abc/def")).toBe(
      "deleted",
    );
    expect(await store.deleteVersion("owners/a/sessions/s1/trace.1.json.gz", "gone")).toBe(
      "not_found",
    );
    expect(seen[0]?.method).toBe("DELETE");
    const first = new URL(seen[0]?.url as string);
    expect(first.pathname).toBe("/p/owners/a/sessions/s1/trace.1.json.gz");
    expect(first.searchParams.get("versionId")).toBe("v1+abc/def");
  });

  it("decodes XML entities only once in ListObjectVersions keys and markers", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <ListVersionsResult>
        <IsTruncated>false</IsTruncated>
        <Version>
          <Key>p/owners/a/sessions/s1/notes&amp;amp;details.txt</Key>
          <VersionId>v1</VersionId>
          <IsLatest>true</IsLatest>
        </Version>
        <Version>
          <Key>p/owners/a/sessions/s1/tag&amp;lt;/Key&amp;gt;x</Key>
          <VersionId>v2</VersionId>
          <IsLatest>true</IsLatest>
        </Version>
      </ListVersionsResult>`;
    const { fetch } = fakeFetch(() => new Response(xml));
    const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
    const page = await store.listVersions("owners/a/sessions/s1/");
    expect(page.versions.map((v) => v.key)).toEqual([
      "owners/a/sessions/s1/notes&amp;details.txt",
      "owners/a/sessions/s1/tag&lt;/Key&gt;x",
    ]);
  });

  it("rejects keys with literal dot segments before sending any DELETE", async () => {
    const { fetch, seen } = fakeFetch(() => new Response(null, { status: 204 }));
    const store = S3Store.fromUrl("s3://b/p", {
      endpoint: "http://127.0.0.1:9000",
      credentials,
      fetch,
    });
    await expect(
      store.deleteVersion("owners/a/sessions/s1/../s2/trace.json.gz", "null"),
    ).rejects.toBeInstanceOf(StoreError);
    await expect(
      store.deleteVersion("owners/a/sessions/s1/./trace.json.gz", "v1"),
    ).rejects.toBeInstanceOf(StoreError);
    await expect(store.deleteVersion("owners/a/sessions/s1/..", "v1")).rejects.toBeInstanceOf(
      StoreError,
    );
    expect(seen).toHaveLength(0);
  });

  it("rejects truncated ListObjectVersions XML missing NextKeyMarker", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <ListVersionsResult>
        <IsTruncated>true</IsTruncated>
        <Version>
          <Key>p/owners/a/sessions/s1/metadata.json</Key>
          <VersionId>v1</VersionId>
          <IsLatest>true</IsLatest>
        </Version>
      </ListVersionsResult>`;
    const { fetch } = fakeFetch(() => new Response(xml));
    const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
    await expect(store.listVersions("owners/a/sessions/s1/")).rejects.toBeInstanceOf(StoreError);
  });

  it("rejects truncated ListObjectVersions XML missing NextVersionIdMarker", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <ListVersionsResult>
        <IsTruncated>true</IsTruncated>
        <NextKeyMarker>p/owners/a/sessions/s1/metadata.json</NextKeyMarker>
        <Version>
          <Key>p/owners/a/sessions/s1/metadata.json</Key>
          <VersionId>v1</VersionId>
          <IsLatest>true</IsLatest>
        </Version>
      </ListVersionsResult>`;
    const { fetch } = fakeFetch(() => new Response(xml));
    const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
    await expect(store.listVersions("owners/a/sessions/s1/")).rejects.toBeInstanceOf(StoreError);
  });

  it("rejects interrupted HTTP 200 ListObjectVersions bodies and embedded errors", async () => {
    const badBodies = [
      // Interrupted right after IsTruncated (no closing root element).
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated>`,
      // Interrupted mid-Version block.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>p/owners/a/sessions/s1/metadata.json</Key>`,
      // Unclosed Version inside closed root.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>p/owners/a/sessions/s1/metadata.json</Key></ListVersionsResult>`,
      // Mid-stream S3 200 Error element.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Error><Code>InternalError</Code><Message>boom</Message></Error></ListVersionsResult>`,
    ];
    for (const xml of badBodies) {
      const { fetch } = fakeFetch(() => new Response(xml, { status: 200 }));
      const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
      await expect(store.listVersions("owners/a/sessions/s1/")).rejects.toBeInstanceOf(StoreError);
    }
  });

  it("rejects Version or DeleteMarker entries missing or invalid IsLatest", async () => {
    const missingVersionIsLatest = `<?xml version="1.0" encoding="UTF-8"?>
      <ListVersionsResult>
        <IsTruncated>false</IsTruncated>
        <Version>
          <Key>p/owners/a/sessions/s1/metadata.json</Key>
          <VersionId>v1</VersionId>
        </Version>
      </ListVersionsResult>`;
    const missingMarkerIsLatest = `<?xml version="1.0" encoding="UTF-8"?>
      <ListVersionsResult>
        <IsTruncated>false</IsTruncated>
        <DeleteMarker>
          <Key>p/owners/a/sessions/s1/trace.1.json.gz</Key>
          <VersionId>dm1</VersionId>
        </DeleteMarker>
      </ListVersionsResult>`;
    const invalidIsLatest = `<?xml version="1.0" encoding="UTF-8"?>
      <ListVersionsResult>
        <IsTruncated>false</IsTruncated>
        <Version>
          <Key>p/owners/a/sessions/s1/metadata.json</Key>
          <VersionId>v1</VersionId>
          <IsLatest>yes</IsLatest>
        </Version>
      </ListVersionsResult>`;
    for (const xml of [missingVersionIsLatest, missingMarkerIsLatest, invalidIsLatest]) {
      const { fetch } = fakeFetch(() => new Response(xml));
      const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
      await expect(store.listVersions("owners/a/sessions/s1/")).rejects.toBeInstanceOf(StoreError);
    }
  });

  it("rejects ListObjectVersions keys outside the store prefix", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <ListVersionsResult>
        <IsTruncated>false</IsTruncated>
        <Version>
          <Key>other/owners/a/sessions/s1/metadata.json</Key>
          <VersionId>v1</VersionId>
          <IsLatest>true</IsLatest>
        </Version>
      </ListVersionsResult>`;
    const { fetch } = fakeFetch(() => new Response(xml));
    const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
    await expect(store.listVersions("owners/a/sessions/s1/")).rejects.toBeInstanceOf(StoreError);
  });

  it("tags AccessDenied with aws-s3 only for AWS endpoints and s3-compatible otherwise", async () => {
    const denied = () =>
      new Response("<Error><Code>AccessDenied</Code><Message>denied</Message></Error>", {
        status: 403,
      });
    const awsStore = S3Store.fromUrl("s3://b", {
      credentials,
      env: {},
      fetch: async () => denied(),
    });
    const awsErr = (await awsStore
      .listVersions("owners/a/")
      .catch((e: unknown) => e)) as AccessDenied;
    expect(awsErr).toBeInstanceOf(AccessDenied);
    expect(awsErr.provider).toBe("aws-s3");

    const compatStore = S3Store.fromUrl("s3://b", {
      endpoint: "http://127.0.0.1:9000",
      credentials,
      fetch: async () => denied(),
    });
    const compatErr = (await compatStore
      .deleteVersion("owners/a/k", "v1")
      .catch((e: unknown) => e)) as AccessDenied;
    expect(compatErr).toBeInstanceOf(AccessDenied);
    expect(compatErr.provider).toBe("s3-compatible");
  });

  it("maps 403 to AccessDenied with list_versions / delete_version operations", async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response("<Error><Code>AccessDenied</Code><Message>denied</Message></Error>", {
          status: 403,
        }),
    );
    const store = S3Store.fromUrl("s3://b", { credentials, fetch });
    const listErr = await store.listVersions("owners/a/").catch((e: unknown) => e);
    expect(listErr).toBeInstanceOf(AccessDenied);
    expect((listErr as AccessDenied).operation).toBe("list_versions");
    expect((listErr as AccessDenied).key).toBe("owners/a/");

    const delErr = await store.deleteVersion("owners/a/k", "v1").catch((e: unknown) => e);
    expect(delErr).toBeInstanceOf(AccessDenied);
    expect((delErr as AccessDenied).operation).toBe("delete_version");
    expect((delErr as AccessDenied).key).toBe("owners/a/k");
  });

  it("accepts the extra scalar fields MinIO and Ceph RGW put in version listings", async () => {
    // MinIO puts ETag, Size and StorageClass on delete markers; Ceph RGW adds Type to versions.
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
        <Name>b</Name><Prefix>p/owners/a/sessions/s1/</Prefix><KeyMarker></KeyMarker>
        <VersionIdMarker></VersionIdMarker><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>
        <Version>
          <Key>p/owners/a/sessions/s1/metadata.json</Key><VersionId>v2</VersionId>
          <IsLatest>true</IsLatest><LastModified>2026-12-05T00:00:00.000Z</LastModified>
          <ETag>&quot;abc&quot;</ETag><Size>12</Size><StorageClass>STANDARD</StorageClass>
          <Type>Normal</Type>
          <Owner><ID>o</ID><DisplayName>o</DisplayName></Owner>
        </Version>
        <DeleteMarker>
          <Key>p/owners/a/sessions/s1/trace.1.json.gz</Key><VersionId>v3</VersionId>
          <IsLatest>true</IsLatest><LastModified>2026-12-05T00:00:00.000Z</LastModified>
          <ETag></ETag><Size>0</Size><StorageClass>STANDARD</StorageClass>
          <Owner><ID>o</ID><DisplayName>o</DisplayName></Owner>
        </DeleteMarker>
      </ListVersionsResult>`;
    const { fetch } = fakeFetch(() => new Response(xml));
    const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
    const page = await store.listVersions("owners/a/sessions/s1/");
    expect(page.versions).toEqual([
      expect.objectContaining({
        key: "owners/a/sessions/s1/metadata.json",
        versionId: "v2",
        isLatest: true,
        deleteMarker: false,
      }),
      expect.objectContaining({
        key: "owners/a/sessions/s1/trace.1.json.gz",
        versionId: "v3",
        isLatest: true,
        deleteMarker: true,
      }),
    ]);
  });

  it("rejects namespace-prefixed elements, mismatched or unbalanced tags, and unexpected structure", async () => {
    const badBodies = [
      // Namespace-prefixed Version element (must fail closed, never return 0 versions).
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated><s3:Version><s3:Key>p/owners/a/sessions/s1/metadata.json</s3:Key><s3:VersionId>v1</s3:VersionId><s3:IsLatest>true</s3:IsLatest></s3:Version></ListVersionsResult>`,
      // Namespace-prefixed root element.
      `<?xml version="1.0" encoding="UTF-8"?><s3:ListVersionsResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><s3:IsTruncated>false</s3:IsTruncated></s3:ListVersionsResult>`,
      // Namespace-prefixed child inside Version.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><s3:Key>p/owners/a/sessions/s1/metadata.json</s3:Key><VersionId>v1</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`,
      // Mismatched tag inside ListVersionsResult.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><Name>b</Wrong><IsTruncated>false</IsTruncated></ListVersionsResult>`,
      // Mismatched Version/DeleteMarker closing tag.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>p/owners/a/sessions/s1/metadata.json</Key><VersionId>v1</VersionId><IsLatest>true</IsLatest></DeleteMarker></ListVersionsResult>`,
      // Interleaved/crossed tags.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>p/owners/a/sessions/s1/metadata.json</Version></Key></ListVersionsResult>`,
      // Unexpected sibling element.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Unexpected>foo</Unexpected></ListVersionsResult>`,
      // Unexpected CommonPrefixes element (grouped keys not enumerated).
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>p/owners/a/</Prefix></CommonPrefixes></ListVersionsResult>`,
      // Nested element inside leaf Key.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key><Nested>p/k</Nested></Key><VersionId>v1</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`,
      // Stray non-whitespace text directly in ListVersionsResult.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated>stray</ListVersionsResult>`,
      // Self-closing Version element.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version/></ListVersionsResult>`,
    ];
    for (const xml of badBodies) {
      const { fetch } = fakeFetch(() => new Response(xml, { status: 200 }));
      const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
      await expect(store.listVersions("owners/a/sessions/s1/"), xml).rejects.toBeInstanceOf(
        StoreError,
      );
    }
  });

  it("rejects bare ampersands and undeclared entities in ListObjectVersions character data while decoding valid entities once", async () => {
    const validXml = `<?xml version="1.0" encoding="UTF-8"?>
      <ListVersionsResult>
        <IsTruncated>false</IsTruncated>
        <Version>
          <Key>p/owners/a/sessions/s1/&amp;&lt;&gt;&quot;&apos;&#38;&#x26;&amp;lt;.txt</Key>
          <VersionId>v1</VersionId>
          <IsLatest>true</IsLatest>
        </Version>
      </ListVersionsResult>`;
    const okFetch = fakeFetch(() => new Response(validXml, { status: 200 }));
    const okStore = S3Store.fromUrl("s3://b/p", { credentials, fetch: okFetch.fetch });
    const page = await okStore.listVersions("owners/a/sessions/s1/");
    expect(page.versions[0]?.key).toBe(`owners/a/sessions/s1/&<>"'&&&lt;.txt`);

    const badEntities = [
      // Bare ampersand in Key.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>p/owners/a/sessions/s1/a&b</Key><VersionId>v1</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`,
      // Trailing bare ampersand.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>p/owners/a/sessions/s1/a&</Key><VersionId>v1</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`,
      // Undeclared named entity.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>p/owners/a/sessions/s1/a&nbsp;b</Key><VersionId>v1</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`,
      // Wrong-case predefined entity.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>p/owners/a/sessions/s1/a&AMP;b</Key><VersionId>v1</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`,
      // Out-of-range numeric character reference.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>p/owners/a/sessions/s1/a&#x110000;b</Key><VersionId>v1</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`,
      // Bare ampersand in Name.
      `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><Name>a&b</Name><IsTruncated>false</IsTruncated></ListVersionsResult>`,
    ];
    for (const xml of badEntities) {
      const { fetch } = fakeFetch(() => new Response(xml, { status: 200 }));
      const store = S3Store.fromUrl("s3://b/p", { credentials, fetch });
      await expect(store.listVersions("owners/a/sessions/s1/"), xml).rejects.toBeInstanceOf(
        StoreError,
      );
    }
  });

  it("maps 501 NotImplemented on s3:// compatible endpoints to StoreUnsupported", async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response(
          "<Error><Code>NotImplemented</Code><Message>not implemented</Message></Error>",
          {
            status: 501,
          },
        ),
    );
    const store = S3Store.fromUrl("s3://b", {
      endpoint: "http://127.0.0.1:9000",
      credentials,
      fetch,
    });
    await expect(store.listVersions("owners/a/")).rejects.toBeInstanceOf(StoreUnsupported);
    await expect(store.deleteVersion("owners/a/k", "v1")).rejects.toBeInstanceOf(StoreUnsupported);
  });

  it("refuses r2:// version operations by scheme before any HTTP request, even with a custom endpoint", async () => {
    const { fetch, seen } = fakeFetch(() => new Response("<ListVersionsResult/>", { status: 200 }));
    const store = S3Store.fromUrl("r2://b", {
      endpoint: "http://127.0.0.1:9000",
      credentials,
      fetch,
    });
    await expect(store.listVersions("owners/a/")).rejects.toBeInstanceOf(StoreUnsupported);
    await expect(store.deleteVersion("owners/a/k", "v1")).rejects.toBeInstanceOf(StoreUnsupported);
    expect(seen).toHaveLength(0);
  });

  it("parses s3:// and r2:// URLs and rejects other schemes", () => {
    expect(parseS3Url("s3://b/p/q/")).toEqual({ scheme: "s3", bucket: "b", prefix: "p/q" });
    expect(parseS3Url("r2://b")).toEqual({ scheme: "r2", bucket: "b", prefix: "" });
    expect(() => parseS3Url("gs://b")).toThrow();
  });

  it("treats a 403 as missing only when listing that key is allowed and finds nothing", async () => {
    const denied = () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    const listing = (keys: string[]) =>
      new Response(
        `<ListBucketResult><IsTruncated>false</IsTruncated>${keys
          .map((k) => `<Contents><Key>${k}</Key></Contents>`)
          .join("")}</ListBucketResult>`,
      );
    const makeStore = (respond: (url: URL) => Response) =>
      S3Store.fromUrl("s3://b/seshi", {
        endpoint: "http://s3.test",
        region: "us-east-1",
        credentials,
        fetch: fakeFetch((req) => respond(new URL(req.url))).fetch,
      });

    const missing = makeStore((u) => (u.searchParams.has("list-type") ? listing([]) : denied()));
    expect(await missing.get("owners/alice/x.json")).toBeNull();
    expect(await missing.stat("owners/alice/x.json")).toBeNull();

    const bothDenied = makeStore(() => denied());
    await expect(bothDenied.get("owners/bob/x.json")).rejects.toBeInstanceOf(AccessDenied);

    const present = makeStore((u) =>
      u.searchParams.has("list-type") ? listing(["seshi/owners/bob/x.json"]) : denied(),
    );
    await expect(present.stat("owners/bob/x.json")).rejects.toBeInstanceOf(AccessDenied);
  });

  it("keeps a 403 whose check listing fails another way, saying the check failed and why", async () => {
    const store = (listing: () => Response | Promise<Response>) =>
      S3Store.fromUrl("s3://b/seshi", {
        endpoint: "http://s3.test",
        region: "us-east-1",
        credentials,
        fetch: async (input: string) =>
          new URL(input).searchParams.has("list-type")
            ? listing()
            : new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
      });
    const slow = store(() => new Response("<Error><Code>SlowDown</Code></Error>", { status: 503 }));
    const offline = store(() => {
      throw new TypeError("fetch failed");
    });
    const html = store(() => new Response("<html><body>Sign in</body></html>"));
    for (const [s, why] of [
      [slow, /SlowDown/],
      [offline, /fetch failed/],
      [html, /invalid ListObjectsV2 response/],
    ] as const) {
      for (const [operation, read] of [
        ["read", () => s.get("owners/c/x.json")],
        ["stat", () => s.stat("owners/c/x.json")],
      ] as const) {
        const err = await read().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AccessDenied);
        expect((err as AccessDenied).operation).toBe(operation);
        expect((err as Error).message).toMatch(
          new RegExp(`^${operation} owners/c/x\\.json: access denied`),
        );
        expect((err as Error).message).toContain("or missing: checking which failed:");
        expect((err as AccessDenied).unsettled).toMatch(why);
      }
    }
  });
});
