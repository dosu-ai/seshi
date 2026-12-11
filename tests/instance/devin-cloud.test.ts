/** Devin Cloud end to end: a `type = "devin-cloud"` source polled by the binary's own connector
 * over a real WebSocket, from a local server that answers like Devin's `/v3/self`, its ACP
 * endpoint and its signed downloads. The replays are hand-built in the shapes Devin sends; no
 * request leaves the machine. */

import { connectorsOf } from "@seshi/kit";
import { getTrace } from "@seshi/pipeline";
import { archiveId, readMetadata } from "@seshi/store";
import { INTEGRATIONS } from "seshi/integrations";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootInstance } from "../tooling/instance";

type Json = Record<string, unknown>;

const SOURCE = "devin-pat";
const OWNER = `svc:${SOURCE}`;
const KEY = "terminal_contents/devin-p1/1.bin";
const OUTPUT = Array.from({ length: 300 }, (_, i) => `built step ${i + 1}`).join("\n");

let n = 0;
const ev = (update: Json, at: string, meta: Json = {}): Json => ({
  update: {
    ...update,
    _meta: { "cognition.ai/eventId": `event-${++n}`, "cognition.ai/timestamp": at, ...meta },
  },
});

const SESSIONS: Record<string, { creator: string; sort: string; updates: Json[] }> = {
  "devin-p1": {
    creator: "user-1",
    sort: "2026-11-14T10:00:30Z",
    updates: [
      ev(
        {
          sessionUpdate: "user_message_chunk",
          messageId: "u1",
          content: { type: "text", text: "Build the project and report." },
        },
        "2026-11-14T10:00:00Z",
        { "cognition.ai/sender": { id: "user-1", email: "pat@example.com" } },
      ),
      ev(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          title: "make",
          kind: "execute",
          status: "in_progress",
        },
        "2026-11-14T10:00:10Z",
        { "cognition.ai/command": "make all", "cognition.ai/cwd": "/home/ubuntu/repo" },
      ),
      ev(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          content: [
            {
              type: "content",
              content: { type: "resource_link", _meta: { "cognition.ai/contentsKey": KEY } },
            },
          ],
        },
        "2026-11-14T10:00:11Z",
      ),
      ev(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          status: "completed",
          rawOutput: OUTPUT.slice(0, 1000),
        },
        "2026-11-14T10:00:12Z",
        { "cognition.ai/exitCode": "0" },
      ),
      ev(
        {
          sessionUpdate: "agent_message",
          messageId: "a1",
          content: [
            { type: "text", text: "The build passed; a child session will count the steps." },
          ],
        },
        "2026-11-14T10:00:20Z",
      ),
    ],
  },
  "devin-c1": {
    creator: "user-1",
    sort: "2026-11-14T10:00:40Z",
    updates: [
      ev(
        {
          sessionUpdate: "user_message_chunk",
          messageId: "u2",
          content: { type: "text", text: "Count the build steps in the attached log." },
        },
        "2026-11-14T10:00:25Z",
        { "cognition.ai/sender": { id: "devin-bot", devinSessionId: "p1", origin: "api" } },
      ),
      ev(
        {
          sessionUpdate: "agent_message",
          messageId: "a2",
          content: [{ type: "text", text: "There are 300 build steps." }],
        },
        "2026-11-14T10:00:35Z",
      ),
    ],
  },
  "devin-other": {
    creator: "user-2",
    sort: "2026-11-14T10:00:50Z",
    updates: [],
  },
};

let server: ReturnType<typeof Bun.serve>;
let booted: Awaited<ReturnType<typeof bootInstance>>;
let tokens: (string | null)[];
let replays: string[];

