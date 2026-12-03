/** The Compliance API poller against a fake API (no request leaves the machine) and a fake
 * context that records what it submits and keeps each session's log length, refusing an append
 * at another offset as the server does. */

import type { ConnectorContext, Cursor, SubmitOutcome } from "@seshi/kit";
import type { Envelope } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { ComplianceApiError, type RemoteSession } from "./api";
import {
  claudeComplianceConnector,
  messageHash,
  plan,
  readClaudeComplianceConfig,
  readClaudeComplianceCursor,
  rewindClaudeCompliance,
  sessionClaims,
  sessionLabels,
} from "./connector";
import { type ComplianceMessage, normalizeCompliance } from "./format";

const NOW = new Date("2026-12-03T12:00:00Z");

const text = (id: string, role: string, words: string): ComplianceMessage => ({
  id,
  role,
  created_at: "2026-12-03T11:00:00Z",
  content: [{ type: "text", text: words, truncated: false }],
});

class FakeApi {
  sessions: RemoteSession[] = [];
  messages = new Map<string, ComplianceMessage[] | number>();
  calls: { path: string; query: URLSearchParams; key: string | null; version: string | null }[] =
    [];
  /** Answers sent before any other, in order. */
  queued: Response[] = [];
  /** Messages per page, to check paging. */
  pageSize = 2;

  session(
    id: string,
    updated: string,
    messages: ComplianceMessage[],
    extra: Partial<RemoteSession> = {},
  ) {
    this.sessions = [
      {
        id,
        status: "active",
        created_at: "2026-12-01T00:00:00Z",
        updated_at: updated,
        product_surface: "claude_projects",
        claude_project_id: "chan_1",
        user: { id: "user_1", email_address: "dev@example.com" },
        agent_id: null,
        ...extra,
      },
      ...this.sessions.filter((s) => s.id !== id),
    ];
    this.messages.set(id, messages);
  }

  fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    this.calls.push({
      path: url.pathname,
      query: url.searchParams,
      key: headers.get("x-api-key"),
      version: headers.get("anthropic-version"),
    });
    const queued = this.queued.shift();
    if (queued) return queued;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length === 5) return Response.json({ data: this.sessions, next_page: null });
    const all = this.messages.get(parts[5] as string);
    if (all === undefined) return Response.json({ error: { message: "no" } }, { status: 404 });
    if (typeof all === "number") return Response.json({ error: { message: "x" } }, { status: all });
    const start = Number(url.searchParams.get("page") ?? 0);
    const page = all.slice(start, start + this.pageSize);
    const next = start + this.pageSize < all.length ? String(start + this.pageSize) : null;
    return Response.json({ data: page, next_page: next });
  };
}

class FakeContext {
  submitted: Envelope[] = [];
  logs: string[] = [];
  stored = new Map<string, string>();
  filterUnder = 0;
  cursor: Cursor | null = null;
  now = NOW;

  constructor(
    readonly api: FakeApi,
    readonly config: Record<string, unknown> = { api_key: "key-1" },
  ) {}

  context(): ConnectorContext {
    return {
      source: { id: "claude", type: "claude-compliance", config: this.config },
      submit: async (envelope): Promise<SubmitOutcome> => {
        this.submitted.push(envelope);
        const payload = envelope.payload as { text: string; offset: number };
        const log = envelope.replace ? "" : (this.stored.get(envelope.session_key) ?? "");
        if (payload.offset !== Buffer.byteLength(log)) {
          return { status: "failed", code: "offset_mismatch", message: "mismatch", record: "r" };
        }
        const next = log + payload.text;
        if (Buffer.byteLength(next) < this.filterUnder) {
          return { status: "filtered", records_total: 0, prefix_sha256: "p", bytes_total: 0 };
        }
        this.stored.set(envelope.session_key, next);
        return {
          status: "stored",
          archive_id: "a",
          content_hash: "h",
          session_id: envelope.session_key,
          records: 1,
          events: 1,
          records_total: 1,
          prefix_sha256: "p",
          bytes_total: Buffer.byteLength(next),
        };
      },
      checkpoint: {
        read: () => this.cursor,
        write: async (cursor) => {
          this.cursor = structuredClone(cursor);
        },
      },
      fetch: (input, init) => this.api.fetch(String(input), init ?? {}),
      log: {
        info: (m) => this.logs.push(m),
        warn: (m) => this.logs.push(m),
        error: (m) => this.logs.push(m),
      },
      signal: new AbortController().signal,
      now: () => this.now,
    };
  }
}

const connector = claudeComplianceConnector({ sleep: async () => {}, backoffMs: 1 });

