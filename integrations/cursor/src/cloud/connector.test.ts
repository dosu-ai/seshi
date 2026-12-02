/** The poller against a fake Cloud Agents API (no request leaves the machine) and a fake
 * context that records what it submits and the checkpoints it writes. The fake store keeps
 * each session's log length and refuses an append at another offset, as the server does. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnectorContext, ConnectorFailure, Cursor, SubmitOutcome } from "@seshi/kit";
import { type Envelope, excludingEntry, repoExcludes } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { CursorApi, StreamPacer, StreamsLimited } from "./api";
import {
  cursorCloudConnector,
  expectedOffset,
  keptEvents,
  ownerClaims,
  projectOf,
  readCursorCloudConfig,
  readCursorCloudCursor,
  repoOf,
  SESSION_CONFLICT,
  STREAM_EXPIRED,
} from "./connector";
import { normalizeCursorCloud } from "./format";

/** A stream that sends `text` and then nothing, never closing. */
function hanging(text: string): () => Response {
  return () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
}

const NOW = new Date("2026-11-19T12:00:00Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const sse = (events: { id?: string; event: string; data: unknown }[]) =>
  events
    .map(
      (e) => `${e.id ? `id: ${e.id}\n` : ""}event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`,
    )
    .join("");

/** A run's stream: a prompt, a reply (with the deltas the format drops) and its end. */
function runStream(runId: string, prompt: string, reply: string, ended = true): string {
  const t = NOW.getTime() - HOUR;
  return sse([
    { event: "status", data: { runId, status: "RUNNING" } },
    {
      id: `${t}-0`,
      event: "interaction_update",
      data: { type: "user-message-appended", userMessage: { text: prompt } },
    },
    { id: `${t + 1}-0`, event: "interaction_update", data: { type: "token-delta", tokens: 3 } },
    { id: `${t + 2}-0`, event: "assistant", data: { text: reply } },
    { id: `${t + 2}-0`, event: "interaction_update", data: { type: "text-delta", text: reply } },
    { event: "heartbeat", data: {} },
    ...(ended
      ? [
          { id: `${t + 3}-0`, event: "result", data: { runId, status: "FINISHED", text: reply } },
          { id: `${t + 3}-0`, event: "done", data: {} },
        ]
      : []),
  ]);
}

interface FakeRun {
  id: string;
  status: string;
  createdAt: string;
  stream: string | number | (() => string | number | Response);
}

class FakeCursor {
  agents: { id: string; updatedAt: string; repos?: { url: string }[] }[] = [];
  runs = new Map<string, FakeRun[]>();
  calls: string[] = [];
  queued: Response[] = [];
  keys: string[] = [];
  /** What `GET /v1/me` answers: a member's key by default; a number answers that status. */
  me: Record<string, unknown> | number = {
    apiKeyName: "seshi",
    userId: 42,
    userEmail: "dev@example.com",
    userFirstName: "Dev",
    userLastName: "Example",
  };

  agent(
    id: string,
    updatedAt: string,
    runs: FakeRun[],
    repos: { url: string }[] = [{ url: "https://github.com/example/demo" }],
  ) {
    this.agents = [{ id, updatedAt, repos }, ...this.agents.filter((a) => a.id !== id)];
    this.runs.set(id, runs);
  }

  fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    this.calls.push(url.pathname);
    this.keys.push(new Headers(init.headers).get("authorization") ?? "");
    const queued = this.queued.shift();
    if (queued) return queued;
    if (url.pathname === "/v1/me") {
      if (typeof this.me === "number") return Response.json({}, { status: this.me });
      return Response.json(this.me);
    }
    const parts = url.pathname.split("/").filter(Boolean); // v1 agents {id} runs {run} stream
    if (parts.length === 2) return Response.json({ items: this.agents });
    const runs = this.runs.get(parts[2] as string) ?? [];
    if (parts[3] === "usage") {
      return Response.json({
        runs: [{ id: url.searchParams.get("runId"), usage: { inputTokens: 1 } }],
      });
    }
    if (parts.length === 4) {
      return Response.json({
        items: runs.map(({ id, status, createdAt }) => ({ id, status, createdAt })),
      });
    }
    const run = runs.find((r) => r.id === parts[4]);
    if (!run) return Response.json({ error: { message: "no such run" } }, { status: 404 });
    if (parts[5] === "stream") {
      const body = typeof run.stream === "function" ? run.stream() : run.stream;
      if (body instanceof Response) return body;
      if (typeof body === "number") return new Response("", { status: body });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({
      id: run.id,
      status: run.status,
      createdAt: run.createdAt,
      durationMs: 1000,
      git: { branches: [{ repoUrl: "github.com/example/demo", branch: `cursor/${run.id}` }] },
    });
  };
}

class FakeContext {
  submitted: Envelope[] = [];
  failures: ConnectorFailure[] = [];
  checkpoints: Cursor[] = [];
  logs: string[] = [];
  /** Each session's log length, as the store keeps it. */
  stored = new Map<string, number>();
  /** Answers already given, by idempotency key: a resend gets the same answer (X4.7). */
  answers = new Map<string, SubmitOutcome>();
  /** A first upload shorter than this is filtered (kept nothing of), as the session filter does. */
  filterUnder = 0;
  cursor: Cursor | null = null;
  /** The server's `[capture] exclude`. */
  exclude: string[] = [];
  /** Agents counted as excluded (the source's health). */
  excludedCount = 0;
  /** The server's `[capture] redact_tool_calls`. */
  redact: string[] = [];
  /** What each submit was asked to redact, by idempotency key. */
  redactions = new Map<string, string | undefined>();

  constructor(
    readonly api: FakeCursor,
    readonly config: Record<string, unknown> = { api_key: "key-1" },
  ) {}

  context(): ConnectorContext {
    return {
      source: { id: "cursor-team", type: "cursor-cloud", config: this.config },
      submit: async (envelope, options): Promise<SubmitOutcome> => {
        this.submitted.push(envelope);
        this.redactions.set(envelope.idempotency_key, options?.redactToolCalls);
        const earlier = this.answers.get(envelope.idempotency_key);
        if (earlier) return { ...earlier, status: "duplicate" } as SubmitOutcome;
        const payload = envelope.payload as { text: string; offset: number };
        const length = this.stored.get(envelope.session_key) ?? 0;
        if (payload.offset !== length) {
          return {
            status: "failed",
            code: "offset_mismatch",
            message: `chunk starts at byte ${payload.offset}; the session's log ends at ${length}`,
            record: "r",
          };
        }
        if (length === 0 && Buffer.byteLength(payload.text) < this.filterUnder) {
          return { status: "filtered", records_total: 0, prefix_sha256: "p", bytes_total: 0 };
        }
        const total = length + Buffer.byteLength(payload.text);
        this.stored.set(envelope.session_key, total);
        return {
          status: "stored",
          archive_id: "a",
          content_hash: "h",
          session_id: envelope.session_key,
          records: 2,
          events: 2,
          records_total: 2,
          prefix_sha256: "p",
          bytes_total: total,
        };
      },
      checkpoint: {
        read: () => this.cursor,
        write: async (cursor) => {
          this.cursor = structuredClone(cursor);
          this.checkpoints.push(this.cursor);
        },
      },
      fetch: (input, init) => this.api.fetch(String(input), init ?? {}),
      log: {
        info: (m) => this.logs.push(m),
        warn: (m) => this.logs.push(m),
        error: (m) => this.logs.push(m),
      },
      signal: new AbortController().signal,
      now: () => NOW,
      fail: async (failure) => {
        this.failures.push(failure);
        return "recorded";
      },
      excludedBy: (repos) => excludingEntry(repoExcludes(this.exclude), repos),
      toolCallsRedactedBy: (repos) => excludingEntry(repoExcludes(this.redact), repos),
      excluded: () => {
        this.excludedCount++;
      },
    };
  }
}

// Cursor's stream limits are paced on a clock that moves; this poller's clock stands still, so
// its limits are out of reach (the pacing tests below use their own).
const poller = cursorCloudConnector({
  sleep: async () => {},
  backoffMs: 1,
  readTimeoutMs: 50,
  streamLimits: [{ opens: 1_000_000, ms: 60_000 }],
});
const finished = (id: string, hoursAgo: number, stream?: FakeRun["stream"]): FakeRun => ({
  id,
  status: "FINISHED",
  createdAt: iso(NOW.getTime() - hoursAgo * HOUR),
  stream: stream ?? runStream(id, `prompt of ${id}`, `reply of ${id}`),
});

describe("the cursor-cloud poller", () => {
  it("appends an agent's finished runs to its session, in order, one line per run", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-2", 2), finished("run-1", 3)]);
    const ctx = new FakeContext(api);
    expect(await poller.run(ctx.context())).toEqual({});

    expect(ctx.submitted.map((e) => e.idempotency_key)).toEqual([
      "cursor-cloud:bc-a/run-1",
      "cursor-cloud:bc-a/run-2",
    ]);
    const [first, second] = ctx.submitted as [Envelope, Envelope];
    expect(first).toMatchObject({
      source: "cursor-cloud",
      source_id: "cursor-team",
      format: "cursor-cloud-api",
      session_key: "bc-a",
      owner: "svc:cursor-team",
      owner_basis: "service",
      caller: { kind: "service", principal: "svc:cursor-team" },
      repo: "github.com/example/demo",
      project: "demo",
      branch: "cursor/run-1",
      payload: { kind: "log", encoding: "jsonl", offset: 0 },
    });
    const text = (first.payload as { text: string }).text;
    expect((second.payload as { offset: number }).offset).toBe(Buffer.byteLength(text));
    const line = JSON.parse(text);
    expect(line).toMatchObject({
      type: "cursor_cloud_run",
      agent_id: "bc-a",
      run_id: "run-1",
      usage: { id: "run-1", usage: { inputTokens: 1 } },
    });
    expect(line.events.map((e: { event: string }) => e.event)).toEqual([
      "status",
      "interaction_update",
      "assistant",
      "result",
      "done",
    ]);
    const records = normalizeCursorCloud(text + (second.payload as { text: string }).text);
    expect(records.map((r) => r.role)).toEqual(["meta", "user", "assistant", "user", "assistant"]);

    expect(ctx.cursor).toMatchObject({
      v: 1,
      agents: { "bc-a": { updated: iso(NOW.getTime() - HOUR), through: { id: "run-2" } } },
    });
    expect(api.keys.every((k) => k === "Bearer key-1")).toBe(true);
  });

  it("reads nothing more of an agent whose updatedAt has not moved, and the next run when it does", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 3)]);
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    api.calls = [];
    await poller.run(ctx.context());
    expect(api.calls).toEqual(["/v1/agents"]);

    api.agent("bc-a", iso(NOW.getTime() - 0.1 * HOUR), [
      finished("run-1", 3),
      finished("run-9", 0.5),
    ]);
    await poller.run(ctx.context());
    expect(ctx.submitted.map((e) => e.idempotency_key)).toEqual([
      "cursor-cloud:bc-a/run-1",
      "cursor-cloud:bc-a/run-9",
    ]);
    expect(ctx.stored.get("bc-a")).toBe(
      ctx.submitted.reduce(
        (n, e) => n + Buffer.byteLength((e.payload as { text: string }).text),
        0,
      ),
    );
  });

  it("holds the runs after one still going, and leaves agents untouched past the lookback", async () => {
    const api = new FakeCursor();
    api.agent("bc-old", iso(NOW.getTime() - 30 * HOUR), [finished("run-old", 31)]);
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [
      finished("run-1", 3),
      {
        id: "run-2",
        status: "RUNNING",
        createdAt: iso(NOW.getTime() - 2 * HOUR),
        stream: runStream("run-2", "p", "r", false),
      },
      finished("run-3", 1),
    ]);
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(ctx.submitted.map((e) => e.idempotency_key)).toEqual(["cursor-cloud:bc-a/run-1"]);
    expect(api.calls.some((c) => c.includes("bc-old"))).toBe(false);
    expect(
      (ctx.cursor as { agents: Record<string, { updated?: string }> }).agents["bc-a"]?.updated,
    ).toBeUndefined();

    const runs = api.runs.get("bc-a") as FakeRun[];
    (runs[1] as FakeRun).status = "FINISHED";
    (runs[1] as FakeRun).stream = runStream("run-2", "p", "r");
    await poller.run(ctx.context());
    expect(ctx.submitted.map((e) => e.idempotency_key)).toEqual([
      "cursor-cloud:bc-a/run-1",
      "cursor-cloud:bc-a/run-2",
      "cursor-cloud:bc-a/run-3",
    ]);
  });

  it("records a run whose stream has expired and goes on to the next", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [
      finished("run-1", 24.5, 410),
      finished("run-2", 1),
    ]);
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(ctx.failures).toEqual([
      expect.objectContaining({
        code: STREAM_EXPIRED,
        session_key: "bc-a",
        idempotency_key: "cursor-cloud:bc-a/run-1~expired",
      }),
    ]);
    expect(ctx.submitted.map((e) => e.idempotency_key)).toEqual(["cursor-cloud:bc-a/run-2"]);
  });

  it("asks again for a replay that ends early, then waits for the next poll", async () => {
    const api = new FakeCursor();
    let asked = 0;
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [
      finished("run-1", 2, () => {
        asked++;
        return asked < 3 ? "" : runStream("run-1", "p", "r");
      }),
    ]);
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(asked).toBe(3);
    expect(ctx.submitted).toHaveLength(1);

    asked = -10;
    api.agent("bc-b", iso(NOW.getTime() - HOUR), [
      finished("run-x", 2, () => {
        asked++;
        return "";
      }),
    ]);
    await poller.run(ctx.context());
    expect(ctx.submitted).toHaveLength(1);
    expect(ctx.logs.some((l) => l.includes("ended before the run's result"))).toBe(true);
  });

  it("holds an agent whose stored session is not the length the checkpoint says", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 2)]);
    const ctx = new FakeContext(api);
    ctx.stored.set("bc-a", 99);
    await poller.run(ctx.context());
    expect(ctx.failures.map((f) => f.code)).toEqual([SESSION_CONFLICT]);
    const held = readCursorCloudCursor(ctx.cursor).agents["bc-a"];
    expect(held?.conflict).toContain("99 bytes long, not 0");
    expect(held?.expected).toBe(99);
    api.calls = [];
    await poller.run(ctx.context());
    expect(api.calls).toEqual(["/v1/agents"]);

    // seshi reprocess --since releases it: it goes on after where the stored session ends.
    ctx.cursor = poller.rewind?.(ctx.cursor, NOW, {}) ?? null;
    expect(readCursorCloudCursor(ctx.cursor).agents["bc-a"]).toEqual({ bytes: 99 });
    await poller.run(ctx.context());
    expect(ctx.submitted.at(-1)?.payload).toMatchObject({ offset: 99 });
    expect(readCursorCloudCursor(ctx.cursor).agents["bc-a"]?.conflict).toBeUndefined();
  });

  it("goes on to the other agents when one fails, and reads it again next poll", async () => {
    const api = new FakeCursor();
    api.agent("bc-ok", iso(NOW.getTime() - HOUR), [finished("run-ok", 2)]);
    api.agent("bc-bad", iso(NOW.getTime() - 0.5 * HOUR), [finished("run-bad", 1, 500)]);
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["bc-ok"]);
    expect(ctx.logs.some((l) => l.includes("bc-bad") && l.includes("read again next poll"))).toBe(
      true,
    );
    expect(readCursorCloudCursor(ctx.cursor).agents["bc-bad"]?.updated).toBeUndefined();

    ((api.runs.get("bc-bad") as FakeRun[])[0] as FakeRun).stream = runStream("run-bad", "p", "r");
    await poller.run(ctx.context());
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["bc-ok", "bc-bad"]);
  });

  it("stops reading a stream at done, and counts one that goes quiet as stalled", async () => {
    const api = new FakeCursor();
    api.agent("bc-open", iso(NOW.getTime() - HOUR), [
      finished("run-1", 2, hanging(runStream("run-1", "p", "r"))),
    ]);
    api.agent("bc-quiet", iso(NOW.getTime() - 0.5 * HOUR), [
      finished("run-2", 1, hanging(runStream("run-2", "p", "r", false))),
    ]);
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["bc-open"]);
    expect(ctx.logs.some((l) => l.includes("bc-quiet") && l.includes("sent nothing"))).toBe(true);
  });

  it("reads a run with the runs carried ahead of it, past the poll's last stream if need be", async () => {
    const api = new FakeCursor();
    const at = (hours: number) => iso(NOW.getTime() - hours * HOUR);
    const ctx = new FakeContext(api, { api_key: "k", max_streams: 3 });
    ctx.cursor = {
      v: 1,
      agents: {
        "bc-a": {
          bytes: 0,
          carry: [
            { at: at(5), id: "run-1" },
            { at: at(4), id: "run-2" },
            { at: at(3), id: "run-3" },
          ],
          through: { at: at(3), id: "run-3" },
        },
      },
    };
    api.agent("bc-a", at(1), [
      finished("run-1", 5),
      finished("run-2", 4),
      finished("run-3", 3),
      finished("run-4", 2),
    ]);
    // The carried runs alone take the poll's three streams; run-4 is read with them all the same.
    expect(await poller.run(ctx.context())).toEqual({});
    const text = ((ctx.submitted[0] as Envelope).payload as { text: string }).text;
    expect(
      text
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).run_id),
    ).toEqual(["run-1", "run-2", "run-3", "run-4"]);
    expect(readCursorCloudCursor(ctx.cursor).agents["bc-a"]?.carry).toBeUndefined();
  });

  it("waits with the next run while a carried run cannot be read whole", async () => {
    const api = new FakeCursor();
    const ctx = new FakeContext(api);
    ctx.cursor = {
      v: 1,
      agents: {
        "bc-a": {
          bytes: 0,
          carry: [{ at: iso(NOW.getTime() - 3 * HOUR), id: "run-1" }],
          through: { at: iso(NOW.getTime() - 3 * HOUR), id: "run-1" },
        },
      },
    };
    let whole = false;
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [
      finished("run-1", 3, () => runStream("run-1", "prompt of run-1", "reply of run-1", whole)),
      finished("run-2", 1),
    ]);
    // Cursor's replay of the carried run stops before its result: run-2 waits, carry and all.
    expect(await poller.run(ctx.context())).toEqual({});
    expect(ctx.submitted).toHaveLength(0);
    expect(readCursorCloudCursor(ctx.cursor).agents["bc-a"]?.carry).toHaveLength(1);

    whole = true;
    await poller.run(ctx.context());
    const text = ((ctx.submitted[0] as Envelope).payload as { text: string }).text;
    expect(
      text
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).run_id),
    ).toEqual(["run-1", "run-2"]);
  });

  it("records a carried run Cursor no longer has, and stores the next run without it", async () => {
    const api = new FakeCursor();
    const ctx = new FakeContext(api);
    const long = iso(NOW.getTime() - 30 * HOUR);
    ctx.cursor = {
      v: 1,
      agents: {
        "bc-a": {
          bytes: 0,
          carry: [{ at: long, id: "run-1" }],
          through: { at: long, id: "run-1" },
        },
      },
    };
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [
      finished("run-1", 30, 410),
      finished("run-2", 1),
    ]);
    await poller.run(ctx.context());
    expect(ctx.failures.map((f) => f.idempotency_key)).toEqual(["cursor-cloud:bc-a/run-1~expired"]);
    expect(ctx.submitted.map((e) => e.idempotency_key)).toEqual(["cursor-cloud:bc-a/run-2"]);
    expect(readCursorCloudCursor(ctx.cursor).agents["bc-a"]?.carry).toBeUndefined();
  });

  it("never moves an agent's log length back on an answer given earlier", async () => {
    const api = new FakeCursor();
    const ctx = new FakeContext(api);
    // Released after a conflict at 1000 bytes; run-1 was stored long ago, at 400.
    ctx.cursor = { v: 1, agents: { "bc-a": { bytes: 1000 } } };
    ctx.stored.set("bc-a", 1000);
    ctx.answers.set("cursor-cloud:bc-a/run-1", {
      status: "stored",
      archive_id: "a",
      content_hash: "h",
      session_id: "bc-a",
      records: 1,
      events: 1,
      records_total: 1,
      prefix_sha256: "p",
      bytes_total: 400,
    });
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 3), finished("run-2", 1)]);
    await poller.run(ctx.context());
    expect(ctx.failures).toEqual([]);
    expect(ctx.submitted.map((e) => (e.payload as { offset: number }).offset)).toEqual([
      1000, 1000,
    ]);
    expect(readCursorCloudCursor(ctx.cursor).agents["bc-a"]?.bytes).toBe(ctx.stored.get("bc-a"));
  });

  it("sends a run the filter kept nothing of again, ahead of the agent's next run", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - 3 * HOUR), [finished("run-1", 3)]);
    const ctx = new FakeContext(api);
    ctx.filterUnder = 2000;
    await poller.run(ctx.context());
    expect(readCursorCloudCursor(ctx.cursor).agents["bc-a"]).toMatchObject({
      bytes: 0,
      carry: [{ id: "run-1" }],
    });
    expect(ctx.logs.at(-1)).toContain("1 too short to keep yet");

    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 3), finished("run-2", 1)]);
    ctx.filterUnder = 0;
    await poller.run(ctx.context());
    const last = ctx.submitted.at(-1) as Envelope;
    const text = (last.payload as { text: string }).text;
    expect(last.payload).toMatchObject({ offset: 0 });
    expect(
      text
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).run_id),
    ).toEqual(["run-1", "run-2"]);
    expect(readCursorCloudCursor(ctx.cursor).agents["bc-a"]?.carry).toBeUndefined();
  });

  it("drops an agent nothing was stored of from the checkpoint after 90 days", async () => {
    const api = new FakeCursor();
    const ctx = new FakeContext(api);
    const old = iso(NOW.getTime() - 100 * 24 * HOUR);
    ctx.cursor = {
      v: 1,
      agents: { "bc-gone": { bytes: 0, updated: old }, "bc-kept": { bytes: 40, updated: old } },
    };
    api.agent("bc-new", iso(NOW.getTime() - HOUR), [finished("run-1", 2)]);
    await poller.run(ctx.context());
    expect(Object.keys(readCursorCloudCursor(ctx.cursor).agents).sort()).toEqual([
      "bc-kept",
      "bc-new",
    ]);
  });

  it("stops at its stream budget and says there is more", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [
      finished("run-1", 3),
      finished("run-2", 2),
      finished("run-3", 1),
    ]);
    const ctx = new FakeContext(api, { api_key: "k", max_streams: 2 });
    expect(await poller.run(ctx.context())).toEqual({ more: true });
    expect(ctx.submitted).toHaveLength(2);
    expect(await poller.run(ctx.context())).toEqual({});
    expect(ctx.submitted).toHaveLength(3);
  });

  it("waits out a 429 and tries again", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 2)]);
    api.queued.push(new Response("", { status: 429, headers: { "retry-after": "0" } }));
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(api.calls.slice(0, 2)).toEqual(["/v1/agents", "/v1/agents"]);
    expect(ctx.submitted).toHaveLength(1);
  });

  it("fails a poll whose key Cursor refuses", async () => {
    const api = new FakeCursor();
    api.queued.push(Response.json({ error: { message: "Invalid API key" } }, { status: 401 }));
    await expect(poller.run(new FakeContext(api).context())).rejects.toThrow(
      /refused the API key \(401\)/,
    );
  });
});