beforeEach(async () => {
  tokens = [];
  replays = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      const url = new URL(request.url);
      tokens.push(request.headers.get("authorization"));
      if (url.pathname === "/acp/live") {
        return srv.upgrade(request, { data: undefined })
          ? undefined
          : new Response("no upgrade", { status: 400 });
      }
      if (url.pathname === "/v3/self") {
        return Response.json({
          principal_type: "pat_user",
          user_id: "user-1",
          user_name: "Pat Example",
        });
      }
      if (url.pathname === `/files/${KEY}`) return new Response(OUTPUT);
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, data) {
        const req = JSON.parse(String(data)) as { id: number; method: string; params: Json };
        const send = (msg: Json): void => {
          ws.send(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        };
        if (req.method === "initialize")
          return send({ id: req.id, result: { protocolVersion: 2 } });
        if (req.method === "session/list") {
          return send({
            id: req.id,
            result: {
              nextCursor: null,
              sessions: Object.entries(SESSIONS).map(([id, s]) => ({
                sessionId: id,
                updatedAt: s.sort,
                _meta: {
                  "cognition.ai/sortUpdatedAt": s.sort,
                  "cognition.ai/creatorUserId": s.creator,
                  "cognition.ai/orgId": "org-1",
                  "cognition.ai/statusEnum": "blocked",
                  "cognition.ai/creationRepos": [],
                },
              })),
            },
          });
        }
        if (req.method === "session/resume") {
          const id = String(req.params.sessionId);
          replays.push(id);
          for (const params of SESSIONS[id]?.updates ?? [])
            send({ method: "session/update", params: { sessionId: id, ...params } });
          return send({
            id: req.id,
            result: {
              configOptions: [{ configId: "devin_version", currentValue: "devin-2-5" }],
              _meta: {},
            },
          });
        }
        if (req.method === "_cognition.ai/resource/load") {
          const keys = req.params.s3_key_list as string[];
          return send({
            id: req.id,
            result: {
              urls_list: keys.map((k) => `http://127.0.0.1:${server.port}/files/${k}`),
              headers_list: [],
            },
          });
        }
        send({ id: req.id, error: { code: -32601, message: "not supported" } });
      },
    },
  });
  booted = await bootInstance(
    [
      "[[sources]]",
      `id = "${SOURCE}"`,
      'type = "devin-cloud"',
      'token = "cog_test_token"',
      'org_id = "org-1"',
      `api_url = "http://127.0.0.1:${server.port}"`,
      'lookback = "30d"',
      // The replays are short conversations: the default filter (X4.10) would drop them.
      "filter = { min_chars = 20 }",
    ].join("\n"),
    { connectors: connectorsOf(INTEGRATIONS), now: () => new Date("2026-11-14T11:00:00Z") },
  );
});

afterEach(async () => {
  server.stop(true);
  await booted.cleanup();
});

async function stored(session: string) {
  const archive = archiveId(OWNER, "devin", session);
  const meta = await readMetadata(booted.store as never, OWNER, archive);
  const trace = meta?.head
    ? await getTrace(booted.store as never, OWNER, archive, meta.head as string)
    : undefined;
  return { meta, records: (trace?.records ?? []) as unknown as Json[] };
}

describe("a devin-cloud source", () => {
  it("stores the member's sessions, the full output, and a child under its parent", async () => {
    const run = await booted.instance.sources.run(SOURCE);
    expect(run).toMatchObject({ outcome: "ok", outcomes: { stored: 2 } });
    expect(replays.sort()).toEqual(["devin-c1", "devin-p1"]);
    expect(tokens.every((t) => t === "Bearer cog_test_token" || t === null)).toBe(true);

    const parent = await stored("devin-p1");
    const tool = parent.records.find((r) => r.role === "tool");
    expect(String(tool?.content)).toContain("built step 300");
    expect(tool?.size).toEqual({ chars: OUTPUT.length });
    expect(parent.meta).toMatchObject({
      agent_version: "devin-2-5",
      claims: { email: "pat@example.com", name: "Pat Example", account_ids: { devin: "user-1" } },
    });

    const child = await stored("devin-c1");
    expect(child.meta?.parent_session_id).toBe("devin-p1");
    expect((await stored("devin-other")).meta).toBeNull();
  });

  it("stores nothing more when nothing changed", async () => {
    await booted.instance.sources.run(SOURCE);
    const again = await booted.instance.sources.run(SOURCE);
    expect(again).toMatchObject({ outcome: "ok", submitted: 0 });
    expect(replays).toHaveLength(2);
  });
});