describe("the claude-compliance poller", () => {
  it("stores a session whole, then appends only the messages it gained", async () => {
    const api = new FakeApi();
    const first = [text("m1", "user", "Fix the build"), text("m2", "assistant", "Done.")];
    api.session("cse_1", "2026-12-03T11:00:00Z", first);
    const ctx = new FakeContext(api);
    await connector.run(ctx.context());

    expect(ctx.submitted).toHaveLength(1);
    const envelope = ctx.submitted[0] as Envelope;
    expect(envelope).toMatchObject({
      source: "claude-compliance",
      source_id: "claude",
      format: "claude-compliance-api",
      session_key: "cse_1",
      owner: "svc:claude",
      claims: { email: "dev@example.com", account_ids: { anthropic: "user_1" } },
      labels: { "claude.surface": "claude_projects", "claude.project": "chan_1" },
      payload: { kind: "log", offset: 0 },
    });
    expect(envelope.replace).toBeUndefined();
    const listCall = api.calls[0];
    expect(listCall?.key).toBe("key-1");
    expect(listCall?.version).toBe("2026-10-21");
    expect(listCall?.query.get("created_at.gte")).toBe("2026-11-03T12:00:00.000Z");
    const messagesCall = api.calls[1];
    expect(messagesCall?.query.get("tool_result_max_bytes")).toBe("-1");

    // Unchanged: not read again.
    api.calls = [];
    await connector.run(ctx.context());
    expect(api.calls.map((c) => c.path)).toEqual(["/v1/compliance/apps/sessions/remote"]);
    expect(ctx.submitted).toHaveLength(1);

    // It grew: only the new messages go, at the end of the stored log (paged over three pages).
    api.session("cse_1", "2026-12-03T11:30:00Z", [
      ...first,
      text("m3", "user", "Thanks"),
      text("m4", "assistant", "Anytime."),
      text("m5", "user", "One more"),
    ]);
    await connector.run(ctx.context());
    expect(ctx.submitted).toHaveLength(2);
    const appended = ctx.submitted[1] as Envelope;
    const payload = appended.payload as { text: string; offset: number };
    expect(payload.text.trim().split("\n")).toHaveLength(3);
    expect(payload.offset).toBeGreaterThan(0);
    const records = normalizeCompliance(ctx.stored.get("cse_1") as string);
    expect(records.filter((r) => r.role === "user").map((r) => r.content)).toEqual([
      "Fix the build",
      "Thanks",
      "One more",
    ]);
  });

  it("replaces a session whose history the API rewrote", async () => {
    const api = new FakeApi();
    api.session("cse_1", "t1", [text("m1", "user", "a"), text("m2", "assistant", "b")]);
    const ctx = new FakeContext(api);
    await connector.run(ctx.context());
    api.session("cse_1", "t2", [text("m9", "user", "compacted"), text("m10", "assistant", "c")]);
    await connector.run(ctx.context());
    const second = ctx.submitted[1] as Envelope;
    expect(second.replace).toBe(true);
    expect((second.payload as { offset: number }).offset).toBe(0);
    expect(ctx.stored.get("cse_1")).toContain("compacted");
    expect(ctx.stored.get("cse_1")).not.toContain('"m1"');
  });

  it("sends a filtered session whole again once it grows", async () => {
    const api = new FakeApi();
    api.session("cse_1", "t1", [text("m1", "user", "hi"), text("m2", "assistant", "yo")]);
    const ctx = new FakeContext(api);
    ctx.filterUnder = 400;
    await connector.run(ctx.context());
    expect(ctx.stored.has("cse_1")).toBe(false);
    ctx.filterUnder = 0;
    api.session("cse_1", "t2", [
      text("m1", "user", "hi"),
      text("m2", "assistant", "yo"),
      text("m3", "user", "longer now"),
    ]);
    await connector.run(ctx.context());
    const second = ctx.submitted[1] as Envelope;
    expect((second.payload as { offset: number }).offset).toBe(0);
    expect(second.replace).toBeUndefined();
    expect(ctx.stored.get("cse_1")?.trim().split("\n")).toHaveLength(3);
  });

  it("sends a session whole after the stored log moved, and skips pending sessions and other products", async () => {
    const api = new FakeApi();
    api.session("cse_1", "t1", [text("m1", "user", "a"), text("m2", "assistant", "b")]);
    api.session("cse_2", "t1", [], { status: "pending" });
    api.session("cse_3", "t1", [text("x", "user", "tag")], { product_surface: "claude_tag" });
    const ctx = new FakeContext(api, { api_key: "k", product_surfaces: ["claude_projects"] });
    await connector.run(ctx.context());
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["cse_1"]);

    ctx.stored.set("cse_1", "something else\n");
    api.session("cse_1", "t2", [
      text("m1", "user", "a"),
      text("m2", "assistant", "b"),
      text("m3", "user", "c"),
    ]);
    await connector.run(ctx.context());
    expect(ctx.logs.some((l) => l.includes("sent whole next poll"))).toBe(true);
    api.session("cse_1", "t3", [
      text("m1", "user", "a"),
      text("m2", "assistant", "b"),
      text("m3", "user", "c"),
    ]);
    await connector.run(ctx.context());
    const last = ctx.submitted.at(-1) as Envelope;
    expect(last.replace).toBe(true);
    expect(ctx.stored.get("cse_1")?.trim().split("\n")).toHaveLength(3);
  });

  it("stops at max_sessions and asks to run again", async () => {
    const api = new FakeApi();
    for (const id of ["cse_1", "cse_2", "cse_3"]) {
      api.session(id, "t1", [text(`${id}-a`, "user", "a"), text(`${id}-b`, "assistant", "b")]);
    }
    const ctx = new FakeContext(api, { api_key: "k", max_sessions: 2 });
    expect(await connector.run(ctx.context())).toEqual({ more: true });
    expect(ctx.submitted).toHaveLength(2);
    expect(await connector.run(ctx.context())).toBeUndefined();
    expect(ctx.submitted).toHaveLength(3);
  });

  it("retries a 429, fails the poll on a refused key, and reads a broken session again later", async () => {
    const api = new FakeApi();
    api.session("cse_1", "t1", [text("m1", "user", "a"), text("m2", "assistant", "b")]);
    api.queued.push(new Response("{}", { status: 429, headers: { "retry-after": "1" } }));
    const ctx = new FakeContext(api);
    await connector.run(ctx.context());
    expect(ctx.submitted).toHaveLength(1);

    const refused = new FakeApi();
    refused.queued.push(Response.json({ error: { message: "bad key" } }, { status: 401 }));
    await expect(connector.run(new FakeContext(refused).context())).rejects.toThrow(
      ComplianceApiError,
    );

    const broken = new FakeApi();
    broken.session("cse_1", "t1", []);
    broken.messages.set("cse_1", 400);
    const brokenCtx = new FakeContext(broken);
    await connector.run(brokenCtx.context());
    expect(brokenCtx.submitted).toHaveLength(0);
    // Backed off: not read again for five minutes, so it never holds up the other sessions.
    expect(readClaudeComplianceCursor(brokenCtx.cursor).sessions.cse_1).toMatchObject({
      bytes: 0,
      fails: 1,
      retry: "2026-12-03T12:05:00.000Z",
    });
    const calls = broken.calls.length;
    await connector.run(brokenCtx.context());
    expect(broken.calls.length - calls).toBe(1); // the list, not the transcript
    broken.messages.set("cse_1", [text("m1", "user", "a"), text("m2", "assistant", "b")]);
    brokenCtx.now = new Date("2026-12-03T12:06:00Z");
    await connector.run(brokenCtx.context());
    expect(brokenCtx.submitted).toHaveLength(1);
    const entry = readClaudeComplianceCursor(brokenCtx.cursor).sessions.cse_1;
    expect(entry?.fails).toBeUndefined();
    expect(entry?.retry).toBeUndefined();
  });

  it("keeps a refused session due, logs why, and backs off", async () => {
    const api = new FakeApi();
    api.session("cse_1", "t1", [text("m1", "user", "a"), text("m2", "assistant", "b")]);
    const ctx = new FakeContext(api);
    const submit = ctx.context().submit;
    const refusing = {
      ...ctx.context(),
      submit: async (): Promise<SubmitOutcome> => ({
        status: "failed",
        code: "too_large",
        message: "big",
        record: "r",
      }),
    };
    await connector.run(refusing);
    expect(ctx.logs.some((l) => l.includes("too_large"))).toBe(true);
    const entry = readClaudeComplianceCursor(ctx.cursor).sessions.cse_1;
    expect(entry?.updated).toBeUndefined();
    expect(entry?.fails).toBe(1);
    ctx.now = new Date("2026-12-03T12:06:00Z");
    await connector.run({ ...ctx.context(), submit });
    expect(ctx.stored.get("cse_1")?.trim().split("\n")).toHaveLength(2);
  });

  it("gives every replace a key of its own, so a second reprocess is not answered by the first", async () => {
    const api = new FakeApi();
    api.session("cse_1", "t1", [text("m1", "user", "a"), text("m2", "assistant", "b")]);
    const ctx = new FakeContext(api);
    await connector.run(ctx.context());
    for (let i = 0; i < 2; i++) {
      ctx.cursor = rewindClaudeCompliance(ctx.cursor);
      await connector.run(ctx.context());
    }
    const keys = ctx.submitted.map((e) => e.idempotency_key);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    expect(ctx.submitted.slice(1).every((e) => e.replace === true)).toBe(true);
  });

  it("sends the session whole when its last stored message changed since", async () => {
    const api = new FakeApi();
    api.session("cse_1", "t1", [text("m1", "user", "a"), text("m2", "assistant", "b")]);
    const ctx = new FakeContext(api);
    await connector.run(ctx.context());
    api.session("cse_1", "t2", [text("m1", "user", "a"), text("m2", "assistant", "b, and more")]);
    await connector.run(ctx.context());
    const last = ctx.submitted.at(-1) as Envelope;
    expect(last.replace).toBe(true);
    expect(ctx.stored.get("cse_1")).toContain("b, and more");
  });

  it("prunes sessions created before the window", async () => {
    const api = new FakeApi();
    const ctx = new FakeContext(api);
    ctx.cursor = {
      v: 1,
      sessions: {
        old: { bytes: 10, created: "2026-10-01T00:00:00Z", updated: "x" },
        recent: { bytes: 10, created: "2026-12-01T00:00:00Z", updated: "x" },
      },
    };
    await connector.run(ctx.context());
    expect(Object.keys(readClaudeComplianceCursor(ctx.cursor).sessions)).toEqual(["recent"]);
  });
});