/** A poller of its own (its own stream pacing) whose sleeps move the clock it polls on. */
function clocked(streamLimits?: readonly { opens: number; ms: number }[]) {
  const clock = { now: NOW.getTime(), sleeps: [] as number[] };
  const own = cursorCloudConnector({
    sleep: async (ms) => {
      clock.sleeps.push(ms);
      clock.now += ms;
    },
    backoffMs: 1,
    readTimeoutMs: 50,
    ...(streamLimits ? { streamLimits } : {}),
  });
  const run = (ctx: FakeContext) => own.run({ ...ctx.context(), now: () => new Date(clock.now) });
  return { clock, run };
}

const streamsOpened = (api: FakeCursor) => api.calls.filter((p) => p.endsWith("/stream")).length;

describe("Cursor's limits on run streams", () => {
  it("counts opens in each window, and waits out a block", () => {
    const pacer = new StreamPacer([
      { opens: 2, ms: 60_000 },
      { opens: 3, ms: HOUR },
    ]);
    expect(pacer.describe()).toBe("2 a minute and 3 an hour");
    expect(pacer.take(0)).toBe(0);
    expect(pacer.take(10_000)).toBe(0);
    expect(pacer.next(20_000)).toBe(60_000);
    expect(pacer.take(60_000)).toBe(0);
    expect(pacer.next(70_000)).toBe(HOUR);
    pacer.block(HOUR + 5_000);
    expect(pacer.next(HOUR)).toBe(HOUR + 5_000);
  });

  it("gives callers that wait at once different slots", () => {
    const pacer = new StreamPacer([{ opens: 2, ms: 60_000 }]);
    pacer.take(0);
    pacer.take(0);
    // Two sources on one key, both out of room at once: one waits a minute, the other two.
    expect(pacer.take(1_000)).toBe(59_000);
    expect(pacer.take(1_000)).toBe(59_000);
    expect(pacer.take(1_000)).toBe(119_000);
  });

  it("honours a block another caller's 429 set while it waited for its slot", async () => {
    const pacer = new StreamPacer([{ opens: 1, ms: 60_000 }]);
    let clock = 0;
    const fetched: string[] = [];
    let answerB: (response: Response) => void = () => {};
    let wakeA: () => void = () => {};
    const api = (fetch: () => Promise<Response>) =>
      new CursorApi({
        apiKey: "k",
        fetch: (url) => {
          fetched.push(`${new URL(url).pathname} at ${clock}`);
          return fetch();
        },
        signal: new AbortController().signal,
        sleep: (ms) =>
          new Promise<void>((resolve) => {
            wakeA = () => {
              clock += ms;
              resolve();
            };
          }),
        retries: 0,
        pacer,
        now: () => clock,
      });
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    // B opens at 0 and waits for Cursor's answer; A takes the next slot, a minute on, and sleeps.
    const b = api(() => new Promise<Response>((resolve) => (answerB = resolve))).stream(
      "bc-b",
      "run-b",
    );
    await flush();
    const a = api(async () => new Response(runStream("run-a", "p", "r"))).stream("bc-a", "run-a");
    await flush();
    answerB(new Response("", { status: 429, headers: { "retry-after": "1800" } }));
    await expect(b).rejects.toBeInstanceOf(StreamsLimited);
    wakeA();
    await expect(a).rejects.toThrow(/Cursor asked for no run stream before \S+ \(in 1740 s\)/);
    expect(fetched).toEqual(["/v1/agents/bc-b/runs/run-b/stream at 0"]);
  });

  /** A paced API on `pacer` whose clock is `clock.now`; it records each fetch, with the time. */
  const pacedApi = (
    pacer: StreamPacer,
    clock: { now: number },
    fetched: string[],
    sleep: (ms: number) => Promise<void>,
  ) =>
    new CursorApi({
      apiKey: "k",
      fetch: async (url) => {
        fetched.push(`${new URL(url).pathname} at ${clock.now}`);
        return new Response(runStream("run", "p", "r"));
      },
      signal: new AbortController().signal,
      sleep,
      retries: 0,
      pacer,
      now: () => clock.now,
    });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("gives back the slot of a wait the poll stopped", async () => {
    const pacer = new StreamPacer([{ opens: 1, ms: 60_000 }]);
    pacer.take(0);
    const fetched: string[] = [];
    const api = pacedApi(pacer, { now: 0 }, fetched, async () => {
      throw new DOMException("stopped", "AbortError");
    });
    await expect(api.stream("bc-a", "run-a")).rejects.toThrow(/stopped/);
    expect(fetched).toEqual([]);
    // Only the open that happened counts: the next is a minute after it, not two.
    expect(pacer.next(0)).toBe(60_000);
  });

  it("counts an open whose wait woke late when it happens", async () => {
    const pacer = new StreamPacer([{ opens: 2, ms: 60_000 }]);
    pacer.take(0);
    pacer.take(10_000);
    const clock = { now: 10_000 };
    const fetched: string[] = [];
    // Its slot is at 60 s; the wait wakes 5 s late.
    const api = pacedApi(pacer, clock, fetched, async (ms) => {
      clock.now += ms + 5_000;
    });
    await api.stream("bc-a", "run-a");
    expect(fetched).toEqual(["/v1/agents/bc-a/runs/run-a/stream at 65000"]);
    expect(pacer.take(65_000)).toBe(5_000);
    // A minute after the late open, not after its slot (120 s).
    expect(pacer.next(70_000)).toBe(125_000);
  });

  it("gives up a slot it woke late for when a later one counted on it", async () => {
    const pacer = new StreamPacer([{ opens: 1, ms: 60_000 }]);
    pacer.take(0);
    const clock = { now: 0 };
    const fetched: string[] = [];
    const wake: Record<string, (at: number) => void> = {};
    const sleeper = (name: string) => () =>
      new Promise<void>((resolve) => {
        wake[name] = (at) => {
          clock.now = at;
          resolve();
        };
      });
    // A takes the slot at 60 s; at 62 s, B takes the one after it, at 120 s.
    const a = pacedApi(pacer, clock, fetched, sleeper("a")).stream("bc-a", "run-a");
    await flush();
    clock.now = 62_000;
    const b = pacedApi(pacer, clock, fetched, sleeper("b")).stream("bc-b", "run-b");
    await flush();
    // A wakes at 65 s: opening then would put two opens in B's minute, so it waits for one after B's,
    // past what a poll waits.
    wake.a?.(65_000);
    await expect(a).rejects.toBeInstanceOf(StreamsLimited);
    wake.b?.(120_000);
    await b;
    expect(fetched).toEqual(["/v1/agents/bc-b/runs/run-b/stream at 120000"]);
  });

  it("paces opens across polls, and leaves the rest for a later poll once a wait would be long", async () => {
    const { clock, run } = clocked([
      { opens: 2, ms: 60_000 },
      { opens: 3, ms: HOUR },
    ]);
    const api = new FakeCursor();
    for (const id of ["bc-d", "bc-c", "bc-b", "bc-a"]) {
      api.agent(id, iso(NOW.getTime() - HOUR), [finished(`${id}-run`, 2)]);
    }
    const ctx = new FakeContext(api);
    // The third open waits for the minute; the fourth would wait most of the hour.
    expect(await run(ctx)).toEqual({});
    expect(clock.sleeps).toEqual([60_000]);
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["bc-a", "bc-b", "bc-c"]);
    expect(streamsOpened(api)).toBe(3);
    expect(ctx.failures).toEqual([]);
    expect(ctx.logs.at(-1)).toMatch(
      /stored 3 run\(s\); no more run streams this poll: Cursor allows 2 a minute and 3 an hour run streams per caller; the next opens in 3540 s; the rest wait for the next$/,
    );
    expect(ctx.logs.join("\n")).not.toMatch(/failed/);

    clock.now += HOUR;
    expect(await run(ctx)).toEqual({});
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["bc-a", "bc-b", "bc-c", "bc-d"]);
  });

  it("paces every source that polls with one key together", async () => {
    const { run } = clocked([{ opens: 1, ms: HOUR }]);
    const poll = async (key: string) => {
      const api = new FakeCursor();
      api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 2)]);
      const ctx = new FakeContext(api, { api_key: key });
      await run(ctx);
      return ctx.submitted.length;
    };
    expect(await poll("key-a")).toBe(1);
    expect(await poll("key-a")).toBe(0);
    expect(await poll("key-b")).toBe(1);
  });

  it("waits as long as a 429 to a stream open asks, else a minute, then opens it again", async () => {
    const { clock, run } = clocked();
    const api = new FakeCursor();
    const refusedOnce = (id: string, headers: Record<string, string>) => {
      let tries = 0;
      return finished(id, 2, () =>
        tries++ === 0
          ? new Response("", { status: 429, headers })
          : runStream(id, `prompt of ${id}`, `reply of ${id}`),
      );
    };
    api.agent("bc-b", iso(NOW.getTime() - HOUR), [refusedOnce("run-b", {})]);
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [refusedOnce("run-a", { "retry-after": "7" })]);
    const ctx = new FakeContext(api);
    expect(await run(ctx)).toEqual({});
    expect(clock.sleeps).toEqual([7_000, 60_000]);
    expect(ctx.submitted).toHaveLength(2);
    expect(streamsOpened(api)).toBe(4);
  });

  it("opens nothing before a long Retry-After has passed, polls in between included", async () => {
    const { clock, run } = clocked();
    const api = new FakeCursor();
    let refusals = 1;
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [
      finished("run-a", 2, () =>
        refusals-- > 0
          ? new Response("", { status: 429, headers: { "retry-after": "1800" } })
          : runStream("run-a", "prompt", "reply"),
      ),
    ]);
    const ctx = new FakeContext(api);
    expect(await run(ctx)).toEqual({});
    expect(streamsOpened(api)).toBe(1);
    expect(ctx.logs.at(-1)).toMatch(
      /no more run streams this poll: Cursor asked for no run stream before \S+ \(in 1800 s\)/,
    );

    clock.now += 5 * 60_000;
    await run(ctx);
    expect(streamsOpened(api)).toBe(1);
    expect(ctx.submitted).toEqual([]);

    clock.now += 25 * 60_000;
    await run(ctx);
    expect(streamsOpened(api)).toBe(2);
    expect(ctx.submitted).toHaveLength(1);
  });

  it("stops opening streams for the poll when Cursor answers 429 three times in a row, failing no agent", async () => {
    const { clock, run } = clocked();
    const api = new FakeCursor();
    let refusals = 3;
    api.agent("bc-b", iso(NOW.getTime() - HOUR), [finished("run-b", 2)]);
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [
      finished("run-a", 2, () =>
        refusals-- > 0
          ? new Response("", { status: 429, headers: { "x-ratelimit-limit": "20" } })
          : runStream("run-a", "prompt", "reply"),
      ),
    ]);
    const ctx = new FakeContext(api);
    expect(await run(ctx)).toEqual({});
    expect(streamsOpened(api)).toBe(3);
    expect(ctx.submitted).toEqual([]);
    expect(ctx.failures).toEqual([]);
    expect(ctx.logs.at(-1)).toMatch(
      /no more run streams this poll: Cursor answered 429 to 3 run stream opens in a row/,
    );

    clock.now += 5 * 60_000;
    expect(await run(ctx)).toEqual({});
    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["bc-a", "bc-b"]);
  });
});

