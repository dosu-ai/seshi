import type { ConnectorContext, Cursor, SubmitOutcome } from "@seshi/kit";
import type { Envelope } from "@seshi/model";
import { describe, expect, test } from "vitest";
import type { AcpSocket } from "./acp";
import { DevinAuthError } from "./acp";
import { devinCloudConnector, readDevinCloudCursor } from "./connector";
import { CUT_OUTPUT } from "./convert";

type Json = Record<string, unknown>;

interface FakeSession {
  id: string;
  creator: string;
  org: string;
  sort: string;
  updated: string;
  status: string;
  repos: string[];
  updates: Json[];
}

const T0 = Date.UTC(2026, 0, 2, 10, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
/** A time as Devin writes it: microseconds and an offset, not `Z`. */
const devinTime = (ms: number) => iso(ms).replace(/\.(\d{3})Z$/, ".$1000+00:00");

/** Devin's side: `/v3/self`, the ACP endpoint, and the signed downloads. */
class FakeDevin {
  sessions = new Map<string, FakeSession>();
  self: Json = { principal_type: "pat_user", user_id: "user-1", user_name: "Pat Example" };
  selfStatus = 200;
  contents = new Map<string, string>();
  downloads = true;
  /** Whether a listing honours `cognition.ai/orgIds` (a session of another org still listed
   * checks the connector's own filter). */
  orgFilter = true;
  newestFirst = true;
  pageSize = 7;
  replays: string[] = [];
  lists: Json[] = [];
  /** `resource/load` requests: what the source asked to download. */
  loads = 0;
  /** Sessions listed without `sortUpdatedAt`. */
  noSort = new Set<string>();
  /** An update for another session, pushed in the middle of each replay. */
  stray: Json | undefined;
  /** The socket never opens. */
  neverOpen = false;

  add(id: string, o: Partial<FakeSession> & { at?: number } = {}): FakeSession {
    const at = devinTime(o.at ?? T0);
    const s: FakeSession = {
      id,
      creator: o.creator ?? "user-1",
      org: o.org ?? "org-1",
      sort: o.sort ?? at,
      updated: o.updated ?? at,
      status: o.status ?? "blocked",
      repos: o.repos ?? [],
      updates: o.updates ?? [user(`Do ${id}`, 0), reply(`Did ${id}`, 1)],
    };
    this.sessions.set(id, s);
    return s;
  }

  /** New activity: a message, and both activity times move. */
  touch(id: string, ms: number) {
    const s = this.sessions.get(id) as FakeSession;
    s.sort = devinTime(ms);
    s.updated = devinTime(ms);
    s.updates.push(reply(`More on ${id}`, 2));
  }

  /** Sessions looked up by id (`/v3/organizations/{org}/sessions/{id}`). */
  lookups: string[] = [];

  fetch = async (url: string): Promise<Response> => {
    if (url.endsWith("/v3/self")) return Response.json(this.self, { status: this.selfStatus });
    const lookup = /\/v3\/organizations\/[^/]+\/sessions\/([^/]+)$/.exec(url);
    if (lookup) {
      const id = decodeURIComponent(lookup[1] as string);
      this.lookups.push(id);
      const s = this.sessions.get(id);
      return s ? Response.json({ user_id: s.creator }) : new Response("no", { status: 404 });
    }
    const key = url.replace("https://files.test/", "");
    if (this.downloads && this.contents.has(key)) return new Response(this.contents.get(key));
    return new Response("gone", { status: 500 });
  };

  socket = (): AcpSocket => {
    const listeners = new Map<string, ((e: unknown) => void)[]>();
    const emit = (type: string, event: unknown) => {
      for (const l of listeners.get(type) ?? []) l(event);
    };
    const answer = (msg: Json) =>
      queueMicrotask(() => emit("message", { data: JSON.stringify(msg) }));
    if (!this.neverOpen) setTimeout(() => emit("open", {}), 0);
    return {
      addEventListener: (type, listener) =>
        listeners.set(type, [...(listeners.get(type) ?? []), listener]),
      close: () => {},
      send: (data: string) => {
        const req = JSON.parse(data) as { id: number; method: string; params: Json };
        const p = req.params;
        if (req.method === "initialize")
          return answer({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 2 } });
        if (req.method === "session/list") {
          const m = p._meta as Json;
          this.lists.push(m);
          const orgs = m["cognition.ai/orgIds"] as string[];
          const after = String(m["cognition.ai/updatedAfter"] ?? "");
          const all = [...this.sessions.values()]
            .filter((s) => !this.orgFilter || orgs.includes(s.org))
            .filter((s) => !after || Date.parse(s.updated) > Date.parse(after))
            .sort((a, b) =>
              this.newestFirst ? b.sort.localeCompare(a.sort) : a.sort.localeCompare(b.sort),
            );
          const from = Number(p.cursor ?? 0);
          const page = all.slice(from, from + this.pageSize);
          const next = from + this.pageSize < all.length ? String(from + this.pageSize) : null;
          return answer({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              nextCursor: next,
              sessions: page.map((s) => ({
                sessionId: s.id,
                updatedAt: s.updated,
                cwd: "",
                _meta: {
                  "cognition.ai/sortUpdatedAt": this.noSort.has(s.id) ? undefined : s.sort,
                  "cognition.ai/creatorUserId": s.creator,
                  "cognition.ai/orgId": s.org,
                  "cognition.ai/statusEnum": s.status,
                  "cognition.ai/creationRepos": s.repos,
                },
              })),
            },
          });
        }
        if (req.method === "session/resume") {
          const s = this.sessions.get(String(p.sessionId)) as FakeSession;
          this.replays.push(s.id);
          if (this.stray) answer({ jsonrpc: "2.0", method: "session/update", params: this.stray });
          // As Devin sends them: each update names its session.
          for (const params of s.updates)
            answer({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: s.id, ...params },
            });
          return answer({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              configOptions: [{ configId: "devin_version", currentValue: "devin-2-5" }],
              _meta: { "cognition.ai/orgId": s.org, "cognition.ai/sessionOrigin": "cli" },
            },
          });
        }
        if (req.method === "_cognition.ai/resource/load") {
          this.loads++;
          const keys = p.s3_key_list as string[];
          return answer({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              urls_list: keys.map((k) => `https://files.test/${k}`),
              headers_list: keys.map(() => ({})),
            },
          });
        }
        answer({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "no" } });
      },
    };
  };
}