describe("its pieces", () => {
  it("reads and checks the config", () => {
    const config = readClaudeComplianceConfig({ api_key: "k", lookback: 1000 });
    expect(config).toMatchObject({ api_key: "k", lookback: 1000, max_sessions: 50 });
    expect(() =>
      readClaudeComplianceConfig({ api_key: "k", user_ids: Array(11).fill("u") }),
    ).toThrow();
    expect(() => readClaudeComplianceConfig({ api_key: "k", max_sessions: 0 })).toThrow();
  });

  it("caps the API's retry-after and never follows a page that names itself", async () => {
    const api = new FakeApi();
    api.queued.push(new Response("{}", { status: 429, headers: { "retry-after": "3600" } }));
    await expect(connector.run(new FakeContext(api).context())).rejects.toThrow(/retry after 3600/);
    const looping = new FakeApi();
    looping.queued.push(Response.json({ data: [], next_page: "p" }));
    looping.queued.push(Response.json({ data: [], next_page: "p" }));
    await expect(connector.run(new FakeContext(looping).context())).rejects.toThrow(/page p again/);
  });

  it("refuses a checkpoint it did not write, and rewinds to replace everything", () => {
    expect(() => readClaudeComplianceCursor({ v: 2 })).toThrow();
    const rewound = readClaudeComplianceCursor(
      rewindClaudeCompliance({ v: 1, sessions: { a: { bytes: 5, updated: "t", last: "m" } } }),
    );
    expect(rewound.sessions.a).toEqual({ bytes: 5, last: "m", replace: true });
  });

  it("plans an append only after the last message stored", () => {
    const messages = [text("a", "user", "x"), text("b", "assistant", "y")];
    expect(plan(undefined, messages)).toMatchObject({ offset: 0, replace: false });
    expect(plan({ bytes: 9, last: "a" }, messages)).toMatchObject({
      offset: 9,
      replace: false,
      messages: [messages[1]],
    });
    expect(plan({ bytes: 9, last: "gone" }, messages)).toMatchObject({ offset: 0, replace: true });
    const hash = messageHash(messages[0] as ComplianceMessage);
    expect(plan({ bytes: 9, last: "a", hash }, messages)).toMatchObject({ replace: false });
    expect(plan({ bytes: 9, last: "a", hash: "other" }, messages)).toMatchObject({
      offset: 0,
      replace: true,
    });
  });

  it("names the person and where the session ran, never as its owner", () => {
    const agentOwned: RemoteSession = {
      id: "cse_x",
      user: null,
      agent_id: "cagt_1",
      started_by_user: { id: "user_9", email_address: "lead@example.com" },
      product_surface: "claude_tag",
    };
    expect(sessionClaims(agentOwned)).toEqual({
      email: "lead@example.com",
      account_ids: { anthropic: "user_9" },
    });
    expect(sessionLabels(agentOwned)).toEqual({
      "claude.surface": "claude_tag",
      "claude.agent": "cagt_1",
    });
    expect(sessionClaims({ id: "cse_y" })).toBeUndefined();
    // A Tag session names its starter even when the API gives it a user too.
    expect(
      sessionClaims({
        ...agentOwned,
        user: { id: "user_bot", email_address: null },
      }),
    ).toEqual({ email: "lead@example.com", account_ids: { anthropic: "user_9" } });
    // Any other session is its user's, each field falling back to the starter's.
    expect(
      sessionClaims({
        id: "cse_z",
        product_surface: "claude_projects",
        user: { id: "user_1", email_address: null },
        started_by_user: { id: "user_2", email_address: "s@example.com" },
      }),
    ).toEqual({ email: "s@example.com", account_ids: { anthropic: "user_1" } });
  });
});