describe("the key's owner", () => {
  it("claims the member the key belongs to on every run, never as the owner", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 3), finished("run-2", 2)]);
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(ctx.submitted).toHaveLength(2);
    for (const envelope of ctx.submitted) {
      expect(envelope).toMatchObject({
        owner: "svc:cursor-team",
        claims: {
          email: "dev@example.com",
          name: "Dev Example",
          account_ids: { cursor: "42" },
        },
      });
    }
    expect(api.calls.filter((p) => p === "/v1/me")).toHaveLength(1);
  });

  it("claims no one for a service account's key", async () => {
    const api = new FakeCursor();
    api.me = { apiKeyName: "seshi-svc" };
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 2)]);
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(ctx.submitted).toHaveLength(1);
    expect(ctx.submitted[0]).not.toHaveProperty("claims");
  });

  it("stores the runs without claims when Cursor cannot say, and fails the poll when it refuses the key", async () => {
    const api = new FakeCursor();
    api.me = 404;
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 2)]);
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(ctx.submitted).toHaveLength(1);
    expect(ctx.submitted[0]).not.toHaveProperty("claims");
    expect(ctx.logs.join("\n")).toMatch(/could not read who the key belongs to/);

    const refused = new FakeCursor();
    refused.me = 401;
    refused.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 2)]);
    await expect(poller.run(new FakeContext(refused).context())).rejects.toThrow(/401/);
  });

  it("keeps only what fits a claim", () => {
    expect(
      ownerClaims({ userEmail: " dev@example.com ", userFirstName: "Dev", userLastName: " " }),
    ).toEqual({ email: "dev@example.com", name: "Dev" });
    expect(ownerClaims({ userEmail: `${"a".repeat(320)}@x`, userId: "" })).toBeUndefined();
    expect(ownerClaims({ userId: 42 })).toEqual({ account_ids: { cursor: "42" } });
    expect(ownerClaims({ userId: " user_1 " })).toEqual({ account_ids: { cursor: "user_1" } });
    expect(ownerClaims({ userId: 1.5 })).toBeUndefined();
    expect(ownerClaims({})).toBeUndefined();
  });
});