let counter = 0;
const ev = (update: Json, s: number, meta: Json = {}): Json => ({
  update: {
    ...update,
    _meta: {
      "cognition.ai/eventId": `event-${++counter}`,
      "cognition.ai/timestamp": iso(T0 + s * 1000),
      ...meta,
    },
  },
});
const user = (text: string, s: number, sender: Json = { id: "user-1", email: "pat@example.com" }) =>
  ev(
    {
      sessionUpdate: "user_message_chunk",
      messageId: `u${counter}`,
      content: { type: "text", text },
    },
    s,
    {
      "cognition.ai/sender": sender,
    },
  );
const reply = (text: string, s: number) =>
  ev(
    { sessionUpdate: "agent_message", messageId: `a${counter}`, content: [{ type: "text", text }] },
    s,
  );
/** A child session's replay: Devin's own session sends its first message. */
const childUpdates = (parent: string): Json[] => [
  user("Count the lines.", 0, { id: "devin-bot", devinSessionId: parent }),
  ev(
    {
      sessionUpdate: "agent_message",
      messageId: `c${parent}`,
      content: [{ type: "text", text: "3" }],
    },
    1,
  ),
];
const shellWithOutput = (key: string, preview: string): Json[] => [
  ev(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      title: "make",
      kind: "execute",
      status: "in_progress",
    },
    1,
    {
      "cognition.ai/command": "make",
    },
  ),
  ev(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      content: [
        {
          type: "content",
          content: { type: "resource_link", _meta: { "cognition.ai/contentsKey": key } },
        },
      ],
    },
    1,
  ),
  ev(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "completed",
      rawOutput: preview,
    },
    1,
    {
      "cognition.ai/exitCode": "0",
    },
  ),
];

class FakeContext {
  submitted: Envelope[] = [];
  redactions: (string | undefined)[] = [];
  cursor: Cursor | null = null;
  logs: string[] = [];
  exclude: string[] = [];
  redact: string[] = [];
  excludedCount = 0;
  now = T0 + 60 * 60_000;
  answers = new Map<string, SubmitOutcome>();

  constructor(
    readonly devin: FakeDevin,
    readonly config: Json = { token: "cog_test", org_id: "org-1", api_url: "https://devin.test" },
  ) {}

