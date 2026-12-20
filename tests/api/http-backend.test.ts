/** The SDK's HTTP backend against this server: the same calls, over `HttpSeshi` through
 * `createApp` and over `StoreSeshi` on a store, give the same results and throw the same
 * errors. This is the contract between the two halves of the client: a route or a mapping
 * that drifts fails here. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpSeshi, ServerError } from "@seshi/client";
import {
  type ChangesPage,
  Forbidden,
  OffsetMismatch,
  type Seshi,
  SessionConflict,
  SessionRejected,
  StoreError,
  type StoreSessionResult,
  type Trace,
} from "@seshi/model";
import { StoreSeshi } from "@seshi/pipeline";
import { FsStore } from "@seshi/store";
import { buildFormats } from "seshi/integrations";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testApp } from "../tooling/instance";
import { transcript } from "../tooling/testdata";

const FORMATS = buildFormats();
/** The server over an Instance with this binary's formats, as `seshi serve` builds it. */
const createApp = testApp;

const TOKEN = "sdb_test-token-0123456789abcdef";
const SMALL = transcript("claude-basic.claude-code.jsonl");
const CLAUDE = `${SMALL.trim()}\n${JSON.stringify({
  type: "assistant",
  uuid: "a3",
  timestamp: "2026-09-01T00:00:08.000Z",
  sessionId: "sess1",
  message: {
    role: "assistant",
    model: "claude-x",
    content: [{ type: "text", text: `The auth flow: ${"details ".repeat(400)}` }],
  },
})}\n`;
/** A chunk with no records in it. */
const PROGRESS = `${JSON.stringify({ type: "progress", uuid: "p1" })}\n`;

/** The result of an upload that wrote a trace; the test fails on any other. */
function stored(result: StoreSessionResult): Extract<StoreSessionResult, { content_hash: string }> {
  if (!("content_hash" in result)) throw new Error(`expected a trace, got ${result.status}`);
  return result;
}