describe("the org's tool-call redaction list", () => {
  it("submits a listed agent's runs to be stored with tool calls redacted, any repository counting", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 2)]);
    api.agent(
      "bc-r",
      iso(NOW.getTime() - HOUR),
      [finished("run-r", 2)],
      [{ url: "https://github.com/example/demo" }, { url: "git@github.com:Acme/Research.git" }],
    );
    const ctx = new FakeContext(api);
    ctx.redact = ["acme/research"];
    await poller.run(ctx.context());
    const asked = (agent: string) =>
      ctx.submitted
        .filter((e) => e.session_key === agent)
        .map((e) => ctx.redactions.get(e.idempotency_key));
    expect(asked("bc-r")).toEqual(["acme/research"]);
    expect(asked("bc-a")).toEqual([undefined]);
    // Read and stored as usual: only the stored records lose the tools' detail (the pipeline).
    expect(ctx.stored.get("bc-r")).toBeGreaterThan(0);
  });

  it("excludes rather than redacts an agent on both lists", async () => {
    const api = new FakeCursor();
    api.agent(
      "bc-x",
      iso(NOW.getTime() - HOUR),
      [finished("run-x", 2)],
      [{ url: "https://github.com/acme/payroll" }],
    );
    const ctx = new FakeContext(api);
    ctx.exclude = ["acme/payroll"];
    ctx.redact = ["acme/payroll"];
    await poller.run(ctx.context());
    expect(ctx.submitted).toEqual([]);
    expect(ctx.excludedCount).toBe(1);
  });
});

