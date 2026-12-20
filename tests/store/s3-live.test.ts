/** Runs only against a real S3-compatible endpoint or live AWS S3 bucket, given by environment:
 *
 *   # Static keys (RustFS, MinIO, Garage, R2, or AWS S3 with keys):
 *   SESHI_TEST_S3_BUCKET=seshi-test
 *   SESHI_TEST_S3_ACCESS_KEY=...
 *   SESHI_TEST_S3_SECRET_KEY=...
 *   SESHI_TEST_S3_ENDPOINT=http://127.0.0.1:9000   # omit for AWS S3
 *   SESHI_TEST_S3_REGION=us-east-1                 # optional
 *   SESHI_TEST_S3_SESSION_TOKEN=...                # optional
 *
 *   # Ambient AWS IAM role (EC2 IMDSv2, ECS task role, or EKS Pod Identity):
 *   SESHI_TEST_S3_BUCKET=my-aws-bucket
 *   SESHI_TEST_S3_REGION=us-west-2
 *   SESHI_TEST_S3_USE_ROLE=1
 *
 * The bucket must exist. It crosses packages (the store and the pipeline over it), so it lives in
 * tests/ (X3.6). */

import type { NormalizedRecord } from "@seshi/model";
import { getSession, getTrace, ingest, tombstone } from "@seshi/pipeline";
import {
  getBytes,
  PreconditionFailed,
  readChanges,
  S3Store,
  storageTest,
  updateObject,
} from "@seshi/store";
import { describe, expect, it } from "vitest";
import { golden } from "../tooling/testdata";

const endpoint = process.env.SESHI_TEST_S3_ENDPOINT;
const bucket = process.env.SESHI_TEST_S3_BUCKET;
const region = process.env.SESHI_TEST_S3_REGION;
const accessKeyId = process.env.SESHI_TEST_S3_ACCESS_KEY;
const secretAccessKey = process.env.SESHI_TEST_S3_SECRET_KEY;
const sessionToken = process.env.SESHI_TEST_S3_SESSION_TOKEN;
const useRole = process.env.SESHI_TEST_S3_USE_ROLE === "1";
if (useRole && (accessKeyId || secretAccessKey)) {
  throw new Error(
    "SESHI_TEST_S3_USE_ROLE=1 cannot be combined with SESHI_TEST_S3_ACCESS_KEY / SESHI_TEST_S3_SECRET_KEY",
  );
}
const staticConfigured = Boolean(!useRole && bucket && accessKeyId && secretAccessKey);
const roleConfigured = Boolean(bucket && useRole);
const configured = staticConfigured || roleConfigured;

/** Forward only AWS role/metadata/region env vars in role mode so ambient static AWS_* / S3_*
 * keys in the shell can never silently satisfy a role-mode test run. */
function awsRoleEnv(): Record<string, string | undefined> {
  const keys = [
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
  return Object.fromEntries(keys.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
}
// `S3Store` signs its own requests over `fetch` on every runtime (Bun.S3Client cannot send
// If-Match / If-None-Match); the global fetch and an explicit one should agree.
const clients = [
  { name: "global fetch", fetch: undefined },
  { name: "explicit fetch", fetch: (input: string, init?: RequestInit) => fetch(input, init) },
];

const records = golden<Record<string, unknown>[]>("claude-basic.records.json").map(
  ({ llm_call: _, ...record }) => record as unknown as NormalizedRecord,
);

describe.skipIf(!configured).each(clients)(
  "S3Store over $name against a live endpoint",
  (client) => {
    const prefix = `test-${client.name.replace(/\W/g, "")}-${Date.now().toString(36)}`;
    const store = () =>
      S3Store.fromUrl(`s3://${bucket}/${prefix}`, {
        ...(endpoint ? { endpoint } : {}),
        ...(region ? { region } : {}),
        ...(staticConfigured
          ? {
              credentials: {
                accessKeyId: accessKeyId as string,
                secretAccessKey: secretAccessKey as string,
                ...(sessionToken ? { sessionToken } : {}),
              },
            }
          : { env: awsRoleEnv() }),
        fetch: client.fetch,
      });

    it("passes the serverless storage test (F11): conditional uploads and deletes", async () => {
      const result = await storageTest(store(), "alice");
      expect(result.steps.filter((step) => !step.ok)).toEqual([]);
      expect(result).toMatchObject({ conditionalWrites: true, conditionalDelete: true });
      expect((await store().list("owners/alice/")).keys).toEqual([]);
    });

    it("round-trips objects, stats with a matching etag, lists and deletes", async () => {
      const s = store();
      const body = new TextEncoder().encode("hello");
      const put = await s.put("a/b.txt", body, { contentType: "text/plain" });
      expect(put.etag).toBeTruthy();
      expect(await s.get("a/b.txt")).toEqual({ body, etag: put.etag });
      expect(await s.stat("a/b.txt")).toEqual({
        size: 5,
        etag: put.etag,
        modified: expect.any(String),
      });
      expect(await getBytes(s, "a/missing")).toBeNull();
      expect(await s.stat("a/missing")).toBeNull();
      await s.put("a/c.txt", body);
      expect((await s.list("a/")).keys).toEqual(["a/b.txt", "a/c.txt"]);
      expect((await s.list("a/", { startAfter: "a/b.txt" })).keys).toEqual(["a/c.txt"]);
      await s.delete("a/b.txt");
      await s.delete("a/b.txt");
      expect(await getBytes(s, "a/b.txt")).toBeNull();
    });

    it("honours If-None-Match and If-Match on PUT (X6.5)", async () => {
      const s = store();
      const enc = (v: string) => new TextEncoder().encode(v);
      const created = await s.put("c/k", enc("one"), { ifNoneMatch: "*" });
      await expect(s.put("c/k", enc("two"), { ifNoneMatch: "*" })).rejects.toBeInstanceOf(
        PreconditionFailed,
      );
      await s.put("c/k", enc("two"), { ifMatch: created.etag });
      await expect(s.put("c/k", enc("three"), { ifMatch: created.etag })).rejects.toBeInstanceOf(
        PreconditionFailed,
      );
      await Promise.all(
        Array.from({ length: 4 }, () =>
          updateObject(s, "c/n", (cur) =>
            enc(String(Number(cur ? new TextDecoder().decode(cur.body) : "0") + 1)),
          ),
        ),
      );
      expect(new TextDecoder().decode((await getBytes(s, "c/n")) as Uint8Array)).toBe("4");
    });

    it("ingests, dedupes, tails the change feed and tombstones", async () => {
      const s = store();
      const meta = { session_id: "s3-sess", format: "claude", project: "github.com/acme/widget" };
      const first = await ingest({ store: s, owner: "acme", records, metadata: meta });
      expect(first.status).toBe("stored");
      const again = await ingest({ store: s, owner: "acme", records, metadata: meta });
      expect(again.status).toBe("duplicate");
      expect(await getTrace(s, "acme", first.archive_id, first.content_hash)).toMatchObject({
        content_hash: first.content_hash,
      });
      expect((await readChanges(s, "acme")).entries.map((e) => e.entry.kind)).toEqual([
        "published",
      ]);
      expect(
        await tombstone({ store: s, owner: "acme", format: "claude", session_id: "s3-sess" }),
      ).toEqual({
        removed: 1,
      });
      expect((await getSession(s, "acme", "claude", "s3-sess"))?.status).toBe("redacted");
    });
  },
);