let dir: string;
let direct: Seshi;
let http: Seshi;
let store: FsStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-http-"));
  // The same clock on both sides, so the two stores come out identical.
  const now = () => new Date("2026-10-30T17:00:00.000Z");
  direct = new StoreSeshi({
    store: new FsStore(join(dir, "direct")),
    owner: "acme",
    formats: FORMATS,
    now,
    // The server records a static token's writes as `static`, named by its owner's config
    // entry; the direct client stands for the same caller.
    writer: {
      kind: "static",
      principal: "acme",
      credential_id: "static-acme",
      source_id: "upload",
    },
  });
  store = new FsStore(join(dir, "server"));
  const app = createApp({
    store,
    storage: { url: store.url },
    tokens: [{ token: TOKEN, owner: "acme" }],
    now,
  });
  http = new HttpSeshi({
    server: "http://seshi.test",
    token: TOKEN,
    fetch: (input, init) => app.fetch(new Request(input, init)),
    // Small enough that the transcript goes gzipped, exercising that path too.
    gzipFrom: 1024,
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The same calls through both backends must agree. */
async function both<T>(call: (db: Seshi) => Promise<T>): Promise<T> {
  const [a, b] = await Promise.all([call(direct), call(http)]);
  expect(b).toEqual(a);
  return a;
}

/** A change key ends in a random suffix (decision 8 of 18), so the two stores never share one:
 * pages are compared with it masked. */
const masked = (page: ChangesPage): unknown =>
  JSON.parse(
    JSON.stringify(page).replace(/(\d{8}T\d{6}\.\d{3}Z-[0-9a-f]{64}-)[0-9a-f]{8}-/g, "$1********-"),
  );

/** The same feed call through both backends; `side` says whose store, for its own cursor. */
async function bothFeeds(
  call: (db: Seshi, side: 0 | 1) => Promise<ChangesPage>,
): Promise<[ChangesPage, ChangesPage]> {
  const [a, b] = await Promise.all([call(direct, 0), call(http, 1)]);
  expect(masked(b)).toEqual(masked(a));
  return [a, b];
}

describe("the two backends agree", () => {
  it("on identity", async () => {
    // The server also says what the credential is (X5.1); local mode has no credential.
    expect(await http.me()).toMatchObject({
      owner: "acme",
      storage: { url: store.url },
      kind: "static",
      role: "member",
    });
  });

  it("on a session's life: store, read, chunk, list, changes, tombstone", async () => {
    const first = stored(
      await both((db) =>
        db.ingest({
          format: "claude-code",
          session_id: "sess1",
          transcript: CLAUDE,
          project: "github.com/acme/widget",
          branch: "main",
        }),
      ),
    );

    // The same upload again is answered as the first time (X4.7).
    const again = await both((db) =>
      db.ingest({ format: "claude-code", session_id: "sess1", transcript: CLAUDE }),
    );
    expect(again).toEqual(first);

    const chunk = await both((db) =>
      db.ingest({
        format: "claude-code",
        session_id: "sess1",
        transcript: PROGRESS,
        offset: first.bytes_total,
      }),
    );
    expect(chunk.status).toBe("unchanged");
    expect(chunk.bytes_total).toBe(first.bytes_total + PROGRESS.length);

    const metadata = await both((db) => db.getSession("claude-code", "sess1"));
    expect(metadata?.head).toBe(first.content_hash);
    expect(metadata?.normalized?.bytes).toBe(chunk.bytes_total);

    const trace = (await both((db) => db.getTrace("claude-code", "sess1"))) as Trace | null;
    expect(trace?.content_hash).toBe(first.content_hash);
    await both((db) => db.getTrace("claude-code", "sess1", first.content_hash));
    // Every rendering agrees too (X6.2).
    for (const format of ["seshi", "letta", "otlp", "atif"] as const) {
      await both((db) => db.getTrace("claude-code", "sess1", undefined, format));
    }

    const page = await both((db) => db.listSessions({ limit: 10 }));
    expect(page.sessions).toHaveLength(1);

    const changes = await bothFeeds((db) => db.changes());
    expect(changes[0].entries).toHaveLength(1);
    await bothFeeds((db, side) => db.changes({ after: changes[side].cursor }));
    await bothFeeds((db) => db.changes({ since: "2026-10-30T16:00:00.000Z" }));
    expect((await bothFeeds((db) => db.changes({ since: "" })))[0].entries).toHaveLength(1);

    expect(await both((db) => db.tombstone("claude-code", "sess1"))).toEqual({ removed: 1 });
    await both((db) => db.getTrace("claude-code", "sess1"));
    expect(await both((db) => db.getSession("claude-code", "sess1"))).toMatchObject({
      status: "redacted",
    });
  });

  it("on a filtered session: nothing stored", async () => {
    const result = await both((db) =>
      db.ingest({ format: "claude-code", session_id: "tiny", transcript: SMALL }),
    );
    expect(result.status).toBe("filtered");
    expect(await both((db) => db.getSession("claude-code", "tiny"))).toBeNull();
    expect(await both((db) => db.getTrace("claude-code", "tiny"))).toBeNull();
  });

  it("on a whole upload that does not extend the session, and its replace", async () => {
    await both((db) => db.ingest({ format: "claude-code", session_id: "r", transcript: CLAUDE }));
    const other = CLAUDE.replace("The auth flow:", "Something else:");
    expect(other).not.toBe(CLAUDE);
    for (const db of [http, direct]) {
      await expect(
        db.ingest({ format: "claude-code", session_id: "r", transcript: other }),
      ).rejects.toBeInstanceOf(SessionConflict);
    }
    const replaced = await both((db) =>
      db.ingest({ format: "claude-code", session_id: "r", transcript: other, replace: true }),
    );
    expect(replaced.status).toBe("stored");
  });

  it("on what is not there", async () => {
    expect(await both((db) => db.getSession("claude-code", "nope"))).toBeNull();
    expect(await both((db) => db.getTrace("claude-code", "nope"))).toBeNull();
    expect(await both((db) => db.tombstone("claude-code", "nope"))).toBeNull();
    expect(await both((db) => db.listSessions())).toMatchObject({ sessions: [] });
  });
});

describe("the HTTP backend throws what the pipeline throws", () => {
  it("OffsetMismatch, with where the log ends", async () => {
    const first = await http.ingest({ format: "claude-code", session_id: "s", transcript: CLAUDE });
    const wrong = http.ingest({
      format: "claude-code",
      session_id: "s",
      transcript: PROGRESS,
      offset: first.bytes_total + 7,
    });
    await expect(wrong).rejects.toBeInstanceOf(OffsetMismatch);
    await expect(wrong).rejects.toMatchObject({
      offset: first.bytes_total + 7,
      expected: first.bytes_total,
    });
  });

  it("SessionRejected with the server's code", async () => {
    await expect(
      http.ingest({ format: "claude-code", session_id: "blank", transcript: "  " }),
    ).rejects.toMatchObject({ name: "SessionRejected", code: "empty" });
    await expect(
      http.ingest({ format: "nope" as never, session_id: "x", transcript: CLAUDE }),
    ).rejects.toMatchObject({ name: "SessionRejected", code: "unsupported_agent" });

    await http.ingest({ format: "claude-code", session_id: "gone", transcript: CLAUDE });
    await http.tombstone("claude-code", "gone");
    const again = http.ingest({ format: "claude-code", session_id: "gone", transcript: CLAUDE });
    await expect(again).rejects.toBeInstanceOf(SessionRejected);
    await expect(again).rejects.toMatchObject({ code: "redacted" });
  });

  it("SessionConflict and Forbidden from their statuses", async () => {
    const answer = (status: number, code: string) =>
      new HttpSeshi({
        server: "http://s.test",
        token: TOKEN,
        fetch: () => Promise.resolve(Response.json({ error: { code, message: code } }, { status })),
      });
    await expect(
      answer(409, "conflict").ingest({
        format: "claude-code",
        session_id: "x",
        transcript: CLAUDE,
      }),
    ).rejects.toBeInstanceOf(SessionConflict);
    await expect(
      answer(403, "forbidden").ingest({
        format: "claude-code",
        session_id: "x",
        transcript: CLAUDE,
      }),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it("ServerError for the rest", async () => {
    const wrong = new HttpSeshi({
      server: "http://seshi.test/",
      token: "sdb_wrong-0123456789abcdef",
      fetch: (input, init) =>
        createApp({
          store,
          storage: { url: store.url },
          tokens: [{ token: TOKEN, owner: "acme" }],
        }).fetch(new Request(input, init)),
    });
    const denied = wrong.me();
    await expect(denied).rejects.toBeInstanceOf(ServerError);
    await expect(denied).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });
});

describe("the request itself", () => {
  it("is a string URL with a User-Agent, the SDK's own unless the program names itself", async () => {
    const seen: { input: unknown; agent: string | null }[] = [];
    const capture = (input: string, init?: RequestInit) => {
      seen.push({ input, agent: new Headers(init?.headers).get("user-agent") });
      return Promise.resolve(Response.json({ owner: "acme", storage: { url: store.url } }));
    };
    await new HttpSeshi({ server: "http://s.test", token: TOKEN, fetch: capture }).me();
    await new HttpSeshi({
      server: "http://s.test",
      token: TOKEN,
      fetch: capture,
      userAgent: "dosu-cli/1.0.0",
    }).me();
    expect(seen[0]?.input).toBe("http://s.test/v1/me");
    expect(seen[0]?.agent).toMatch(/^@dosu\/seshi-client\/\d/);
    expect(seen[1]?.agent).toBe("dosu-cli/1.0.0");
  });

  it("gives up after timeoutMs as a StoreError", async () => {
    const slow = new HttpSeshi({
      server: "http://s.test",
      token: TOKEN,
      timeoutMs: 20,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    const late = slow.me();
    await expect(late).rejects.toBeInstanceOf(StoreError);
    await expect(late).rejects.toThrow(/cannot reach http:\/\/s.test: .*timed out/i);
  });
});

describe("responses that are not the server's", () => {
  const respond = (status: number, text: string) => (_input: string) =>
    Promise.resolve(new Response(text, { status }));

  it("a proxy's 502 page is a StoreError by status, its 504 a ServerError", async () => {
    const down = new HttpSeshi({
      server: "http://s.test",
      token: TOKEN,
      fetch: respond(502, "<html>bad gateway</html>"),
    });
    await expect(down.me()).rejects.toBeInstanceOf(StoreError);
    await expect(down.me()).rejects.toThrow("HTTP 502");
    const slow = new HttpSeshi({
      server: "http://s.test",
      token: TOKEN,
      fetch: respond(504, "timeout"),
    });
    await expect(slow.me()).rejects.toMatchObject({
      status: 504,
      code: "unknown",
      message: "HTTP 504",
    });
  });

  it("a 200 that is not JSON is bad_response", async () => {
    const odd = new HttpSeshi({
      server: "http://s.test",
      token: TOKEN,
      fetch: respond(200, "<html>login</html>"),
    });
    await expect(odd.me()).rejects.toMatchObject({ status: 200, code: "bad_response" });
  });
});

describe("a 409 that is not an offset mismatch", () => {
  it("is a ServerError with the server's code", async () => {
    const db = new HttpSeshi({
      server: "http://s.test",
      token: TOKEN,
      fetch: () =>
        Promise.resolve(
          Response.json(
            { error: { code: "no_storage", message: "link a bucket" } },
            { status: 409 },
          ),
        ),
    });
    const refused = db.ingest({ format: "claude-code", session_id: "x", transcript: CLAUDE });
    await expect(refused).rejects.toBeInstanceOf(ServerError);
    await expect(refused).rejects.toMatchObject({ status: 409, code: "no_storage" });
  });
});

describe("uploads sent as NDJSON", () => {
  /** An `HttpSeshi` over the server that records each request's path and media type, with
   * `config` standing in for what `GET /v1/auth/config` answers when given. */
  function watched(
    options: { ndjsonFrom?: number; config?: unknown; refuse?: number; code?: string } = {},
  ) {
    const app = createApp({
      store,
      storage: { url: store.url },
      tokens: [{ token: TOKEN, owner: "acme" }],
    });
    const seen: string[] = [];
    const client = new HttpSeshi({
      server: "http://seshi.test",
      token: TOKEN,
      gzipFrom: 1024,
      ndjsonFrom: options.ndjsonFrom ?? 1024,
      fetch: async (input, init) => {
        const path = new URL(input).pathname;
        const type = new Headers(init?.headers).get("content-type");
        seen.push(`${init?.method ?? "GET"} ${path}${type ? ` ${type}` : ""}`);
        if (path === "/v1/auth/config" && options.config !== undefined) {
          return Response.json(options.config);
        }
        if (type === "application/x-ndjson" && options.refuse) {
          return Response.json(
            { error: { code: options.code ?? "bad_json", message: "no" } },
            { status: options.refuse },
          );
        }
        return app.fetch(new Request(input, init));
      },
    });
    return { client, seen };
  }
  const upload = (session_id: string, text = CLAUDE) => ({
    format: "claude-code",
    session_id,
    transcript: text,
  });

  it("sends a long log as NDJSON to a server that takes it, asking it once, and gets what JSON gets", async () => {
    const { client, seen } = watched();
    const a = stored(await client.ingest(upload("n1")));
    await client.ingest(upload("n2"));
    expect(seen).toEqual([
      "GET /v1/auth/config",
      "POST /v1/sessions application/x-ndjson",
      "POST /v1/sessions application/x-ndjson",
    ]);
    const b = stored(await http.ingest(upload("n3")));
    expect(a).toMatchObject({
      records_total: b.records_total,
      prefix_sha256: b.prefix_sha256,
      bytes_total: b.bytes_total,
    });
  });

  it("answers an NDJSON upload's own 400 as it is, without going back to JSON", async () => {
    const { client, seen } = watched({ refuse: 400, code: "bad_field" });
    await expect(client.ingest(upload("b1"))).rejects.toThrow();
    await expect(client.ingest(upload("b2"))).rejects.toThrow();
    expect(seen).toEqual([
      "GET /v1/auth/config",
      "POST /v1/sessions application/x-ndjson",
      "POST /v1/sessions application/x-ndjson",
    ]);
  });

  it("sends JSON for a short log, a json document, and to a server that does not list ndjson", async () => {
    const short = watched({ ndjsonFrom: 1 << 20 });
    await short.client.ingest(upload("s1"));
    expect(short.seen).toEqual(["POST /v1/sessions application/json"]);
    const old = watched({ config: { version: "0.70.0", org_key: true, oidc: null } });
    stored(await old.client.ingest(upload("s2")));
    expect(old.seen).toEqual(["GET /v1/auth/config", "POST /v1/sessions application/json"]);
  });

  it("sends JSON, and asks again next time, when the server's answer cannot be read", async () => {
    const { client, seen } = watched({ config: null });
    stored(await client.ingest(upload("e1")));
    stored(await client.ingest(upload("e2")));
    expect(seen).toEqual([
      "GET /v1/auth/config",
      "POST /v1/sessions application/json",
      "GET /v1/auth/config",
      "POST /v1/sessions application/json",
    ]);
  });

  it("falls back to JSON, and stays there, when the NDJSON body is refused as a bad request", async () => {
    const { client, seen } = watched({ refuse: 400 });
    stored(await client.ingest(upload("f1")));
    await client.ingest(upload("f2"));
    expect(seen).toEqual([
      "GET /v1/auth/config",
      "POST /v1/sessions application/x-ndjson",
      "POST /v1/sessions application/json",
      "POST /v1/sessions application/json",
    ]);
  });
});
