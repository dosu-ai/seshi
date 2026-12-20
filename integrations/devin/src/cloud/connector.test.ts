import type { ConnectorContext, ConnectorFailure, Cursor, SubmitOutcome } from "@seshi/kit";
import type { Envelope } from "@seshi/model";
import { describe, expect, test } from "vitest";
import type { AcpSocket } from "./acp";
import { acpUrl, DevinAuthError, restUrl } from "./acp";
import { devinCloudConnector, readDevinCloudCursor, rewindDevinCloud } from "./connector";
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
  /** Mutable repository settings returned only with the replay. */
  settings = new Map<string, string[]>();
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
  /** Sockets opened. */
  connections = 0;
  /** Sessions whose replay never comes. */
  stall = new Set<string>();
  /** Milliseconds between a replay's updates (0: all at once). */
  replayGapMs = 0;
  /** Sessions whose replay Devin answers with an error. */
  broken = new Set<string>();
  /** `<method> <session>`: instead of answering, Devin closes the connection, or answers
   * nothing more on it; once. */
  cut = new Map<string, "close" | "silent">();
  /** Devin answers `initialize` with an error. */
  initError = false;
  /** Sockets the client closed. */
  closes = 0;
  /** Sockets after this many never open. */
  openLimit = Number.POSITIVE_INFINITY;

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
  /** Session lookups answer 503. */
  lookupDown = false;
  missingStatus = 404;
  /** `self`, `lookup` or a download's key: its answer never comes, until the request is
   * aborted. */
  hang = new Set<string>();
  /** Downloads whose body sends its first piece, then nothing. */
  trickle = new Set<string>();
  /** Requests aborted. */
  aborted = 0;

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const never = () =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => {
          this.aborted++;
          reject(init.signal?.reason);
        }),
      );
    if (url.endsWith("/v3/self")) {
      if (this.hang.has("self")) return never();
      return Response.json(this.self, { status: this.selfStatus });
    }
    const lookup = /\/v3\/organizations\/[^/]+\/sessions\/([^/]+)$/.exec(url);
    if (lookup) {
      const id = decodeURIComponent(lookup[1] as string);
      this.lookups.push(id);
      if (this.hang.has("lookup")) return never();
      if (this.lookupDown) return new Response("down", { status: 503 });
      const s = this.sessions.get(id);
      return s
        ? Response.json({ user_id: s.creator })
        : new Response("no", { status: this.missingStatus });
    }
    const key = url.replace("https://files.test/", "");
    if (this.hang.has(key)) return never();
    if (this.trickle.has(key)) {
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          c.enqueue(new TextEncoder().encode("the start"));
          init?.signal?.addEventListener("abort", () => {
            this.aborted++;
            c.error(init.signal?.reason);
          });
        },
      });
      return new Response(body);
    }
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
    this.connections++;
    if (!this.neverOpen && this.connections <= this.openLimit)
      setTimeout(() => emit("open", {}), 0);
    let silent = false;
    return {
      addEventListener: (type, listener) =>
        listeners.set(type, [...(listeners.get(type) ?? []), listener]),
      close: () => {
        this.closes++;
      },
      send: (data: string) => {
        const req = JSON.parse(data) as { id: number; method: string; params: Json };
        const p = req.params;
        const cut = `${req.method} ${String(p.sessionId ?? p.session_id ?? "")}`;
        const how = this.cut.get(cut);
        this.cut.delete(cut);
        if (how === "close") return queueMicrotask(() => emit("close", {}));
        if (silent || how === "silent") {
          silent = true;
          return;
        }
        if (req.method === "initialize")
          return this.initError
            ? answer({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "down" } })
            : answer({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 2 } });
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
          if (this.stall.has(s.id)) return;
          if (this.broken.has(s.id))
            return answer({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "no" } });
          if (this.stray) answer({ jsonrpc: "2.0", method: "session/update", params: this.stray });
          const gap = this.replayGapMs;
          const send = (msg: Json, i: number) =>
            gap > 0 ? setTimeout(() => answer(msg), gap * (i + 1)) : answer(msg);
          // As Devin sends them: each update names its session.
          for (const [i, params] of s.updates.entries())
            send(
              { jsonrpc: "2.0", method: "session/update", params: { sessionId: s.id, ...params } },
              i,
            );
          return send(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: {
                configOptions: [
                  { configId: "devin_version", currentValue: "devin-2-5" },
                  { configId: "repos", currentValue: this.settings.get(s.id) ?? [] },
                ],
                _meta: { "cognition.ai/orgId": s.org, "cognition.ai/sessionOrigin": "cli" },
              },
            },
            s.updates.length,
          );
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
/** A replay one of whose events names `acme/secret`. */
const namingSecret = (): Json[] => [
  user("Go.", 0),
  ev(
    { sessionUpdate: "agent_message", messageId: "m", content: [{ type: "text", text: "ok" }] },
    1,
    { "cognition.ai/repo": "acme/secret" },
  ),
];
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

const SOURCE: Json = { token: "cog_test", org_id: "org-1", api_url: "https://devin.test" };
/** A source that downloads full outputs (`full_output = true`). */
const FULL_OUTPUT: Json = { ...SOURCE, full_output: true };
/** Untouched for days: outside the first poll's lookback, so not listed. */
const OLD = T0 - 3 * 86_400_000;

class FakeContext {
  submitted: Envelope[] = [];
  redactions: (string | undefined)[] = [];
  cursor: Cursor | null = null;
  archives = new Map<string, string[]>();
  /** Sessions whose archived repositories the store fails to read. */
  historyDown = new Set<string>();
  /** Sessions whose archived repositories were read. */
  historyReads: string[] = [];
  logs: string[] = [];
  exclude: string[] = [];
  redact: string[] = [];
  excludedCount = 0;
  failures: ConnectorFailure[] = [];
  now = T0 + 60 * 60_000;
  answers = new Map<string, SubmitOutcome>();
  /** Connector options beside the fake socket. */
  options: Record<string, number> = {};

  constructor(
    readonly devin: FakeDevin,
    readonly config: Json = SOURCE,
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
      repositoryHistory: {
        read: async (id) => {
          this.historyReads.push(id);
          if (this.historyDown.has(id)) throw new Error("the store answered 503");
          return this.archives.get(id) ?? [];
        },
        remember: async (id, repos) => {
          this.archives.set(id, [...new Set([...(this.archives.get(id) ?? []), ...repos])]);
        },
      },
      checkpoint: {
        read: () => this.cursor,
        write: async (cursor) => {
          this.cursor = structuredClone(cursor);
        },
      },
      fetch: (input, init) => this.devin.fetch(String(input), init),
      log: {
        info: (m) => this.logs.push(m),
        warn: (m) => this.logs.push(m),
        error: (m) => this.logs.push(m),
      },
      signal: new AbortController().signal,
      now: () => new Date(this.now),
      fail: async (failure) => {
        this.failures.push(failure);
        return "failed";
      },
      excludedBy: (repos) => match(this.exclude, repos),
      excluded: () => {
        this.excludedCount++;
      },
      toolCallsRedactedBy: (repos) => match(this.redact, repos),
    };
  }

  /** A poll with a fresh connector, as after a restart: only the checkpoint carries over. */
  poll() {
    return devinCloudConnector({ socket: this.devin.socket, ...this.options }).run(this.context());
  }
}