describe("the org's exclude list", () => {
  it("leaves an excluded agent out before fetching any run, and counts it", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-1", 2)]);
    api.agent(
      "bc-x",
      iso(NOW.getTime() - HOUR),
      [finished("run-x", 2)],
      [{ url: "https://github.com/Acme/Payroll.git" }],
    );
    const ctx = new FakeContext(api);
    ctx.exclude = ["acme/payroll"];
    await poller.run(ctx.context());

    expect(ctx.submitted.map((e) => e.session_key)).toEqual(["bc-a"]);
    expect(api.calls.filter((c) => c.includes("bc-x"))).toEqual([]);
    expect(ctx.excludedCount).toBe(1);
    expect(ctx.logs.at(-1)).toContain("1 agent(s) not read: the org excludes their repository");
    expect(ctx.cursor).toMatchObject({
      agents: {
        "bc-x": {
          bytes: 0,
          updated: iso(NOW.getTime() - HOUR),
          // Cursor's own clock: the agent's updatedAt, past any run it has so far.
          through: { at: iso(NOW.getTime() - HOUR), id: "\uffff" },
        },
      },
    });

    // Not counted again until the agent changes.
    await poller.run(ctx.context());
    expect(ctx.excludedCount).toBe(1);
    expect(api.calls.filter((c) => c.includes("bc-x"))).toEqual([]);
  });

  it("excludes an agent with several repositories when any is listed", async () => {
    const api = new FakeCursor();
    api.agent(
      "bc-multi",
      iso(NOW.getTime() - HOUR),
      [finished("run-1", 2)],
      [{ url: "https://github.com/example/demo" }, { url: "git@github.com:acme/hr-portal.git" }],
    );
    const ctx = new FakeContext(api);
    ctx.exclude = ["github.com/acme/hr-*"];
    await poller.run(ctx.context());
    expect(ctx.submitted).toEqual([]);
    expect(ctx.excludedCount).toBe(1);
  });

  it("never matches an agent with no repository, or by a folder entry", async () => {
    const api = new FakeCursor();
    api.agent("bc-none", iso(NOW.getTime() - HOUR), [finished("run-1", 2)], []);
    api.agent("bc-a", iso(NOW.getTime() - HOUR), [finished("run-2", 2)]);
    const ctx = new FakeContext(api);
    ctx.exclude = ["/", "~", "~/**", "/**", "/home/*/example/demo"];
    await poller.run(ctx.context());
    expect(ctx.submitted.map((e) => e.session_key).sort()).toEqual(["bc-a", "bc-none"]);
    expect(ctx.excludedCount).toBe(0);
  });

  it("stops new runs of an agent added to the list, keeps what was stored, and never reads runs made while excluded", async () => {
    const api = new FakeCursor();
    api.agent("bc-a", iso(NOW.getTime() - 3 * HOUR), [finished("run-1", 4)]);
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(ctx.submitted.map((e) => e.idempotency_key)).toEqual(["cursor-cloud:bc-a/run-1"]);
    const stored = ctx.stored.get("bc-a");

    ctx.exclude = ["example/demo"];
    api.agent("bc-a", iso(NOW.getTime() - 2 * HOUR), [
      finished("run-1", 4),
      finished("run-2", 2.5),
    ]);
    await poller.run(ctx.context());
    expect(ctx.submitted).toHaveLength(1);
    expect(ctx.excludedCount).toBe(1);
    expect(ctx.cursor).toMatchObject({ agents: { "bc-a": { bytes: stored } } });

    // The entry goes: run-2 (made while excluded) is passed over, the next run is appended
    // where the stored session ends.
    ctx.exclude = [];
    api.agent("bc-a", iso(NOW.getTime() + HOUR), [
      finished("run-1", 4),
      finished("run-2", 2.5),
      { ...finished("run-3", 0), createdAt: iso(NOW.getTime() + 0.5 * HOUR) },
    ]);
    await poller.run(ctx.context());
    expect(ctx.submitted.map((e) => e.idempotency_key)).toEqual([
      "cursor-cloud:bc-a/run-1",
      "cursor-cloud:bc-a/run-3",
    ]);
    expect(ctx.submitted[1]?.payload).toMatchObject({ offset: stored });
  });

  it("cuts off on Cursor's clock: a run made in the instant of the cutoff stays passed over", async () => {
    const api = new FakeCursor();
    const at = iso(NOW.getTime() - HOUR);
    api.agent("bc-a", at, [{ ...finished("run-1", 0), createdAt: at }]);
    const ctx = new FakeContext(api);
    ctx.exclude = ["example/demo"];
    await poller.run(ctx.context());
    ctx.exclude = [];
    api.agent("bc-a", iso(NOW.getTime() - 0.5 * HOUR), [
      { ...finished("run-1", 0), createdAt: at },
      { ...finished("run-2", 0), createdAt: iso(NOW.getTime() - 0.5 * HOUR) },
    ]);
    await poller.run(ctx.context());
    expect(ctx.submitted.map((e) => e.idempotency_key)).toEqual(["cursor-cloud:bc-a/run-2"]);
  });

  it("names the repository as a laptop names its remote", async () => {
    const api = new FakeCursor();
    api.agent(
      "bc-a",
      iso(NOW.getTime() - HOUR),
      [finished("run-1", 2)],
      [{ url: "https://x-access-token:secret@GitHub.com/acme/app.git" }],
    );
    const ctx = new FakeContext(api);
    await poller.run(ctx.context());
    expect(ctx.submitted[0]).toMatchObject({ repo: "github.com/acme/app", project: "app" });
  });
});

