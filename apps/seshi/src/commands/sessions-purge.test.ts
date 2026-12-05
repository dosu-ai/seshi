import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import { PurgeIncompleteError, StoreSeshi } from "@seshi/pipeline";
import {
  AccessDenied,
  archiveId,
  ensureLayout,
  FsStore,
  readMetadata,
  S3Store,
  StoreUnsupported,
} from "@seshi/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ServerBackend } from "../backend";
import { EXIT } from "../cli/exit";
import { Refused } from "../cli/failures";
import { main } from "../main";
import { refusalOf, refusedMessage } from "../serverless/refusal";
import { rmAdvice } from "./sessions";

const formats = new FormatRegistry([...BUILTIN_FORMATS]);
const ts = "2026-09-01T00:00:00Z";
const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
const TRANSCRIPT =
  line({ role: "meta", source: "trajectory" }) +
  line({ role: "user", content: `debug secret ${"x".repeat(600)}`, timestamp: ts }) +
  line({ role: "assistant", content: "checked", timestamp: ts });

function xmlEscape(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

interface FakeVersion {
  versionId: string;
  deleteMarker: boolean;
  body?: Uint8Array;
  etag?: string;
}

/** Minimal HTTP S3 server with versioning enabled, honoring per-key-id policies:
 * `ADMIN` has full access; `MEMBER` lacks ListBucketVersions and DeleteObjectVersion;
 * `LISTONLY` has ListBucketVersions but lacks DeleteObjectVersion. */
function startFakeVersionedS3() {
  const objects = new Map<string, FakeVersion[]>();
  let seq = 0;

  const live = (key: string) => {
    const top = objects.get(key)?.at(-1);
    return top && !top.deleteMarker ? top : undefined;
  };
  const keyIdOf = (req: Request) =>
    /Credential=([^/]+)\//.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  const denied = () =>
    new Response("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>", {
      status: 403,
      headers: { "content-type": "application/xml" },
    });

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const parts = url.pathname.replace(/^\/+/, "").split("/");
      const bucket = parts[0] ?? "";
      const key = parts.slice(1).map(decodeURIComponent).join("/");
      const accessKey = keyIdOf(req);

      // ListObjectVersions: GET /<bucket>?versions...
      if (req.method === "GET" && key === "" && url.searchParams.has("versions")) {
        if (accessKey === "MEMBER") return denied();
        const prefix = url.searchParams.get("prefix") ?? "";
        const items: string[] = [];
        for (const k of [...objects.keys()].sort()) {
          if (!k.startsWith(prefix)) continue;
          const history = objects.get(k) ?? [];
          for (let i = history.length - 1; i >= 0; i--) {
            const v = history[i] as FakeVersion;
            const latest = i === history.length - 1 ? "true" : "false";
            if (v.deleteMarker) {
              items.push(
                `<DeleteMarker><Key>${xmlEscape(k)}</Key><VersionId>${xmlEscape(v.versionId)}</VersionId><IsLatest>${latest}</IsLatest></DeleteMarker>`,
              );
            } else {
              items.push(
                `<Version><Key>${xmlEscape(k)}</Key><VersionId>${xmlEscape(v.versionId)}</VersionId><IsLatest>${latest}</IsLatest></Version>`,
              );
            }
          }
        }
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><Name>${xmlEscape(bucket)}</Name><IsTruncated>false</IsTruncated>${items.join("")}</ListVersionsResult>`,
          { headers: { "content-type": "application/xml" } },
        );
      }

      // ListObjectsV2: GET /<bucket>?list-type=2...
      if (req.method === "GET" && key === "" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const startAfter = url.searchParams.get("start-after");
        const contents: string[] = [];
        for (const k of [...objects.keys()].sort()) {
          if (!k.startsWith(prefix)) continue;
          if (startAfter && k <= startAfter) continue;
          const top = live(k);
          if (!top) continue;
          contents.push(
            `<Contents><Key>${xmlEscape(k)}</Key><Size>${top.body?.length ?? 0}</Size><ETag>"${top.etag ?? ""}"</ETag></Contents>`,
          );
        }
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents.join("")}</ListBucketResult>`,
          { headers: { "content-type": "application/xml" } },
        );
      }

      if (req.method === "GET") {
        const top = live(key);
        if (!top?.body) return new Response(null, { status: 404 });
        return new Response(top.body as BodyInit, { headers: { etag: `"${top.etag}"` } });
      }

      if (req.method === "HEAD") {
        const top = live(key);
        if (!top?.body) return new Response(null, { status: 404 });
        return new Response(null, {
          headers: { etag: `"${top.etag}"`, "content-length": String(top.body.length) },
        });
      }

      if (req.method === "PUT") {
        const current = live(key);
        const ifNoneMatch = req.headers.get("if-none-match");
        const ifMatch = req.headers.get("if-match");
        if (ifNoneMatch === "*" && current) return new Response(null, { status: 412 });
        if (ifMatch !== null && (!current || `"${current.etag}"` !== ifMatch)) {
          return new Response(null, { status: 412 });
        }
        const body = new Uint8Array(await req.arrayBuffer());
        const etag = createHash("md5").update(body).digest("hex");
        const history = objects.get(key) ?? [];
        history.push({ versionId: `v${++seq}`, deleteMarker: false, body, etag });
        objects.set(key, history);
        return new Response(null, { status: 200, headers: { etag: `"${etag}"` } });
      }

      if (req.method === "DELETE") {
        const versionId = url.searchParams.get("versionId");
        if (versionId !== null) {
          if (accessKey === "MEMBER" || accessKey === "LISTONLY") return denied();
          const history = objects.get(key);
          if (history) {
            const next = history.filter((v) => v.versionId !== versionId);
            if (next.length === 0) objects.delete(key);
            else objects.set(key, next);
          }
          return new Response(null, { status: 204 });
        }
        if (accessKey === "MEMBER" && !key.startsWith("seshi/owners/alice/")) return denied();
        const history = objects.get(key) ?? [];
        history.push({ versionId: `dm${++seq}`, deleteMarker: true });
        objects.set(key, history);
        return new Response(null, { status: 204 });
      }

      return new Response(null, { status: 405 });
    },
  });

  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    objects,
    stop: () => server.stop(true),
  };
}