  context(): ConnectorContext {
    const match = (list: string[], repos: readonly string[]) =>
      list.find((e) => repos.some((r) => r.includes(e)));
    return {
      source: { id: "devin-pat", type: "devin-cloud", config: this.config },
      submit: async (envelope, options) => {
        this.submitted.push(envelope);
        this.redactions.push(options?.redactToolCalls);
        const earlier = this.answers.get(envelope.idempotency_key);
        if (earlier) return earlier;
        const outcome = {
          status: "stored",
          archive_id: "a",
          content_hash: "h",
          session_id: envelope.session_key,
          records: 2,
          events: 2,
          records_total: 2,
          prefix_sha256: "p",
          bytes_total: 1,
        } as SubmitOutcome;
        this.answers.set(envelope.idempotency_key, outcome);
        return outcome;
      },
      checkpoint: {
        read: () => this.cursor,
        write: async (cursor) => {
          this.cursor = structuredClone(cursor);
        },
      },
      fetch: (input) => this.devin.fetch(String(input)),
      log: {
        info: (m) => this.logs.push(m),
        warn: (m) => this.logs.push(m),
        error: (m) => this.logs.push(m),
      },
      signal: new AbortController().signal,
      now: () => new Date(this.now),
      excludedBy: (repos) => match(this.exclude, repos),
      excluded: () => {
        this.excludedCount++;
      },
      toolCallsRedactedBy: (repos) => match(this.redact, repos),
    };
  }

  /** A poll with a fresh connector, as after a restart: only the checkpoint carries over. */
  poll() {
    return devinCloudConnector({ socket: this.devin.socket }).run(this.context());
  }
}

