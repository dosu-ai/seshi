import { gunzipSync } from "node:zlib";
import { OffsetMismatch, SessionRejected, StoreError, VERSION } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { HttpSeshi, retryAfterMs, ServerError } from "./http";

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Uint8Array | undefined;
}

/** A client over a fake server that answers every request with `status` and `body`. */
function client(
  status: number,
  body: unknown,
  options: { gzipFrom?: number; headers?: Record<string, string> } = {},
) {
  const seen: Seen[] = [];
  const db = new HttpSeshi({
    server: "https://seshi.example.com/",
    token: "tok",
    gzipFrom: options.gzipFrom,
    fetch: async (url, init) => {
      seen.push({
        url,
        method: init?.method ?? "GET",
        headers: init?.headers as Record<string, string>,
        body: init?.body as Uint8Array | undefined,
      });
      const text = typeof body === "string" ? body : JSON.stringify(body);
      return new Response(status === 304 ? null : text, {
        status,
        ...(options.headers ? { headers: options.headers } : {}),
      });
    },
  });
  return { db, seen };
}

describe("HttpSeshi", () => {
  it("sends the token and its user agent, and reads the answer", async () => {
    const { db, seen } = client(200, { owner: "acme", storage: { url: "s3://b" } });
    expect(await db.me()).toEqual({ owner: "acme", storage: { url: "s3://b" } });
    expect(seen[0]?.url).toBe("https://seshi.example.com/v1/me");
    expect(seen[0]?.headers.authorization).toBe("Bearer tok");
    expect(seen[0]?.headers["user-agent"]).toBe(`@dosu/seshi-client/${VERSION}`);
  });

  it("sends no Authorization with an empty token, for a proxy that adds it", async () => {
    const seen: Seen[] = [];
    const db = new HttpSeshi({
      server: "https://seshi.example.com",
      token: "",
      fetch: async (url, init) => {
        seen.push({
          url,
          method: init?.method ?? "GET",
          headers: init?.headers as Record<string, string>,
          body: undefined,
        });
        return new Response(JSON.stringify({ owner: "acme" }), { status: 200 });
      },
    });
    expect(await db.me()).toEqual({ owner: "acme" });
    expect(seen[0]?.headers).not.toHaveProperty("authorization");
  });

  it("fetches the org's redaction rules", async () => {
    const doc = { schema: "seshi/redaction-rules/1", rule_set: "h", builtin: "b", packs: [] };
    const { db, seen } = client(200, doc);
    expect(await db.redactionRules()).toEqual(doc);
    expect(seen[0]?.url).toBe("https://seshi.example.com/v1/redaction/rules");
    await expect(
      client(401, { error: { code: "unauthorized" } }).db.redactionRules(),
    ).rejects.toThrow(ServerError);
  });

  it("fetches the org's capture rules with If-None-Match, and an older server's 404 as an error", async () => {
    const doc = { schema: "seshi/capture-rules/1", exclude: ["acme/payroll"] };
    const fresh = client(200, doc, { headers: { etag: '"c"' } });
    expect(await fresh.db.captureRulesSince()).toEqual({ document: doc, etag: '"c"' });
    expect(fresh.seen[0]?.url).toBe("https://seshi.example.com/v1/capture/rules");
    const same = client(304, null, { headers: { etag: '"c"' } });
    expect(await same.db.captureRulesSince('"c"')).toBeNull();
    expect(same.seen[0]?.headers["if-none-match"]).toBe('"c"');
    await expect(
      client(404, { error: { code: "not_found" } }).db.captureRulesSince(),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("fetches them again only when they changed (If-None-Match)", async () => {
    const doc = { schema: "seshi/redaction-rules/1", rule_set: "h", builtin: "b", packs: [] };
    const fresh = client(200, doc, { headers: { etag: '"h"' } });
    expect(await fresh.db.redactionRulesSince()).toEqual({ document: doc, etag: '"h"' });
    expect(fresh.seen[0]?.headers["if-none-match"]).toBeUndefined();
    const same = client(304, null, { headers: { etag: '"h"' } });
    expect(await same.db.redactionRulesSince('"h"')).toBeNull();
    expect(same.seen[0]?.headers["if-none-match"]).toBe('"h"');
    await expect(client(304, null).db.redactionRulesSince()).rejects.toThrow(ServerError);
  });

  it("gzips a body past gzipFrom", async () => {
    const { db, seen } = client(201, { status: "trivial" }, { gzipFrom: 10 });
    await db.ingest({ format: "claude-code", session_id: "s", transcript: "x".repeat(100) });
    const sent = seen[0] as Seen;
    expect(sent.headers["content-encoding"]).toBe("gzip");
    const body = JSON.parse(new TextDecoder().decode(gunzipSync(sent.body as Uint8Array)));
    expect(body).toMatchObject({ format: "claude-code", session_id: "s" });
  });

  it("encodes the session path and leaves out absent query values", async () => {
    const { db, seen } = client(200, { content_hash: "h" });
    await db.getTrace("claude-code", "a/b c");
    expect(seen[0]?.url).toBe("https://seshi.example.com/v1/sessions/claude-code/a%2Fb%20c/trace");
  });

  it("sends a replace's retraction secret in X-Seshi-Retract, never the body", async () => {
    const { db, seen } = client(201, { status: "stored" });
    const upload = { format: "claude-code", session_id: "s1", transcript: "{}\n", replace: true };
    await db.ingest(upload, { retractSecret: "s3cret" });
    expect(seen[0]?.headers["x-seshi-retract"]).toBe("s3cret");
    expect(new TextDecoder().decode(seen[0]?.body)).not.toContain("s3cret");
    await db.ingest(upload);
    expect(seen[1]?.headers["x-seshi-retract"]).toBeUndefined();
  });

  it("turns the server's refusals back into the pipeline's errors", async () => {
    const mismatch = client(409, { error: { code: "offset_mismatch", expected: 12 } }).db;
    const err = await mismatch
      .ingest({ format: "claude-code", session_id: "s", transcript: "x\n", offset: 30 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OffsetMismatch);
    expect(err).toMatchObject({ offset: 30, expected: 12 });

    const rejected = client(422, { error: { code: "empty", message: "transcript is empty" } }).db;
    await expect(rejected.listSessions()).rejects.toBeInstanceOf(SessionRejected);
    await expect(client(502, { error: { message: "down" } }).db.me()).rejects.toBeInstanceOf(
      StoreError,
    );
    await expect(client(401, { error: { code: "unauthorized" } }).db.me()).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });
    await expect(client(500, "<html>proxy</html>").db.me()).rejects.toBeInstanceOf(ServerError);
  });

  it("carries a busy server's Retry-After on the upload's refusal", async () => {
    const { db } = client(
      429,
      { error: { code: "ingest_busy", message: "busy" } },
      { headers: { "retry-after": "2" } },
    );
    const err = await db
      .ingest({ format: "claude-code", session_id: "s", transcript: "x" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect(err).toMatchObject({ status: 429, code: "ingest_busy", retryAfterMs: 2000 });
    const at = Date.parse("2026-12-01T00:00:00Z");
    expect(retryAfterMs(new Headers({ "retry-after": "Tue, 01 Dec 2026 00:00:05 GMT" }), at)).toBe(
      5000,
    );
    expect(retryAfterMs(new Headers({ "retry-after": "soon" }))).toBeUndefined();
    expect(retryAfterMs(new Headers())).toBeUndefined();
  });

  it("is null for a session that is not there", async () => {
    expect(await client(404, { error: { code: "not_found" } }).db.getSession("a", "b")).toBeNull();
    expect(await client(410, { error: { code: "gone" } }).db.getTrace("a", "b")).toBeNull();
    expect(await client(404, { error: { code: "not_found" } }).db.tombstone("a", "b")).toBeNull();
  });

  it("refuses a 2xx that is not JSON, and reports an unreachable server as StoreError", async () => {
    await expect(client(200, "not json").db.me()).rejects.toMatchObject({ code: "bad_response" });
    const down = new HttpSeshi({
      server: "https://seshi.example.com",
      token: "tok",
      fetch: async () => {
        throw new Error("connection refused");
      },
    });
    await expect(down.me()).rejects.toThrow(/cannot reach https:\/\/seshi.example.com/);
  });
});