let dir: string;
let home: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-rm-purge-"));
  home = join(dir, "home");
  mkdirSync(home, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeCliConfig(toml: string) {
  const cfgDir = join(home, ".config", "seshi");
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, "config.toml"), toml);
}

async function runSeshi(
  argv: string[],
  options: {
    env?: Record<string, string>;
    asked?: string[];
    answer?: string;
    tty?: { stdin: boolean; stdout: boolean };
  } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    env: {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      SESHI_KEYCHAIN: "false",
      ...options.env,
    },
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    ...(options.tty ? { tty: options.tty } : {}),
    ...(options.asked
      ? {
          terminal: async () => ({
            ask: async (q: string) => {
              options.asked?.push(q);
              return options.answer ?? "n";
            },
            background: async () => undefined,
            openUrl: async () => false,
          }),
        }
      : {}),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("refusedMessage and refusalOf for version operations", () => {
  it("names AWS S3 actions only when provider is aws-s3, and uses generic store wording otherwise", () => {
    const awsList = new AccessDenied(
      "list_versions",
      "owners/alice/sessions/abc/",
      undefined,
      "aws-s3",
    );
    expect(refusedMessage(awsList, "alice")).toContain("s3:ListBucketVersions");
    expect(refusalOf(awsList, "alice")).toMatchObject({
      exit: EXIT.auth,
      code: "access_denied",
    });

    const awsDel = new AccessDenied(
      "delete_version",
      "owners/alice/sessions/abc/trace.1.json.gz",
      undefined,
      "aws-s3",
    );
    expect(refusedMessage(awsDel, "alice")).toContain("s3:DeleteObjectVersion");
    expect(refusalOf(awsDel, "alice")).toMatchObject({
      exit: EXIT.auth,
      code: "access_denied",
    });

    const compatList = new AccessDenied(
      "list_versions",
      "owners/alice/sessions/abc/",
      undefined,
      "s3-compatible",
    );
    expect(refusedMessage(compatList, "alice")).toMatch(/store refused version listing/i);
    expect(refusedMessage(compatList, "alice")).not.toContain("s3:ListBucketVersions");

    const compatDel = new AccessDenied(
      "delete_version",
      "owners/alice/sessions/abc/trace.1.json.gz",
      undefined,
      "s3-compatible",
    );
    expect(refusedMessage(compatDel, "alice")).toMatch(/store refused version deletion/i);
    expect(refusedMessage(compatDel, "alice")).not.toContain("s3:DeleteObjectVersion");
  });

  it("turns StoreUnsupported into a config Refused error", () => {
    const err = new StoreUnsupported("list_versions", "r2://b does not support listing versions");
    expect(refusalOf(err, "alice")).toBeInstanceOf(Refused);
    expect(refusalOf(err, "alice")).toMatchObject({
      exit: EXIT.config,
      code: "store_unsupported",
      message: "r2://b does not support listing versions",
    });
  });

  it("formats PurgeIncompleteError with partial details and provider-specific refusal wording", () => {
    const awsPartial = new PurgeIncompleteError(
      "access_denied",
      {
        tombstoned: true,
        removed: 1,
        versions_removed: 2,
        versions_remaining: 1,
        remaining_keys: ["assembly/pending/abc"],
        passes: 1,
      },
      "denied",
      new AccessDenied("delete_version", "assembly/pending/abc", undefined, "aws-s3"),
    );
    const awsRefused = refusalOf(awsPartial, "alice") as Refused;
    expect(awsRefused).toBeInstanceOf(Refused);
    expect(awsRefused.exit).toBe(EXIT.auth);
    expect(awsRefused.code).toBe("access_denied");
    expect(awsRefused.message).toContain("s3:DeleteObjectVersion");
    expect(awsRefused.message).toContain("tombstoned");
    expect(awsRefused.message).toContain("admin key");
    expect(awsRefused.details).toEqual({ partial: awsPartial.partial });

    const racePartial = new PurgeIncompleteError(
      "concurrent_writes",
      {
        tombstoned: true,
        removed: 1,
        versions_removed: 4,
        versions_remaining: 1,
        remaining_keys: ["owners/alice/sessions/abc/trace.1.json.gz"],
        passes: 3,
      },
      "new object versions were still appearing after 3 sweep passes",
    );
    const raceRefused = refusalOf(racePartial, "alice") as Refused;
    expect(raceRefused).toBeInstanceOf(Refused);
    expect(raceRefused.exit).toBe(EXIT.conflict);
    expect(raceRefused.code).toBe("purge_incomplete");
    expect(raceRefused.details).toEqual({ partial: racePartial.partial });

    const unknownPartial = new PurgeIncompleteError(
      "access_denied",
      {
        tombstoned: true,
        removed: 0,
        versions_removed: 0,
        versions_remaining: null,
        remaining_keys: [],
        passes: 1,
      },
      "denied",
      new AccessDenied("list_versions", "owners/alice/sessions/abc/", undefined, "aws-s3"),
    );
    const unknownRefused = refusalOf(unknownPartial, "alice") as Refused;
    expect(unknownRefused.message).toMatch(/unknown/i);
    expect(unknownRefused.message).not.toMatch(/null version\(s\)|0 version\(s\) remain/i);
  });
});

describe("ServerBackend.purge", () => {
  it("refuses with needs_serverless in server mode", async () => {
    const backend = new ServerBackend({ server: "https://seshi.example.com" } as never);
    await expect(backend.purge("claude-code", "s1")).rejects.toMatchObject({
      exit: EXIT.config,
      code: "needs_serverless",
    });
  });

  it("refuses --purge with needs_serverless in server mode before asking the user to sign in", async () => {
    writeCliConfig('server = "https://seshi.example.com"\n');
    const res = await runSeshi(["sessions", "rm", "trajectory/s1", "--purge", "--yes", "--json"]);
    expect(res.code).toBe(EXIT.config);
    const parsed = JSON.parse(res.err) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("needs_serverless");
    expect(parsed.error.message).toMatch(/serverless mode/i);
  });
});

describe("seshi sessions rm and --purge CLI paths", () => {
  it("tells the truth in confirmation prompts for rm vs rm --purge", async () => {
    const bucket = join(dir, "bucket");
    const store = new FsStore(bucket);
    await ensureLayout(store, { createdBy: "test", mode: "serverless" });
    writeCliConfig(`[serverless]\nurl = "file://${bucket}"\nowner = "alice"\n`);

    // Plain rm prompt mentions versioned buckets, says old versions remain unless a lifecycle rule
    // expires them, and does not claim it cannot be undone.
    const rmAsked: string[] = [];
    const rmDeclined = await runSeshi(["sessions", "rm", "trajectory/s1"], {
      asked: rmAsked,
      answer: "n",
      tty: { stdin: true, stdout: false },
    });
    expect(rmDeclined.code).toBe(EXIT.failure);
    expect(rmAsked[0]).toMatch(/versioned/i);
    expect(rmAsked[0]).toMatch(/unless a lifecycle rule expires them/i);
    expect(rmAsked[0]).not.toMatch(/cannot be undone/i);

    // Non-TTY error for plain rm also says old versions remain unless a lifecycle rule expires them.
    const rmNonTty = await runSeshi(["sessions", "rm", "trajectory/s1"]);
    expect(rmNonTty.code).toBe(EXIT.usage);
    expect(rmNonTty.err).toMatch(/unless a lifecycle rule expires them/i);
    expect(rmNonTty.err).toContain("add --yes");

    // --purge prompt warns every version and delete marker is permanently deleted.
    const purgeAsked: string[] = [];
    const purgeDeclined = await runSeshi(["sessions", "rm", "trajectory/s1", "--purge"], {
      asked: purgeAsked,
      answer: "n",
      tty: { stdin: true, stdout: false },
    });
    expect(purgeDeclined.code).toBe(EXIT.failure);
    expect(purgeAsked[0]).toMatch(/every version/i);
    expect(purgeAsked[0]).toMatch(/cannot be undone/i);

    // Non-TTY error for --purge requires --yes.
    const nonTty = await runSeshi(["sessions", "rm", "trajectory/s1", "--purge"]);
    expect(nonTty.code).toBe(EXIT.usage);
    expect(nonTty.err).toContain("add --yes");

    // --purge is rejected on other subcommands.
    const badSub = await runSeshi(["sessions", "ls", "--purge"]);
    expect(badSub.code).toBe(EXIT.usage);
    expect(badSub.err).toContain("--purge");
  });

  it("says what plain rm leaves behind, suggesting --purge only where it works", async () => {
    const remain = /old versions remain unless a lifecycle rule expires them/;
    const s3 = rmAdvice({ mode: "serverless", where: "s3://acme/seshi" });
    expect(s3).toMatch(remain);
    expect(s3).toContain("--purge");
    for (const where of ["gs://acme/seshi", "az://acct/seshi", "r2://acme/seshi"]) {
      const other = rmAdvice({ mode: "serverless", where });
      expect(other).toMatch(remain);
      expect(other).not.toContain("--purge");
    }
    expect(rmAdvice({ mode: "server", where: "https://seshi.example" })).not.toContain("--purge");
    expect(rmAdvice({ mode: "serverless", where: "file:///tmp/b" })).toBeUndefined();

    // A file:// store keeps no old versions, so plain rm says nothing about them.
    const bucket = join(dir, "bucket");
    const store = new FsStore(bucket);
    await ensureLayout(store, { createdBy: "test", mode: "serverless" });
    const db = new StoreSeshi({ store, owner: "alice", formats });
    await db.ingest({ format: "trajectory", session_id: "s1", transcript: TRANSCRIPT });
    writeCliConfig(`[serverless]\nurl = "file://${bucket}"\nowner = "alice"\n`);
    const json = await runSeshi(["sessions", "rm", "trajectory/s1", "--yes", "--json"]);
    expect(json.code, json.err).toBe(EXIT.ok);
    expect(JSON.parse(json.out).advice).toBeUndefined();
  });

  it("refuses file:// with exit 3 before store I/O and explains plain rm removes the session", async () => {
    const bucket = join(dir, "bucket");
    const store = new FsStore(bucket);
    await ensureLayout(store, { createdBy: "test", mode: "serverless" });
    const db = new StoreSeshi({ store, owner: "alice", formats });
    await db.ingest({ format: "trajectory", session_id: "s1", transcript: TRANSCRIPT });
    writeCliConfig(`[serverless]\nurl = "file://${bucket}"\nowner = "alice"\n`);

    const res = await runSeshi(["sessions", "rm", "trajectory/s1", "--purge", "--yes", "--json"]);
    expect(res.code).toBe(EXIT.config);
    const parsed = JSON.parse(res.err) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("store_unsupported");
    expect(parsed.error.message).toMatch(/local/i);
    expect(parsed.error.message).toMatch(/no old versions/i);
    expect(parsed.error.message).toMatch(/\brm\b/i);

    // Session was not touched.
    const archive = archiveId("alice", "trajectory", "s1");
    expect((await readMetadata(store, "alice", archive))?.status).toBe("stored");

    // A file:// bucket with no layout marker still returns store_unsupported (not no_bucket),
    // proving the refusal happens before opening the bucket.
    const uninitialized = join(dir, "uninitialized-bucket");
    mkdirSync(uninitialized, { recursive: true });
    writeCliConfig(`[serverless]\nurl = "file://${uninitialized}"\nowner = "alice"\n`);
    const uninitRes = await runSeshi([
      "sessions",
      "rm",
      "trajectory/s1",
      "--purge",
      "--yes",
      "--json",
    ]);
    expect(uninitRes.code).toBe(EXIT.config);
    const uninitParsed = JSON.parse(uninitRes.err) as {
      error: { code: string; message: string };
    };
    expect(uninitParsed.error.code).toBe("store_unsupported");
  });

  it("refuses r2:// with a custom endpoint and s3:// prefixes with .. before any HTTP request", async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        requests++;
        return new Response(null, { status: 200 });
      },
    });
    try {
      const endpoint = `http://127.0.0.1:${server.port}`;
      const env = { AWS_ACCESS_KEY_ID: "ADMIN", AWS_SECRET_ACCESS_KEY: "secret" };

      // r2:// with custom endpoint -> refused with exit 3 before any HTTP request.
      writeCliConfig(
        `[serverless]\nurl = "r2://acme/seshi"\nendpoint = "${endpoint}"\nowner = "alice"\n`,
      );
      const r2Res = await runSeshi(["sessions", "rm", "trajectory/s1", "--purge", "--yes"], {
        env,
      });
      expect(r2Res.code).toBe(EXIT.config);
      expect(r2Res.err).toMatch(/r2:\/\//i);
      expect(requests).toBe(0);

      // s3:// prefix with .. -> refused before any HTTP request.
      writeCliConfig(
        `[serverless]\nurl = "s3://acme/a/../b"\nregion = "us-east-1"\nendpoint = "${endpoint}"\nowner = "alice"\n`,
      );
      const dotRes = await runSeshi(["sessions", "rm", "trajectory/s1", "--purge", "--yes"], {
        env,
      });
      expect(dotRes.code).not.toBe(EXIT.ok);
      expect(dotRes.err).toMatch(/prefix|dot/i);
      expect(requests).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  it("erases versions with an admin key and refuses keys lacking permissions against S3", async () => {
    const s3 = startFakeVersionedS3();
    try {
      const adminStore = S3Store.fromUrl("s3://acme/seshi", {
        endpoint: s3.endpoint,
        region: "us-east-1",
        credentials: { accessKeyId: "ADMIN", secretAccessKey: "secret" },
      });
      await ensureLayout(adminStore, { createdBy: "test", mode: "serverless" });
      const db = new StoreSeshi({ store: adminStore, owner: "alice", formats });
      await db.ingest({ format: "trajectory", session_id: "s1", transcript: TRANSCRIPT });

      writeCliConfig(
        `[serverless]\nurl = "s3://acme/seshi"\nregion = "us-east-1"\nendpoint = "${s3.endpoint}"\nowner = "alice"\n`,
      );

      // 1. Member key runs regular rm: succeeds, leaving noncurrent versions + delete marker.
      const memberEnv = { AWS_ACCESS_KEY_ID: "MEMBER", AWS_SECRET_ACCESS_KEY: "secret" };
      const rmRes = await runSeshi(["sessions", "rm", "trajectory/s1", "--yes"], {
        env: memberEnv,
      });
      expect(rmRes.code, rmRes.err).toBe(EXIT.ok);
      expect(rmRes.out).toMatch(/old versions remain unless a lifecycle rule expires them/);
      expect(rmRes.out).toContain("--purge");

      // 2. Member key tries --purge against custom S3-compatible endpoint: fails with exit 5
      // saying the store refused version listing (not AWS-specific IAM action names).
      const memberPurge = await runSeshi(["sessions", "rm", "trajectory/s1", "--purge", "--yes"], {
        env: memberEnv,
      });
      expect(memberPurge.code).toBe(EXIT.auth);
      expect(memberPurge.err).toMatch(/store refused version listing/i);
      expect(memberPurge.err).not.toContain("s3:ListBucketVersions");

      // 3. Key with ListBucketVersions but no DeleteObjectVersion: fails with exit 5 and reports
      // structured partial results (already tombstoned, what was erased, what remains, how to retry).
      const listOnlyPurge = await runSeshi(
        ["sessions", "rm", "trajectory/s1", "--purge", "--yes", "--json"],
        {
          env: { AWS_ACCESS_KEY_ID: "LISTONLY", AWS_SECRET_ACCESS_KEY: "secret" },
        },
      );
      expect(listOnlyPurge.code).toBe(EXIT.auth);
      const partialJson = JSON.parse(listOnlyPurge.err) as {
        error: {
          code: string;
          message: string;
          partial?: {
            tombstoned: boolean;
            removed: number;
            versions_removed: number;
            versions_remaining: number;
            remaining_keys: string[];
          };
        };
      };
      expect(partialJson.error.code).toBe("access_denied");
      expect(partialJson.error.message).toMatch(/store refused version deletion/i);
      expect(partialJson.error.message).not.toContain("s3:DeleteObjectVersion");
      expect(partialJson.error.message).toMatch(/tombstoned|deleted for readers/i);
      expect(partialJson.error.message).toMatch(/admin key/i);
      expect(partialJson.error.partial).toMatchObject({
        tombstoned: true,
        versions_removed: 0,
      });
      expect(partialJson.error.partial?.versions_remaining).toBeGreaterThan(0);
      expect(partialJson.error.partial?.remaining_keys.length).toBeGreaterThan(0);

      // 4. Admin key runs --purge: removes every trace version, delete marker, and old metadata version.
      const adminPurge = await runSeshi(
        ["sessions", "rm", "trajectory/s1", "--purge", "--yes", "--json"],
        {
          env: { AWS_ACCESS_KEY_ID: "ADMIN", AWS_SECRET_ACCESS_KEY: "secret" },
        },
      );
      expect(adminPurge.code, adminPurge.err).toBe(EXIT.ok);
      const adminPurgeJson = JSON.parse(adminPurge.out) as {
        format: string;
        session_id: string;
        removed: number;
        versions_removed: number;
        advice?: string;
      };
      expect(adminPurgeJson).toMatchObject({
        format: "trajectory",
        session_id: "s1",
        removed: 0,
      });
      expect(adminPurgeJson.versions_removed).toBeGreaterThanOrEqual(3);
      expect(adminPurgeJson.advice).toMatch(/rerun.*--purge/i);
      expect(adminPurgeJson.advice).toMatch(/upload/i);

      // Only the single redacted metadata.json version remains under the session folder.
      const sessionVersions = [...s3.objects.entries()].filter(([k]) =>
        k.includes("/owners/alice/sessions/"),
      );
      expect(sessionVersions).toHaveLength(1);
      expect(sessionVersions[0]?.[0]).toMatch(/\/metadata\.json$/);
      expect(sessionVersions[0]?.[1]).toHaveLength(1);

      // 5. Plain-text --purge output mentions rerunning --purge if the session was still uploading.
      await db.ingest({ format: "trajectory", session_id: "s2", transcript: TRANSCRIPT });
      const textRes = await runSeshi(["sessions", "rm", "trajectory/s2", "--purge", "--yes"], {
        env: { AWS_ACCESS_KEY_ID: "ADMIN", AWS_SECRET_ACCESS_KEY: "secret" },
      });
      expect(textRes.code, textRes.err).toBe(EXIT.ok);
      expect(textRes.out).toMatch(/Purged/i);
      expect(textRes.out).toMatch(/rerun.*--purge|run.*--purge.*again/i);
      expect(textRes.out).toMatch(/upload/i);

      // 6. sessions ls prints owner/archive_id for purged tombstones (not trajectory/redacted-...),
      // and sessions read resolves that exact printed reference as redacted (not not_found).
      const expectedRef = `alice/${archiveId("alice", "trajectory", "s1")}`;
      const lsRes = await runSeshi(["sessions", "ls"], {
        env: { AWS_ACCESS_KEY_ID: "ADMIN", AWS_SECRET_ACCESS_KEY: "secret" },
      });
      expect(lsRes.code, lsRes.err).toBe(EXIT.ok);
      expect(lsRes.out).toContain(expectedRef);
      expect(lsRes.out).not.toContain("trajectory/redacted-");

      const row = lsRes.out.split("\n").find((l) => l.includes(expectedRef));
      expect(row).toBeDefined();
      const printedRef = row?.trim().split(/\s+/)[0] as string;
      expect(printedRef).toBe(expectedRef);

      const readRes = await runSeshi(["sessions", "read", printedRef, "--json"], {
        env: { AWS_ACCESS_KEY_ID: "ADMIN", AWS_SECRET_ACCESS_KEY: "secret" },
      });
      expect(readRes.code).toBe(EXIT.notFound);
      const readErr = JSON.parse(readRes.err) as { error: { code: string; message: string } };
      expect(readErr.error.code).toBe("redacted");
      expect(readErr.error.message).toMatch(/redacted/i);
    } finally {
      s3.stop();
    }
  });
});