describe("devin-cloud source", () => {
  test("stores the member's own sessions in the org, and never reads another's", async () => {
    const devin = new FakeDevin();
    devin.add("devin-mine");
    devin.add("devin-theirs", { creator: "user-2" });
    devin.add("devin-elsewhere", { org: "org-2" });
    devin.orgFilter = false;
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-mine"]);
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-mine"]);
    const e = ctx.submitted[0] as Envelope;
    expect(e).toMatchObject({
      source: "devin-cloud",
      format: "devin",
      replace: true,
      owner: "svc:devin-pat",
      payload: { kind: "log", encoding: "json", offset: 0 },
      claims: { account_ids: { devin: "user-1" }, name: "Pat Example", email: "pat@example.com" },
    });
    expect(devin.lists[0]?.["cognition.ai/orgIds"]).toEqual(["org-1"]);
  });

  test("reads a session again only when its activity moves", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a");
    const ctx = new FakeContext(devin);
    await ctx.poll();
    await ctx.poll();
    // A web view or a suspension moves only updatedAt.
    (devin.sessions.get("devin-a") as FakeSession).updated = devinTime(T0 + 30 * 60_000);
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-a"]);
    devin.touch("devin-a", T0 + 40 * 60_000);
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-a", "devin-a"]);
    expect(ctx.submitted).toHaveLength(2);
  });

  test("a running session waits, then is stored", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { status: "running" });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(devin.replays).toEqual([]);
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual(["devin-a"]);
    (devin.sessions.get("devin-a") as FakeSession).status = "blocked";
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-a"]);
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual([]);
  });

  test("an excluded session stays out for good, also once the entry goes", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { repos: ["github.com/acme/secret"] });
    const ctx = new FakeContext(devin);
    ctx.exclude = ["acme/secret"];
    await ctx.poll();
    expect(devin.replays).toEqual([]);
    expect(ctx.excludedCount).toBe(1);
    ctx.exclude = [];
    devin.touch("devin-a", T0 + 40 * 60_000);
    await ctx.poll();
    expect(devin.replays).toEqual([]);
    expect(ctx.submitted).toEqual([]);
  });

  test("a repository only the replay names still excludes the session, for good", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", {
      updates: [
        user("Fix it.", 0),
        ...shellWithOutput("terminal_contents/devin-a/1.bin", "x".repeat(1000)),
        ev(
          {
            sessionUpdate: "agent_message",
            messageId: "m",
            content: [{ type: "text", text: "On it." }],
          },
          1,
          {
            "cognition.ai/repo": "acme/secret",
          },
        ),
      ],
    });
    const ctx = new FakeContext(devin);
    // An entry naming the host matches Devin's bare owner/name.
    ctx.exclude = ["github.com/acme/secret"];
    await ctx.poll();
    expect(ctx.submitted).toEqual([]);
    expect(ctx.excludedCount).toBe(1);
    // Nothing more of it was read: none of its outputs was downloaded.
    expect(devin.loads).toBe(0);
    ctx.exclude = [];
    devin.touch("devin-a", T0 + 40 * 60_000);
    await ctx.poll();
    expect(ctx.submitted).toEqual([]);
  });

  test("with full_output off, a session is complete without its downloads", async () => {
    const devin = new FakeDevin();
    const key = "terminal_contents/devin-a/1.bin";
    devin.add("devin-a", {
      updates: [user("Build it.", 0), ...shellWithOutput(key, "x".repeat(1000))],
    });
    const ctx = new FakeContext(devin, {
      token: "cog_test",
      org_id: "org-1",
      api_url: "https://devin.test",
      full_output: false,
    });
    await ctx.poll();
    expect(ctx.submitted[0]?.idempotency_key.endsWith("~cut")).toBe(false);
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual([]);
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-a"]);
  });

  test("a connection that never opens ends the poll", async () => {
    const devin = new FakeDevin();
    devin.neverOpen = true;
    const ctx = new FakeContext(devin);
    const run = devinCloudConnector({ socket: devin.socket, timeoutMs: 50 }).run(ctx.context());
    await expect(run).rejects.toThrow(/did not open within 50 ms/);
  });

  test("a session listed without sortUpdatedAt is read by its updatedAt", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a");
    devin.noSort.add("devin-a");
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-a"]);
    // Its next activity is seen by updatedAt too.
    devin.touch("devin-a", T0 + 40 * 60_000);
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-a", "devin-a"]);
  });

  test("another session's update during a replay stays out of it", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a");
    devin.stray = {
      sessionId: "devin-other",
      update: {
        sessionUpdate: "agent_message",
        messageId: "x",
        content: [{ type: "text", text: "NOT THIS ONE" }],
      },
    };
    const ctx = new FakeContext(devin);
    await ctx.poll();
    const sent = ctx.submitted[0] as Envelope;
    expect((sent.payload as { text: string }).text).not.toContain("NOT THIS ONE");
  });

  test("a child of an excluded parent is left out with it, though read first", async () => {
    const devin = new FakeDevin();
    devin.add("devin-child", { at: T0, updates: childUpdates("parent1") });
    devin.add("devin-parent1", { at: T0 + 5000, repos: ["github.com/acme/secret"] });
    const ctx = new FakeContext(devin);
    ctx.exclude = ["acme/secret"];
    await ctx.poll();
    expect(ctx.submitted).toEqual([]);
    expect(ctx.excludedCount).toBe(2);
    expect(devin.replays).toEqual(["devin-child"]);
  });

  test("a child of a parent on the redaction list is redacted, and stored after it", async () => {
    const devin = new FakeDevin();
    devin.add("devin-child", { at: T0, updates: childUpdates("parent1") });
    devin.add("devin-parent1", { at: T0 + 5000, repos: ["github.com/acme/app"] });
    const ctx = new FakeContext(devin);
    ctx.redact = ["acme/app"];
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-parent1", "devin-child"]);
    expect(ctx.redactions).toEqual(["acme/app", "acme/app"]);
    expect(devin.replays).toEqual(["devin-child", "devin-parent1"]);
  });

  test("an unlisted parent is read for its repositories only when it is the member's", async () => {
    const devin = new FakeDevin();
    // Untouched for days: outside the first poll's lookback, so not listed.
    devin.add("devin-parent1", {
      at: T0 - 3 * 86_400_000,
      repos: [],
      updates: [
        user("Go.", 0),
        ev(
          {
            sessionUpdate: "agent_message",
            messageId: "m",
            content: [{ type: "text", text: "ok" }],
          },
          1,
          { "cognition.ai/repo": "acme/secret" },
        ),
      ],
    });
    devin.add("devin-child", { at: T0, updates: childUpdates("parent1") });
    devin.add("devin-theirs", { at: T0 - 3 * 86_400_000, creator: "user-2" });
    devin.add("devin-child2", { at: T0 + 1000, updates: childUpdates("theirs") });
    const ctx = new FakeContext(devin);
    ctx.exclude = ["github.com/acme/secret"];
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-child2"]);
    // The parent and its child, each counted.
    expect(ctx.excludedCount).toBe(2);
    expect(ctx.logs.some((l) => l.startsWith("session devin-parent1: not stored"))).toBe(true);
    expect(devin.lookups.sort()).toEqual(["devin-parent1", "devin-theirs"]);
    // Another member's session is never opened.
    expect(devin.replays).not.toContain("devin-theirs");
  });

  test("a session to read again that is no longer listed is let go", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { status: "running" });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual(["devin-a"]);
    devin.sessions.delete("devin-a");
    await ctx.poll();
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual([]);
  });

  test("the org's tool-call redaction list reaches submit", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { repos: ["github.com/acme/app"] });
    const ctx = new FakeContext(devin);
    ctx.redact = ["acme/app"];
    await ctx.poll();
    expect(ctx.redactions).toEqual(["acme/app"]);
    expect(ctx.submitted[0]?.repo).toBe("github.com/acme/app");
  });

  test("an output not downloaded is sent as a preview, then upgraded", async () => {
    const devin = new FakeDevin();
    const key = "terminal_contents/devin-a/1.bin";
    devin.add("devin-a", {
      updates: [user("Build it.", 0), ...shellWithOutput(key, "x".repeat(1000))],
    });
    devin.contents.set(key, "x".repeat(4000));
    devin.downloads = false;
    const ctx = new FakeContext(devin);
    await ctx.poll();
    const first = ctx.submitted[0] as Envelope;
    expect(first.idempotency_key.endsWith("~cut")).toBe(true);
    expect((first.payload as { text: string }).text).toContain(
      JSON.stringify(CUT_OUTPUT).slice(1, -1),
    );
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual(["devin-a"]);
    devin.downloads = true;
    await ctx.poll();
    const second = ctx.submitted[1] as Envelope;
    expect(second.idempotency_key.endsWith("~cut")).toBe(false);
    expect((second.payload as { text: string }).text).toContain("x".repeat(4000));
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual([]);
  });

  test("a refused token, or one that isn't a member's, fails the poll", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a");
    devin.selfStatus = 401;
    await expect(new FakeContext(devin).poll()).rejects.toBeInstanceOf(DevinAuthError);
    devin.selfStatus = 200;
    devin.self = { principal_type: "service_user", service_user_id: "svc-1" };
    await expect(new FakeContext(devin).poll()).rejects.toBeInstanceOf(DevinAuthError);
    expect(devin.replays).toEqual([]);
  });

  test("a poll cut short reaches every session, across a restart, the oldest listed last", async () => {
    const devin = new FakeDevin();
    for (let i = 0; i < 21; i++)
      devin.add(`devin-${String(i).padStart(2, "0")}`, { at: T0 + i * 1000 });
    const ctx = new FakeContext(devin, {
      token: "cog_test",
      org_id: "org-1",
      api_url: "https://devin.test",
      max_sessions: 20,
    });
    expect(await ctx.poll()).toEqual({ more: true });
    expect(readDevinCloudCursor(ctx.cursor).window).toBeUndefined();
    expect(await ctx.poll()).toEqual({});
    expect(new Set(ctx.submitted.map((e) => e.session_key)).size).toBe(21);
  });

  test("two sessions sharing an activity time are both stored", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a");
    devin.add("devin-b");
    const ctx = new FakeContext(devin, {
      token: "cog_test",
      org_id: "org-1",
      api_url: "https://devin.test",
      max_sessions: 1,
    });
    await ctx.poll();
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key).sort()).toEqual(["devin-a", "devin-b"]);
  });

  test("a child session names its parent", async () => {
    const devin = new FakeDevin();
    devin.add("devin-child", {
      updates: [
        user("Count the lines.", 0, { id: "devin-bot", devinSessionId: "parent1" }),
        reply("3", 1),
      ],
    });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(ctx.submitted[0]?.parent_session_id).toBe("devin-parent1");
    expect(ctx.submitted[0]?.claims?.email).toBeUndefined();
  });

  test("entries untouched for 90 days go; an exclusion stays", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a");
    devin.add("devin-x", { repos: ["github.com/acme/secret"] });
    const ctx = new FakeContext(devin);
    ctx.exclude = ["acme/secret"];
    await ctx.poll();
    devin.sessions.clear();
    ctx.now += 91 * 86_400_000;
    await ctx.poll();
    expect(Object.keys(readDevinCloudCursor(ctx.cursor).sessions)).toEqual(["devin-x"]);
  });
});