describe("Devin's URLs", () => {
  test("a route goes under the base's own path, its query kept", () => {
    expect(restUrl("https://devin.test/gateway/?mode=test", "/v3/self")).toBe(
      "https://devin.test/gateway/v3/self?mode=test",
    );
    expect(restUrl("https://api.devin.ai", "/v3/self")).toBe("https://api.devin.ai/v3/self");
    expect(acpUrl("http://devin.test/gateway?mode=test#x")).toBe(
      "ws://devin.test/gateway/acp/live?mode=test#x",
    );
  });
});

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
    (devin.sessions.get("devin-a") as FakeSession).updated = devinTime(T0 + 70 * 60_000);
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-a"]);
    devin.touch("devin-a", T0 + 90 * 60_000);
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
    devin.touch("devin-a", T0 + 90 * 60_000);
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
    const ctx = new FakeContext(devin, FULL_OUTPUT);
    // An entry naming the host matches Devin's bare owner/name.
    ctx.exclude = ["github.com/acme/secret"];
    await ctx.poll();
    expect(ctx.submitted).toEqual([]);
    expect(ctx.excludedCount).toBe(1);
    // Nothing more of it was read: none of its outputs was downloaded.
    expect(devin.loads).toBe(0);
    ctx.exclude = [];
    devin.touch("devin-a", T0 + 90 * 60_000);
    await ctx.poll();
    expect(ctx.submitted).toEqual([]);
  });

  test("a session read again is left out unread when the list now excludes a repository it named", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { updates: namingSecret() });
    devin.add("devin-p", { at: OLD, updates: namingSecret() });
    devin.add("devin-c", { at: T0 + 1000, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-a", "devin-c"]);
    expect(devin.replays).toEqual(["devin-a", "devin-c", "devin-p"]);
    ctx.exclude = ["github.com/acme/secret"];
    devin.touch("devin-a", T0 + 90 * 60_000);
    devin.touch("devin-c", T0 + 91 * 60_000);
    await ctx.poll();
    expect(devin.replays).toHaveLength(3);
    expect(ctx.excludedCount).toBe(2);
    const { sessions } = readDevinCloudCursor(ctx.cursor);
    expect([sessions["devin-a"]?.excluded, sessions["devin-c"]?.excluded]).toEqual([
      "github.com/acme/secret",
      "github.com/acme/secret",
    ]);
  });

  test("by default nothing is downloaded, and a session is complete with its previews", async () => {
    const devin = new FakeDevin();
    const key = "terminal_contents/devin-a/1.bin";
    devin.add("devin-a", {
      updates: [user("Build it.", 0), ...shellWithOutput(key, "x".repeat(1000))],
    });
    devin.contents.set(key, "x".repeat(4000));
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(devin.loads).toBe(0);
    const sent = ctx.submitted[0] as Envelope;
    expect(sent.idempotency_key.endsWith("~cut")).toBe(false);
    expect((sent.payload as { text: string }).text).toContain(
      JSON.stringify(CUT_OUTPUT).slice(1, -1),
    );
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
    devin.touch("devin-a", T0 + 90 * 60_000);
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

  test("a child that names no repository is shown with its parent's, not an archived one", async () => {
    const devin = new FakeDevin();
    devin.add("devin-g", { at: OLD });
    devin.settings.set("devin-g", ["acme/app"]);
    devin.add("devin-p", { at: OLD, updates: childUpdates("g") });
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    const q = devin.add("devin-q", { at: T0 + 1000, repos: ["acme/api"] });
    devin.add("devin-d", { at: T0 + 2000, updates: childUpdates("q") });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(ctx.submitted.map((e) => [e.session_key, e.repo, e.project])).toEqual([
      ["devin-c", "github.com/acme/app", "app"],
      ["devin-q", "github.com/acme/api", "api"],
      ["devin-d", "github.com/acme/api", "api"],
    ]);
    // Pruned, q's repository counts for redaction, but q no longer names it.
    ctx.now += 91 * 86_400_000;
    await ctx.poll();
    q.repos = [];
    ctx.redact = ["acme/api"];
    devin.add("devin-e", { at: ctx.now, updates: childUpdates("q") });
    await ctx.poll();
    expect(ctx.submitted.at(-1)?.session_key).toBe("devin-e");
    expect(ctx.submitted.at(-1)?.repo).toBeUndefined();
    expect(ctx.redactions.at(-1)).toBe("acme/api");
  });

  test("a child is shown with the repository its parents name now", async () => {
    const devin = new FakeDevin();
    const g = devin.add("devin-g", { at: T0, repos: ["acme/g"] });
    devin.add("devin-p", { at: T0 + 1000, updates: childUpdates("g") });
    devin.add("devin-c1", { at: T0 + 2000, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    g.repos = ["acme/g2"];
    devin.touch("devin-g", ctx.now);
    devin.add("devin-c2", { at: ctx.now + 1000, updates: childUpdates("p") });
    await ctx.poll();
    expect(ctx.submitted.map((e) => [e.session_key, e.repo])).toEqual([
      ["devin-g", "github.com/acme/g"],
      ["devin-p", "github.com/acme/g"],
      ["devin-c1", "github.com/acme/g"],
      ["devin-g", "github.com/acme/g2"],
      ["devin-c2", "github.com/acme/g2"],
    ]);
  });

  test("a parent whose repository an older version did not keep passes on none", async () => {
    const devin = new FakeDevin();
    devin.add("devin-g", { at: T0, repos: ["acme/g"] });
    devin.add("devin-p", { at: T0 + 1000, repos: ["acme/p"], updates: childUpdates("g") });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    // What an older version writes back.
    for (const entry of Object.values((ctx.cursor as Json).sessions as Record<string, Json>)) {
      delete entry.repo;
    }
    devin.touch("devin-g", ctx.now);
    devin.add("devin-c", { at: ctx.now + 1000, updates: childUpdates("p") });
    await ctx.poll();
    expect(ctx.submitted.map((e) => [e.session_key, e.repo])).toEqual([
      ["devin-g", "github.com/acme/g"],
      ["devin-p", "github.com/acme/p"],
      ["devin-g", "github.com/acme/g"],
      ["devin-c", undefined],
    ]);
  });

  test("an unlisted parent is read for its repositories only when it is the member's", async () => {
    const devin = new FakeDevin();
    // Untouched for days: outside the first poll's lookback, so not listed.
    devin.add("devin-parent1", {
      at: T0 - 3 * 86_400_000,
      repos: [],
      updates: namingSecret(),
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

  test("keeps the first listing's lower bound across a restart at the read limit", async () => {
    const devin = new FakeDevin();
    const ctx = new FakeContext(devin, { ...SOURCE, max_sessions: 1 });
    const lower = ctx.now - 25 * 3_600_000;
    devin.add("devin-a", { at: lower + 10000 });
    devin.add("devin-b", { at: lower + 12000 });
    expect(await ctx.poll()).toEqual({ more: true });
    ctx.now += 60_000;
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-a", "devin-b"]);
  });

  test("remembers a replay's exclusion before waiting on its parent", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.add("devin-c", { updates: [...childUpdates("p"), ...namingSecret()] });
    const ctx = new FakeContext(devin, { ...SOURCE, max_sessions: 1 });
    ctx.exclude = ["acme/secret"];
    await ctx.poll();
    expect(ctx.excludedCount).toBe(1);
    expect(devin.lookups).toEqual([]);
    ctx.exclude = [];
    await ctx.poll();
    await ctx.poll();
    expect(ctx.submitted).toEqual([]);
  });

  test("remembers a child's repository across a parent wait and settings change", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.add("devin-c", {
      updates: [...childUpdates("p"), ...shellWithOutput("key", "earlier private result")],
      repos: ["github.com/acme/app"],
    });
    devin.settings.set("devin-c", ["github.com/acme/secret"]);
    const ctx = new FakeContext(devin, { ...SOURCE, max_sessions: 1 });
    ctx.redact = ["acme/secret"];
    await ctx.poll();
    devin.settings.delete("devin-c");
    devin.touch("devin-c", T0 + 1000);
    await ctx.poll();
    await ctx.poll();
    expect(JSON.stringify(ctx.submitted[0]?.payload)).toContain("earlier private result");
    expect(ctx.redactions).toEqual(["acme/secret"]);
    expect(ctx.submitted[0]?.repo).toBe("github.com/acme/app");
  });

  test("replacing a transcript still redacts outputs from a removed repository", async () => {
    const devin = new FakeDevin();
    const session = devin.add("devin-a", {
      repos: ["github.com/acme/app", "github.com/acme/secret"],
    });
    const ctx = new FakeContext(devin);
    ctx.redact = ["acme/secret"];
    await ctx.poll();
    session.repos.pop();
    devin.touch("devin-a", T0 + 1000);
    await ctx.poll();
    expect(ctx.redactions).toEqual(["acme/secret", "acme/secret"]);
    expect(ctx.submitted[1]?.repo).toBe("github.com/acme/app");
  });

  test("a parent read for its repositories counts toward max_sessions", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p1", { at: OLD });
    devin.add("devin-p2", { at: OLD });
    devin.add("devin-c1", { at: T0, updates: childUpdates("p1") });
    devin.add("devin-c2", { at: T0 + 1000, updates: childUpdates("p2") });
    const ctx = new FakeContext(devin, { ...SOURCE, max_sessions: 2 });
    expect(await ctx.poll()).toEqual({ more: true });
    expect(devin.replays).toEqual(["devin-c1", "devin-p1"]);
    expect(readDevinCloudCursor(ctx.cursor).window).toBe(iso(ctx.now - 25 * 3_600_000));
    expect(await ctx.poll()).toEqual({});
    expect(devin.replays).toEqual(["devin-c1", "devin-p1", "devin-c2", "devin-p2"]);
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-c1", "devin-c2"]);
    expect(readDevinCloudCursor(ctx.cursor).window).toBeDefined();
  });

  test("with one read a poll, a child's unread parent is read before the child again", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p1", { at: OLD });
    devin.add("devin-c1", { at: T0, updates: childUpdates("p1") });
    const ctx = new FakeContext(devin, { ...SOURCE, max_sessions: 1 });
    const reads: string[][] = [];
    const windows: (string | undefined)[] = [];
    for (let i = 0; i < 3; i++) {
      const before = devin.replays.length;
      await ctx.poll();
      reads.push(devin.replays.slice(before));
      windows.push(readDevinCloudCursor(ctx.cursor).window);
    }
    expect(reads).toEqual([["devin-c1"], ["devin-p1"], ["devin-c1"]]);
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-c1"]);
    const initial = iso(ctx.now - 25 * 3_600_000);
    expect(windows).toEqual([initial, initial, iso(T0 - 5 * 60_000)]);
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual([]);
  });

  test("a child waiting on an unread parent is left out with it, unread", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p1", {
      at: OLD,
      updates: namingSecret(),
    });
    devin.add("devin-c1", { at: T0, updates: childUpdates("p1") });
    const ctx = new FakeContext(devin, { ...SOURCE, max_sessions: 1 });
    ctx.exclude = ["github.com/acme/secret"];
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-c1"]);
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-c1", "devin-p1"]);
    expect(ctx.submitted).toEqual([]);
    expect(ctx.excludedCount).toBe(2);
    expect(readDevinCloudCursor(ctx.cursor).sessions["devin-c1"]?.excluded).toBe(
      "github.com/acme/secret",
    );
    await ctx.poll();
    expect(devin.replays).toHaveLength(2);
  });

  test("an unlisted parent passes on its own parent's exclusion", async () => {
    const devin = new FakeDevin();
    devin.add("devin-g", { at: OLD, updates: namingSecret() });
    devin.add("devin-p", { at: OLD, updates: childUpdates("g") });
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    ctx.exclude = ["github.com/acme/secret"];
    await ctx.poll();
    expect(ctx.submitted).toEqual([]);
    expect(devin.replays).toEqual(["devin-c", "devin-p", "devin-g"]);
    const { sessions } = readDevinCloudCursor(ctx.cursor);
    expect(["devin-c", "devin-p", "devin-g"].map((id) => sessions[id]?.excluded)).toEqual(
      Array(3).fill("github.com/acme/secret"),
    );
  });

  test("an unlisted parent its own repository excludes is not followed further", async () => {
    const devin = new FakeDevin();
    devin.add("devin-g", { at: OLD });
    devin.add("devin-p", { at: OLD, updates: [...childUpdates("g"), ...namingSecret()] });
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    ctx.exclude = ["github.com/acme/secret"];
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-c", "devin-p"]);
    expect(ctx.submitted).toEqual([]);
  });

  test("a stored parent the list now excludes leaves its child out, its own parent unread", async () => {
    const devin = new FakeDevin();
    devin.add("devin-g", { at: OLD, creator: "user-2" });
    devin.add("devin-p", { at: OLD, updates: [...childUpdates("g"), ...namingSecret()] });
    devin.add("devin-c1", { at: T0, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-c1"]);
    expect(devin.lookups).toEqual(["devin-p", "devin-g"]);
    ctx.exclude = ["github.com/acme/secret"];
    devin.add("devin-c2", { at: T0 + 1000, updates: childUpdates("p") });
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-c1"]);
    expect(devin.lookups).toEqual(["devin-p", "devin-g"]);
  });

  test("a chain of unlisted parents longer than a poll's reads goes on from there next poll", async () => {
    const devin = new FakeDevin();
    devin.add("devin-g", { at: OLD, updates: namingSecret() });
    devin.add("devin-p", { at: OLD, updates: childUpdates("g") });
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    const ctx = new FakeContext(devin, { ...SOURCE, max_sessions: 2 });
    ctx.exclude = ["github.com/acme/secret"];
    expect(await ctx.poll()).toEqual({ more: true });
    expect(devin.replays).toEqual(["devin-c", "devin-p"]);
    expect(ctx.logs).toContain("session devin-c: waits for devin-g to be read");
    expect(await ctx.poll()).toEqual({});
    expect(devin.replays).toEqual(["devin-c", "devin-p", "devin-g"]);
    expect(ctx.submitted).toEqual([]);
    expect(readDevinCloudCursor(ctx.cursor).sessions["devin-c"]?.excluded).toBe(
      "github.com/acme/secret",
    );
  });

  test("a loop of parents ends", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD, updates: childUpdates("q") });
    devin.add("devin-q", { at: OLD, updates: childUpdates("p") });
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-c", "devin-p", "devin-q"]);
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-c"]);
  });

  test("children listed before their parent are all stored, more than a poll reads", async () => {
    const devin = new FakeDevin();
    for (let i = 0; i < 3; i++)
      devin.add(`devin-c${i}`, { at: T0 + i * 1000, updates: childUpdates("p1") });
    devin.add("devin-p1", { at: T0 + 10_000 });
    const ctx = new FakeContext(devin, { ...SOURCE, max_sessions: 2 });
    expect(await ctx.poll()).toEqual({ more: true });
    expect(devin.replays).toEqual(["devin-c0", "devin-p1"]);
    expect(await ctx.poll()).toEqual({});
    expect(devin.replays).toHaveLength(4);
    expect(ctx.submitted.map((e) => e.session_key)).toEqual([
      "devin-p1",
      "devin-c0",
      "devin-c1",
      "devin-c2",
    ]);
  });

  test("an unread parent is read once a poll, even when its read fails", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p1", { at: OLD });
    devin.add("devin-c1", { at: T0, updates: childUpdates("p1") });
    devin.add("devin-c2", { at: T0 + 1000, updates: childUpdates("p1") });
    devin.stall.add("devin-p1");
    const ctx = new FakeContext(devin);
    ctx.options = { timeoutMs: 30 };
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-c1", "devin-p1", "devin-c2"]);
    expect(ctx.submitted).toEqual([]);
    expect(readDevinCloudCursor(ctx.cursor).pending.sort()).toEqual(["devin-c1", "devin-c2"]);
    devin.stall.clear();
    await ctx.poll();
    expect(devin.replays.slice(3)).toEqual(["devin-p1", "devin-c1", "devin-c2"]);
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-c1", "devin-c2"]);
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
    const ctx = new FakeContext(devin, FULL_OUTPUT);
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

  test("a /v3/self that never answers fails the poll, the request aborted", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a");
    devin.hang.add("self");
    const ctx = new FakeContext(devin);
    ctx.options = { timeoutMs: 30 };
    await expect(ctx.poll()).rejects.toThrow("Devin's /v3/self sent nothing for 30 ms");
    expect(devin.aborted).toBe(1);
    expect(devin.replays).toEqual([]);
  });

  test("an owner lookup that never answers counts as a failed lookup", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    devin.hang.add("lookup");
    const ctx = new FakeContext(devin);
    ctx.options = { timeoutMs: 30 };
    await ctx.poll();
    expect(ctx.logs).toContain(
      "the owner of session devin-p could not be looked up (Devin's session lookup sent nothing for 30 ms); tried again next poll",
    );
    expect(readDevinCloudCursor(ctx.cursor).sessions["devin-p"]?.failures).toBe(1);
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual(["devin-c"]);
    devin.hang.clear();
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-c"]);
  });

  test.each([
    ["never answers", "hang"],
    ["stops sending", "trickle"],
  ] as const)("a download that %s is given up, the session read again", async (_, how) => {
    const devin = new FakeDevin();
    devin.add("devin-a", { at: T0, updates: [user("Build.", 0), ...shellWithOutput("k1", "x")] });
    devin.add("devin-b", { at: T0 + 1000 });
    devin[how].add("k1");
    const ctx = new FakeContext(devin, FULL_OUTPUT);
    ctx.options = { timeoutMs: 30 };
    await ctx.poll();
    expect(ctx.logs).toContain(
      "session devin-a: its full outputs could not be read: a download sent nothing for 30 ms",
    );
    expect(ctx.submitted.map((e) => [e.session_key, e.idempotency_key.endsWith("~cut")])).toEqual([
      ["devin-a", true],
      ["devin-b", false],
    ]);
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual(["devin-a"]);
    expect(devin.aborted).toBe(1);
  });

  test("a download is timed by silence, not by how long it streams", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { updates: [user("Build.", 0), ...shellWithOutput("k1", "x")] });
    const ctx = new FakeContext(devin, FULL_OUTPUT);
    ctx.options = { timeoutMs: 60 };
    const fetchDevin = devin.fetch;
    // 8 pieces 20 ms apart: the download runs past the timeout, no gap comes near it.
    devin.fetch = async (url, init) => {
      if (!url.endsWith("k1")) return fetchDevin(url, init);
      let n = 0;
      const body = new ReadableStream<Uint8Array>({
        pull: async (c) => {
          await new Promise((r) => setTimeout(r, 20));
          if (n++ < 8) c.enqueue(new TextEncoder().encode(`piece ${n} `));
          else c.close();
        },
      });
      return new Response(body);
    };
    await ctx.poll();
    const e = ctx.submitted[0] as Envelope;
    expect(e.idempotency_key.endsWith("~cut")).toBe(false);
    expect((e.payload as { text: string }).text).toContain("piece 8");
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
    expect(readDevinCloudCursor(ctx.cursor).window).toBe(iso(ctx.now - 25 * 3_600_000));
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

  test("a full rewind resets polling but preserves exclusions and replay policy", async () => {
    const devin = new FakeDevin();
    const hidden = devin.add("devin-hidden", { repos: ["acme/app", "acme/hidden"] });
    const redacted = devin.add("devin-redacted", { repos: ["acme/app", "acme/private"] });
    const ctx = new FakeContext(devin);
    ctx.exclude = ["acme/hidden"];
    ctx.redact = ["acme/private"];
    await ctx.poll();
    const connector = devinCloudConnector();
    if (!ctx.cursor || !connector.reset) throw new Error("missing reset");
    ctx.cursor = connector.reset(ctx.cursor);
    expect(readDevinCloudCursor(ctx.cursor).window).toBeUndefined();
    hidden.repos.pop();
    redacted.repos.pop();
    await ctx.poll();
    expect(ctx.submitted.map((s) => s.session_key)).toEqual(["devin-redacted", "devin-redacted"]);
    expect(ctx.redactions).toEqual(["acme/private", "acme/private"]);
  });

  test("pruning idle polling state preserves the policy for historical output", async () => {
    const devin = new FakeDevin();
    const s = devin.add("devin-a", { repos: ["acme/public", "acme/private"] });
    const ctx = new FakeContext(devin);
    ctx.redact = ["acme/private"];
    await ctx.poll();
    ctx.now += 91 * 86_400_000;
    await ctx.poll();
    expect(readDevinCloudCursor(ctx.cursor).sessions).toEqual({});
    const archived = ctx.archives.get("devin-a");
    expect(archived).toContain("acme/private");
    s.repos.pop();
    devin.touch("devin-a", ctx.now);
    await ctx.poll();
    expect(ctx.redactions).toEqual(["acme/private", "acme/private"]);
  });

  test("a session's archived repositories are read once a poll", async () => {
    const devin = new FakeDevin();
    // Put behind its parent, the child is handled twice.
    devin.add("devin-child", { at: T0, updates: childUpdates("parent1") });
    devin.add("devin-parent1", { at: T0 + 5000 });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(ctx.historyReads).toEqual(["devin-child", "devin-parent1"]);
  });

  test("a store that fails to give archived repositories charges no session, which waits", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    devin.add("devin-s", { at: T0 + 1000 });
    devin.add("devin-m", { at: T0 + 2000 });
    const ctx = new FakeContext(devin);
    ctx.archives.set("devin-p", ["acme/old"]);
    ctx.redact = ["acme/old"];
    ctx.historyDown = new Set(["devin-p", "devin-s"]);
    for (let i = 0; i < 6; i++) await ctx.poll();
    expect(ctx.failures).toEqual([]);
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-m"]);
    expect(readDevinCloudCursor(ctx.cursor).pending.sort()).toEqual(["devin-c", "devin-s"]);
    ctx.historyDown.clear();
    await ctx.poll();
    expect(ctx.submitted.map((e, i) => [e.session_key, ctx.redactions[i]])).toEqual([
      ["devin-m", undefined],
      ["devin-c", "acme/old"],
      ["devin-s", undefined],
    ]);
    // Waiting read nothing again.
    expect(devin.replays).toEqual(["devin-c", "devin-m", "devin-p", "devin-c", "devin-s"]);
  });

  test("what a session is known to name excludes it though the store fails to give its archive", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    devin.add("devin-x", { at: T0 + 1000, repos: ["acme/secret"] });
    const ctx = new FakeContext(devin);
    // Kept by a rewind to the start, say.
    ctx.cursor = { v: 1, sessions: { "devin-p": { at: iso(T0), observed: ["acme/secret"] } } };
    ctx.exclude = ["acme/secret"];
    ctx.historyDown = new Set(["devin-p", "devin-x"]);
    await ctx.poll();
    const cursor = readDevinCloudCursor(ctx.cursor);
    for (const key of ["devin-p", "devin-c", "devin-x"]) {
      expect(cursor.sessions[key]?.excluded).toBe("acme/secret");
    }
    expect(cursor.pending).toEqual([]);
  });

  test("a child waits for a parent let go before whose archive the store fails to give", async () => {
    const devin = new FakeDevin();
    devin.add("devin-s", { at: T0 - 5000 });
    devin.broken.add("devin-s");
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 5; i++) await ctx.poll();
    devin.broken.clear();
    devin.touch("devin-s", ctx.now);
    devin.add("devin-c", { at: ctx.now + 1000, updates: childUpdates("s") });
    ctx.historyDown.add("devin-s");
    await ctx.poll();
    ctx.historyDown.clear();
    await ctx.poll();
    expect(ctx.failures.map((f) => f.session_key)).toEqual(["devin-s"]);
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-s", "devin-c"]);
  });

  test.each([403, 404])(
    "applies an archived parent's repositories on owner lookup %i",
    async (status) => {
      const devin = new FakeDevin();
      devin.add("devin-p", { repos: ["acme/protected"] });
      const ctx = new FakeContext(devin);
      await ctx.poll();
      devin.sessions.clear();
      ctx.now += 91 * 86_400_000;
      await ctx.poll();
      const archived = ctx.archives.get("devin-p");
      await ctx.poll();
      expect(ctx.archives.get("devin-p")).toBe(archived);
      expect(readDevinCloudCursor(ctx.cursor).sessions).toEqual({});
      devin.missingStatus = status;
      ctx.redact = ["acme/protected"];
      devin.add("devin-c", { at: ctx.now, updates: childUpdates("p") });
      await ctx.poll();
      expect(devin.lookups).toContain("devin-p");
      expect(ctx.redactions).toEqual([undefined, "acme/protected"]);
      expect(ctx.submitted.at(-1)?.repo).toBeUndefined();
      ctx.exclude = ["acme/protected"];
      devin.add("devin-next", { at: ctx.now + 1000, updates: childUpdates("p") });
      await ctx.poll();
      expect(ctx.submitted).toHaveLength(2);
      expect(readDevinCloudCursor(ctx.cursor).sessions["devin-next"]?.excluded).toBe(
        "acme/protected",
      );
    },
  );

  test("archives inherited policy for an intermediate parent read only for a child", async () => {
    const devin = new FakeDevin();
    devin.add("devin-g", { at: OLD, updates: namingSecret() });
    devin.add("devin-p", { at: OLD, updates: childUpdates("g") });
    devin.add("devin-c", { updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    ctx.redact = ["acme/secret"];
    await ctx.poll();
    devin.sessions.clear();
    ctx.now += 91 * 86_400_000;
    await ctx.poll();
    expect(readDevinCloudCursor(ctx.cursor).sessions).toEqual({});
    devin.missingStatus = 403;
    devin.add("devin-d", { at: ctx.now, updates: childUpdates("p") });
    await ctx.poll();
    expect(ctx.redactions).toEqual(["acme/secret", "acme/secret"]);
    ctx.exclude = ["acme/secret"];
    devin.add("devin-e", { at: ctx.now + 1000, updates: childUpdates("p") });
    await ctx.poll();
    expect(ctx.submitted).toHaveLength(2);
    expect(readDevinCloudCursor(ctx.cursor).sessions["devin-e"]?.excluded).toBe("acme/secret");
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

  test("a bare owner/name, as Devin names repositories, is the session's GitHub repository", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { repos: ["acme/app"] });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(ctx.submitted[0]).toMatchObject({ repo: "github.com/acme/app", project: "app" });
  });

  test("the window moves by what Devin lists while the member is idle, by Devin's clock", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a");
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(readDevinCloudCursor(ctx.cursor).window).toBe(iso(T0 - 5 * 60_000));
    const theirs = T0 + 30 * 86_400_000;
    devin.add("devin-theirs", { creator: "user-2", at: theirs });
    // seshi's clock runs 20 minutes ahead of Devin's: it plays no part.
    ctx.now = theirs + 20 * 60_000;
    await ctx.poll();
    expect(devin.lists.at(-1)?.["cognition.ai/updatedAfter"]).toBe(iso(T0 - 5 * 60_000));
    expect(readDevinCloudCursor(ctx.cursor).window).toBe(iso(theirs - 5 * 60_000));
  });

  test("a replay is timed by silence, not by how long it streams", async () => {
    const devin = new FakeDevin();
    // 13 gaps of 20 ms: the stream runs past the 150 ms timeout, no gap comes near it.
    devin.add("devin-a", {
      updates: Array.from({ length: 12 }, (_, i) => reply(`step ${i}`, i)),
    });
    devin.replayGapMs = 20;
    const ctx = new FakeContext(devin);
    ctx.options = { timeoutMs: 150 };
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-a"]);
  });

  test("a replay that stalls is read again next poll, on a new connection for the rest", async () => {
    const devin = new FakeDevin();
    devin.add("devin-stuck", { at: T0 });
    devin.add("devin-next", { at: T0 + 1000 });
    devin.stall.add("devin-stuck");
    const ctx = new FakeContext(devin);
    ctx.options = { timeoutMs: 30 };
    await ctx.poll();
    expect(devin.replays).toEqual(["devin-stuck", "devin-next"]);
    expect(devin.connections).toBe(2);
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-next"]);
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual(["devin-stuck"]);
  });

  test("a session whose reads keep failing is let go, then read again on new activity", async () => {
    const devin = new FakeDevin();
    devin.add("devin-bad", { at: T0 });
    devin.add("devin-good", { at: T0 + 1000 });
    devin.broken.add("devin-bad");
    // One read a poll, which the failing session, the older, takes first.
    const ctx = new FakeContext(devin, { ...SOURCE, max_sessions: 1 });
    for (let i = 0; i < 5; i++) expect(await ctx.poll()).toEqual({ more: true });
    expect(devin.replays).toEqual(Array(5).fill("devin-bad"));
    expect(ctx.failures.map((f) => [f.code, f.session_key])).toEqual([
      ["read_failed", "devin-bad"],
    ]);
    expect(await ctx.poll()).toEqual({});
    expect(devin.replays.at(-1)).toBe("devin-good");
    const cursor = readDevinCloudCursor(ctx.cursor);
    expect(cursor.pending).toEqual([]);
    expect(cursor.window).toBe(iso(T0 + 1000 - 5 * 60_000));
    await ctx.poll();
    expect(devin.replays).toHaveLength(6);
    devin.broken.clear();
    devin.touch("devin-bad", T0 + 90 * 60_000);
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-good", "devin-bad"]);
  });

  test.each([
    ["unlisted", OLD],
    ["listed", T0 + 5000],
  ] as const)(
    "an %s parent no read gets through is let go with its children, under one notice",
    async (_, at) => {
      const devin = new FakeDevin();
      devin.add("devin-p", { at });
      devin.broken.add("devin-p");
      for (let i = 0; i < 3; i++)
        devin.add(`devin-c${i}`, { at: T0 + i * 1000, updates: childUpdates("p") });
      const ctx = new FakeContext(devin);
      const parentReads = () => devin.replays.filter((r) => r === "devin-p").length;
      for (let i = 0; i < 4; i++) await ctx.poll();
      expect(readDevinCloudCursor(ctx.cursor).pending.sort()).toEqual(
        at === OLD
          ? ["devin-c0", "devin-c1", "devin-c2"]
          : ["devin-c0", "devin-c1", "devin-c2", "devin-p"],
      );
      await ctx.poll();
      expect(parentReads()).toBe(5);
      expect(ctx.failures.map((f) => [f.code, f.session_key])).toEqual([
        ["read_failed", "devin-p"],
      ]);
      expect(ctx.failures[0]?.message).toContain("devin-c0, devin-c1, devin-c2");
      const cursor = readDevinCloudCursor(ctx.cursor);
      expect(cursor.pending).toEqual([]);
      expect(cursor.window).toBe(iso(Math.max(at, T0 + 2000) - 5 * 60_000));
      await ctx.poll();
      expect(parentReads()).toBe(5);
      // A child's own activity gives it one more read; failing, it is let go again at once.
      devin.touch("devin-c0", T0 + 90 * 60_000);
      await ctx.poll();
      expect(parentReads()).toBe(6);
      expect(ctx.submitted).toEqual([]);
      expect(ctx.failures.map((f) => f.session_key)).toEqual(["devin-p", "devin-p"]);
      expect(ctx.failures[1]?.message).toMatch(/could not be read on one more try .*\(devin-c0\)/);
      expect(readDevinCloudCursor(ctx.cursor).pending).toEqual([]);
    },
  );

  test("a child let go with its parent is stored on its own new activity once the parent reads", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.broken.add("devin-p");
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 5; i++) await ctx.poll();
    expect(ctx.failures.map((f) => f.session_key)).toEqual(["devin-p"]);
    devin.broken.clear();
    devin.touch("devin-c", T0 + 90 * 60_000);
    ctx.now = T0 + 91 * 60_000;
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-c"]);
    expect(ctx.failures).toHaveLength(1);
    expect(readDevinCloudCursor(ctx.cursor).sessions["devin-p"]?.repos).toEqual([]);
  });

  test("a parent let go is read once more for a child's activity, still under every exclusion", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD, updates: namingSecret() });
    devin.broken.add("devin-p");
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    devin.add("devin-q", { at: OLD, creator: "user-2" });
    devin.add("devin-d", { at: T0 + 1000, updates: childUpdates("q") });
    devin.lookupDown = true;
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 5; i++) await ctx.poll();
    expect(ctx.failures.map((f) => f.session_key).sort()).toEqual(["devin-p", "devin-q"]);
    devin.broken.clear();
    devin.lookupDown = false;
    ctx.exclude = ["github.com/acme/secret"];
    devin.touch("devin-c", T0 + 90 * 60_000);
    devin.touch("devin-d", T0 + 91 * 60_000);
    ctx.now = T0 + 92 * 60_000;
    await ctx.poll();
    // The child of an excluded parent is left out with it; another member's is never opened.
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-d"]);
    expect(readDevinCloudCursor(ctx.cursor).sessions["devin-c"]?.excluded).toBe(
      "github.com/acme/secret",
    );
    expect(devin.replays).not.toContain("devin-q");
  });

  test("a parent let go with the session it waited for is read once more, then let go at once", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { at: OLD });
    devin.broken.add("devin-a");
    devin.add("devin-p", { at: T0, updates: childUpdates("a") });
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 5; i++) await ctx.poll();
    expect(ctx.failures.map((f) => f.session_key)).toEqual(["devin-a"]);
    // The parent fails too, and a child of it appears.
    devin.broken.add("devin-p");
    devin.add("devin-c", { at: T0 + 60 * 60_000, updates: childUpdates("p") });
    ctx.now = T0 + 61 * 60_000;
    const before = devin.replays.length;
    for (let i = 0; i < 3; i++) {
      await ctx.poll();
      ctx.now += 10 * 60_000;
    }
    expect(devin.replays.slice(before).filter((id) => id === "devin-p")).toHaveLength(1);
    expect(ctx.failures.at(-1)?.message).toMatch(/could not be read on one more try .*\(devin-c\)/);
  });

  test("a child let go with a parent that failed its one more read says only that it could not be read", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { at: OLD });
    devin.broken.add("devin-a");
    devin.add("devin-p", { at: T0, updates: childUpdates("a") });
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 5; i++) await ctx.poll();
    devin.broken.add("devin-p");
    // Two children: the second finds the parent let go earlier in the same poll.
    devin.add("devin-c", { at: T0 + 60 * 60_000, updates: childUpdates("p") });
    devin.add("devin-c2", { at: T0 + 60 * 60_000 + 1000, updates: childUpdates("p") });
    ctx.now = T0 + 61 * 60_000;
    await ctx.poll();
    const messages = ctx.failures.map((f) => f.message);
    expect(messages.some((m) => m.includes("polls") && m.includes("devin-c2"))).toBe(false);
    expect(messages.join("\n")).toContain(
      "devin-c2 is let go with devin-p, which could not be read",
    );
  });

  test("a parent with its repositories stored, let go after failed reads, holds back no child", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: T0, repos: ["github.com/acme/app"] });
    devin.add("devin-c1", { at: T0 + 1000, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    devin.broken.add("devin-p");
    devin.touch("devin-p", T0 + 2000);
    for (let i = 0; i < 5; i++) await ctx.poll();
    expect(ctx.failures.map((f) => f.session_key)).toEqual(["devin-p"]);
    devin.touch("devin-c1", T0 + 3000);
    devin.add("devin-c2", { at: T0 + 4000, updates: childUpdates("p") });
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual([
      "devin-p",
      "devin-c1",
      "devin-c1",
      "devin-c2",
    ]);
  });

  test("a running child of a parent that is let go stays to be read", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.broken.add("devin-p");
    devin.add("devin-c0", { at: T0, updates: childUpdates("p") });
    devin.add("devin-c1", { at: T0 + 1000, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    (devin.sessions.get("devin-c1") as FakeSession).status = "running";
    for (let i = 0; i < 4; i++) await ctx.poll();
    expect(ctx.failures[0]?.message).toContain("(devin-c0)");
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual(["devin-c1"]);
  });

  test("a rewind reads a parent let go before the time it goes back to", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: T0 - 30 * 60_000 });
    devin.broken.add("devin-p");
    for (let i = 0; i < 2; i++)
      devin.add(`devin-c${i}`, { at: T0 - 60_000, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 5; i++) await ctx.poll();
    expect(ctx.failures).toHaveLength(1);
    devin.broken.clear();
    ctx.cursor = rewindDevinCloud(ctx.cursor, new Date(T0 - 2 * 60_000));
    await ctx.poll();
    expect(devin.replays.at(-3)).toBe("devin-p");
    expect(ctx.submitted.map((e) => e.session_key).sort()).toEqual(["devin-c0", "devin-c1"]);
  });

  test("a parent whose owner lookup recovers within four polls has its child stored", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    devin.lookupDown = true;
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 4; i++) await ctx.poll();
    expect(ctx.failures).toEqual([]);
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual(["devin-c"]);
    devin.lookupDown = false;
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-c"]);
  });

  test("a parent whose owner lookup keeps failing is let go with its child after five polls", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    devin.add("devin-m", { at: T0 + 1000 });
    devin.lookupDown = true;
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 4; i++) await ctx.poll();
    expect(readDevinCloudCursor(ctx.cursor).window).toBe(iso(T0 - 5 * 60_000));
    await ctx.poll();
    expect(ctx.failures.map((f) => f.session_key)).toEqual(["devin-p"]);
    expect(ctx.failures[0]?.message).toMatch(
      /^the owner of session devin-p could not be looked up .*\(devin-c\)/,
    );
    expect(ctx.failures[0]?.message).not.toContain("could not be read");
    const cursor = readDevinCloudCursor(ctx.cursor);
    expect(cursor.pending).toEqual([]);
    expect(cursor.window).toBe(iso(T0 + 1000 - 5 * 60_000));
    expect(devin.replays).not.toContain("devin-p");
  });

  test("a child let go with an unread parent after it was let go has a record of its own", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.broken.add("devin-p");
    devin.add("devin-c0", { at: T0, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 4; i++) await ctx.poll();
    // Later in the poll that lets the parent go.
    devin.add("devin-c1", { at: T0 + 1000, updates: childUpdates("p") });
    await ctx.poll();
    expect(ctx.failures.map((f) => [f.code, f.session_key])).toEqual([
      ["read_failed", "devin-p"],
      ["read_failed", "devin-c1"],
    ]);
    expect(ctx.failures[1]?.message).toContain("devin-p");
    // A later poll: the parent is read once more, and its record names the child.
    devin.add("devin-c2", { at: T0 + 2000, updates: childUpdates("p") });
    await ctx.poll();
    expect(ctx.failures.map((f) => f.session_key)).toEqual(["devin-p", "devin-c1", "devin-p"]);
    expect(ctx.failures[2]?.message).toContain("(devin-c2)");
  });

  test("a rewind reads a parent that was let go, and its children, again", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: OLD });
    devin.broken.add("devin-p");
    devin.add("devin-c", { at: T0, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 5; i++) await ctx.poll();
    expect(ctx.failures).toHaveLength(1);
    devin.broken.clear();
    ctx.cursor = rewindDevinCloud(ctx.cursor, new Date(T0 - 60_000));
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-c"]);
  });

  test("a rewind gives a session sent without some output its polls for it again", async () => {
    const devin = new FakeDevin();
    const key = "terminal_contents/devin-a/1.bin";
    devin.add("devin-a", {
      updates: [user("Build it.", 0), ...shellWithOutput(key, "x".repeat(1000))],
    });
    devin.downloads = false;
    const ctx = new FakeContext(devin, FULL_OUTPUT);
    for (let i = 0; i < 4; i++) await ctx.poll();
    expect(readDevinCloudCursor(ctx.cursor).sessions["devin-a"]?.tries).toBe(4);
    ctx.cursor = rewindDevinCloud(ctx.cursor, new Date(T0 - 60_000));
    expect(readDevinCloudCursor(ctx.cursor).sessions["devin-a"]?.tries).toBeUndefined();
    await ctx.poll();
    const cursor = readDevinCloudCursor(ctx.cursor);
    expect(cursor.sessions["devin-a"]?.tries).toBe(1);
    expect(cursor.pending).toEqual(["devin-a"]);
  });

  test("a checkpoint this version cannot read starts over from the start, keeping what it can read", async () => {
    const devin = new FakeDevin();
    devin.add("devin-x", { repos: ["github.com/acme/secret"] });
    const a = devin.add("devin-a", { repos: ["acme/main", "acme/private"] });
    const ctx = new FakeContext(devin);
    ctx.exclude = ["acme/secret"];
    ctx.redact = ["acme/private"];
    await ctx.poll();
    const raw = structuredClone(ctx.cursor) as Json;
    Object.assign(raw.sessions as Json, {
      "devin-y": "not an entry",
      "devin-z": { at: iso(T0), observed: [1, "acme/old"] },
      "devin-v": { at: iso(T0), repos: "acme/one" },
      "devin-w": { excluded: true },
    });
    ctx.cursor = raw;
    const way = "seshi reprocess without --since starts the source over";
    await expect(ctx.poll()).rejects.toThrow(way);
    expect(() => rewindDevinCloud(raw, new Date(T0 - 60_000))).toThrow(way);
    ctx.cursor = devinCloudConnector().reset?.(raw) ?? null;
    const at = iso(ctx.now);
    expect(readDevinCloudCursor(ctx.cursor)).toEqual({
      v: 1,
      sessions: {
        "devin-x": { at, excluded: "acme/secret" },
        "devin-a": { at, observed: ["acme/main", "acme/private"] },
        "devin-z": { at: iso(T0), observed: ["acme/old"] },
        "devin-v": { at: iso(T0), observed: ["acme/one"] },
        "devin-w": { at: iso(0), excluded: "true" },
      },
      pending: [],
    });
    a.repos.pop();
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-a", "devin-a"]);
    expect(ctx.redactions).toEqual(["acme/private", "acme/private"]);
  });

  test("a checkpoint another version wrote is rewound only to the start", () => {
    expect(() => rewindDevinCloud({ v: 2, entries: [] }, new Date(T0))).toThrow(
      /not one this version wrote \(version 2\); seshi reprocess without --since/,
    );
    expect(devinCloudConnector().reset?.({ v: 2, entries: [] })).toEqual({
      v: 1,
      sessions: {},
      pending: [],
    });
  });

  test("a read that gets through starts the count of failed reads again", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a");
    devin.broken.add("devin-a");
    const ctx = new FakeContext(devin);
    for (let i = 0; i < 4; i++) await ctx.poll();
    devin.broken.clear();
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-a"]);
    // Four more failures after it: short of five in a row.
    devin.broken.add("devin-a");
    devin.touch("devin-a", T0 + 90 * 60_000);
    for (let i = 0; i < 4; i++) await ctx.poll();
    expect(readDevinCloudCursor(ctx.cursor).sessions["devin-a"]?.failures).toBe(4);
    expect(ctx.failures).toEqual([]);
  });

  test("an exclusion or a rewind starts the count of failed reads again", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { repos: ["github.com/acme/secret"] });
    devin.broken.add("devin-a");
    const ctx = new FakeContext(devin);
    const failures = (id: string) => readDevinCloudCursor(ctx.cursor).sessions[id]?.failures;
    for (let i = 0; i < 4; i++) await ctx.poll();
    ctx.exclude = ["acme/secret"];
    await ctx.poll();
    expect(failures("devin-a")).toBeUndefined();
    devin.add("devin-b");
    devin.broken.add("devin-b");
    for (let i = 0; i < 4; i++) await ctx.poll();
    expect(failures("devin-b")).toBe(4);
    ctx.cursor = rewindDevinCloud(ctx.cursor, new Date(T0 - 60_000));
    await ctx.poll();
    expect(failures("devin-b")).toBe(1);
    expect(ctx.failures).toEqual([]);
  });

  test.each([
    ["closes in a replay", "session/resume", "close"],
    ["closes while outputs are signed", "_cognition.ai/resource/load", "close"],
    ["stops answering while outputs are signed", "_cognition.ai/resource/load", "silent"],
  ] as const)(
    "a connection Devin %s is replaced for the rest of the poll",
    async (_, method, how) => {
      const devin = new FakeDevin();
      devin.add("devin-a", { at: T0, updates: [user("Build.", 0), ...shellWithOutput("k1", "x")] });
      devin.add("devin-b", { at: T0 + 1000 });
      devin.add("devin-c", { at: T0 + 2000 });
      devin.contents.set("k1", "the whole output");
      devin.cut.set(`${method} devin-a`, how);
      const ctx = new FakeContext(devin, FULL_OUTPUT);
      ctx.options = { timeoutMs: 30 };
      await ctx.poll();
      const others = ctx.submitted.map((e) => e.session_key).filter((k) => k !== "devin-a");
      expect(others).toEqual(["devin-b", "devin-c"]);
      expect(readDevinCloudCursor(ctx.cursor).pending).toEqual(["devin-a"]);
      expect(devin.connections).toBe(2);
    },
  );

  test("a closed connection is opened again only for a read", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { at: T0 });
    devin.add("devin-b", { at: T0 + 1000, repos: ["github.com/acme/secret"] });
    devin.add("devin-c", { at: T0 + 2000, status: "running" });
    devin.cut.set("session/resume devin-a", "close");
    devin.openLimit = 1;
    const ctx = new FakeContext(devin);
    ctx.exclude = ["acme/secret"];
    ctx.options = { timeoutMs: 30 };
    await ctx.poll();
    expect(devin.connections).toBe(1);
    expect(readDevinCloudCursor(ctx.cursor).sessions["devin-b"]?.excluded).toBe("acme/secret");
  });

  test("a connection that cannot be opened again ends the poll, charging no session", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { at: T0 });
    devin.add("devin-b", { at: T0 + 1000 });
    devin.cut.set("session/resume devin-a", "close");
    devin.openLimit = 1;
    const ctx = new FakeContext(devin);
    ctx.options = { timeoutMs: 30 };
    await expect(ctx.poll()).rejects.toThrow(/did not open within 30 ms/);
    const { sessions } = readDevinCloudCursor(ctx.cursor);
    expect(sessions["devin-a"]?.failures).toBe(1);
    expect(sessions["devin-b"]?.failures).toBeUndefined();
  });

  test("a connection whose initialize fails is closed", async () => {
    const devin = new FakeDevin();
    devin.initError = true;
    await expect(new FakeContext(devin).poll()).rejects.toThrow("down");
    expect(devin.closes).toBe(1);
  });

  test("a download over the limit keeps its two ends, and the session is complete", async () => {
    const devin = new FakeDevin();
    devin.add("devin-a", { updates: [user("Build.", 0), ...shellWithOutput("big.bin", "0123")] });
    devin.contents.set("big.bin", `${"h".repeat(10)}${"m".repeat(30)}${"t".repeat(10)}`);
    const ctx = new FakeContext(devin, FULL_OUTPUT);
    ctx.options = { downloadLimit: 20 };
    await ctx.poll();
    const e = ctx.submitted[0] as Envelope;
    expect(e.idempotency_key.endsWith("~cut")).toBe(false);
    expect((e.payload as { text: string }).text).toContain(
      `${"h".repeat(10)}\\n… [30 characters left out]\\n${"t".repeat(10)}`,
    );
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual([]);
  });

  test("links are signed in batches", async () => {
    const devin = new FakeDevin();
    const calls = ["k1", "k2", "k3"].flatMap((k, i) =>
      shellWithOutput(k, "x").map((u) => {
        const update = { ...(u.update as Json), toolCallId: `c${i}` };
        return { ...u, update };
      }),
    );
    devin.add("devin-a", { updates: [user("Run.", 0), ...calls] });
    for (const k of ["k1", "k2", "k3"]) devin.contents.set(k, `out ${k}`);
    const ctx = new FakeContext(devin, FULL_OUTPUT);
    ctx.options = { resourceBatch: 2 };
    await ctx.poll();
    expect(devin.loads).toBe(2);
    expect(((ctx.submitted[0] as Envelope).payload as { text: string }).text).toContain("out k3");
  });

  test("a session out of polls for its output gets polls again on new activity, and is sent once read", async () => {
    const devin = new FakeDevin();
    const key = "terminal_contents/devin-a/1.bin";
    const a = devin.add("devin-a", {
      updates: [user("Build it.", 0), ...shellWithOutput(key, "x".repeat(1000))],
    });
    devin.contents.set(key, "x".repeat(4000));
    devin.downloads = false;
    const ctx = new FakeContext(devin, FULL_OUTPUT);
    for (let i = 0; i < 5; i++) await ctx.poll();
    let cursor = readDevinCloudCursor(ctx.cursor);
    expect(cursor.pending).toEqual([]);
    expect(cursor.sessions["devin-a"]?.complete).toBe(false);
    // Its activity moves, with no event of its own: the same revision.
    a.sort = devinTime(ctx.now);
    a.updated = devinTime(ctx.now);
    await ctx.poll();
    cursor = readDevinCloudCursor(ctx.cursor);
    expect(cursor.sessions["devin-a"]?.tries).toBe(1);
    expect(cursor.pending).toEqual(["devin-a"]);
    devin.downloads = true;
    await ctx.poll();
    const last = ctx.submitted.at(-1) as Envelope;
    expect(last.idempotency_key.endsWith("~cut")).toBe(false);
    expect((last.payload as { text: string }).text).toContain("x".repeat(4000));
  });

  test("full outputs turned on and read again make a new upload, not a repeat", async () => {
    const devin = new FakeDevin();
    const key = "terminal_contents/devin-a/1.bin";
    devin.add("devin-a", {
      updates: [user("Build it.", 0), ...shellWithOutput(key, "x".repeat(1000))],
    });
    devin.contents.set(key, "x".repeat(4000));
    const ctx = new FakeContext(devin);
    await ctx.poll();
    const preview = ctx.submitted[0] as Envelope;
    ctx.cursor = rewindDevinCloud(ctx.cursor, new Date(T0 - 60_000));
    const full = new FakeContext(devin, FULL_OUTPUT);
    full.cursor = ctx.cursor;
    full.answers = ctx.answers;
    await full.poll();
    const sent = full.submitted[0] as Envelope;
    expect(sent.idempotency_key).not.toBe(preview.idempotency_key);
    expect((sent.payload as { text: string }).text).toContain("x".repeat(4000));
  });

  test("two listed sessions that name each other as parent are both stored", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: T0, updates: childUpdates("q") });
    devin.add("devin-q", { at: T0 + 1000, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key).sort()).toEqual(["devin-p", "devin-q"]);
    expect(readDevinCloudCursor(ctx.cursor).pending).toEqual([]);
  });

  test("a child waits for a listed parent whose read failed, not its old repositories", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: T0, repos: ["acme/app"] });
    devin.add("devin-c", { at: T0 + 1000, updates: childUpdates("p") });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    expect(ctx.submitted).toHaveLength(2);
    devin.touch("devin-p", ctx.now);
    devin.touch("devin-c", ctx.now + 1000);
    devin.broken.add("devin-p");
    await ctx.poll();
    expect(ctx.submitted).toHaveLength(2);
    const cursor = readDevinCloudCursor(ctx.cursor);
    expect(cursor.sessions["devin-c"]?.waits).toBe("devin-p");
    expect([...cursor.pending].sort()).toEqual(["devin-c", "devin-p"]);
  });

  test("a stored parent the list now excludes is left out for good when a child asks", async () => {
    const devin = new FakeDevin();
    devin.add("devin-p", { at: T0, repos: ["acme/app"] });
    const ctx = new FakeContext(devin);
    await ctx.poll();
    ctx.exclude = ["acme/app"];
    devin.add("devin-c", { at: ctx.now, updates: childUpdates("p") });
    await ctx.poll();
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["devin-p"]);
    const cursor = readDevinCloudCursor(ctx.cursor);
    expect(cursor.sessions["devin-p"]?.excluded).toBe("acme/app");
    expect(cursor.sessions["devin-c"]?.excluded).toBe("acme/app");
  });
});