describe("where a run ran", () => {
  it("names the repository as a laptop names its remote, and the project after it", () => {
    const agent = (url: string) => ({ id: "bc-a", repos: [{ url }] });
    for (const url of [
      "https://github.com/acme/app",
      "https://github.com/acme/app.git",
      "https://x-access-token:ghs_secret@github.com/acme/app.git",
      "git@github.com:acme/app.git",
      "ssh://git@github.com:22/acme/app.git",
      "GitHub.com/acme/app/",
    ]) {
      expect(repoOf(agent(url)), url).toBe("github.com/acme/app");
    }
    expect(projectOf("github.com/acme/app")).toBe("app");
    expect(projectOf(undefined)).toBeUndefined();
    // No repository on the agent: the one its run's branch is in.
    const run = { id: "r", git: { branches: [{ repoUrl: "https://gitlab.com/g/sub/svc" }] } };
    expect(repoOf({ id: "bc-b" }, run)).toBe("gitlab.com/g/sub/svc");
    expect(repoOf({ id: "bc-c" })).toBeUndefined();
  });
});

describe("its config and checkpoint", () => {
  it("needs a key and an https API URL", () => {
    expect(() => readCursorCloudConfig({})).toThrow(/needs api_key/);
    expect(() => readCursorCloudConfig({ api_key: "k", api_url: "http://example.com" })).toThrow(
      /must be https/,
    );
    expect(
      readCursorCloudConfig({ api_key: { reveal: () => "k" }, api_url: "http://127.0.0.1:9" }),
    ).toEqual({
      api_key: "k",
      api_url: "http://127.0.0.1:9",
      lookback: 25 * HOUR,
      max_streams: 20,
      usage: true,
    });
  });

  it("reads where the stored log ends from the pipeline's refusal", () => {
    expect(expectedOffset("chunk starts at byte 0; the session's log ends at 4096")).toBe(4096);
    expect(expectedOffset("something else")).toBeUndefined();
  });

  it("refuses a checkpoint it did not write", () => {
    expect(readCursorCloudCursor(null)).toEqual({ v: 1, agents: {} });
    expect(() => readCursorCloudCursor({ v: 2 })).toThrow(/not one this version wrote/);
    expect(() => readCursorCloudCursor({ v: 1, agents: { a: { bytes: -1 } } })).toThrow(/agent a/);
  });

  it("keeps everything but heartbeats and repeated deltas", () => {
    const fixture = readFileSync(
      join(import.meta.dirname, "..", "..", "testdata", "cloud", "tools.jsonl"),
      "utf8",
    );
    const events = JSON.parse(fixture).events;
    expect(keptEvents(events)).toEqual(events);
    expect(
      keptEvents([
        { event: "heartbeat", data: {} },
        { event: "interaction_update", data: { type: "thinking-delta" } },
        { event: "interaction_update", data: { type: "turn-ended" } },
      ]),
    ).toEqual([{ event: "interaction_update", data: { type: "turn-ended" } }]);
  });
});
