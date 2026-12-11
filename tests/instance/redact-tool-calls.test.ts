/** The server's `[capture] redact_tool_calls`, through the real instance: the Cursor Cloud poller
 * (against a fake Cloud Agents API: nothing leaves the machine) stores a listed agent's runs with
 * every tool call's input and output redacted, matching any of the agent's repositories, before
 * anything is stored or indexed. An agent elsewhere is stored as it came. */

import { connectorsOf } from "@seshi/kit";
import { getTrace, uploadEnvelope } from "@seshi/pipeline";
import { archiveId, readMetadata } from "@seshi/store";
import { INTEGRATIONS } from "seshi/integrations";
import { afterEach, describe, expect, it } from "vitest";
import { bootInstance } from "../tooling/instance";
import { transcript } from "../tooling/testdata";

let booted: Awaited<ReturnType<typeof bootInstance>> | undefined;
afterEach(async () => {
  await booted?.cleanup();
  booted = undefined;
});

const now = Date.now();
const at = (ms: number) => new Date(ms).toISOString();
const reply = `The env holds one key. ${"details ".repeat(400)}`;

/** One finished run that reads `.env` with the shell. */
function stream(): string {
  const events = [
    { event: "status", data: { runId: "run-1", status: "RUNNING" } },
    {
      id: `${now - 4000}-0`,
      event: "interaction_update",
      data: { type: "user-message-appended", userMessage: { text: "what is in the env file?" } },
    },
    {
      id: `${now - 3000}-0`,
      event: "tool_call",
      data: {
        callId: "call-1",
        name: "run_terminal_cmd",
        status: "completed",
        args: { command: "cat .env.production", timeout: 30 },
        result: { success: { stdout: "STRIPE_KEY=sk_live_from_the_tool\n", exitCode: 0 } },
      },
    },
    { id: `${now - 2000}-0`, event: "assistant", data: { text: reply } },
    { id: `${now - 1000}-0`, event: "result", data: { runId: "run-1", status: "FINISHED" } },
    { id: `${now - 1000}-0`, event: "done", data: {} },
  ];
  return events
    .map(
      (e) => `${e.id ? `id: ${e.id}\n` : ""}event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`,
    )
    .join("");
}

/** A fake Cloud Agents API with two agents: one whose second repository is listed, one not. */
async function api(input: string | URL | Request): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const parts = url.pathname.split("/").filter(Boolean); // v1 agents {id} runs {run} stream
  if (parts.length === 2) {
    return Response.json({
      items: [
        {
          id: "bc-listed",
          updatedAt: at(now - 60_000),
          // The envelope's `repo` is the first; the list names the second.
          repos: [
            { url: "https://github.com/acme/app" },
            { url: "git@github.com:Acme/Research.git" },
          ],
        },
        {
          id: "bc-other",
          updatedAt: at(now - 60_000),
          repos: [{ url: "https://github.com/acme/web" }],
        },
      ],
    });
  }
  if (parts[3] === "usage") return Response.json({ runs: [] });
  if (parts.length === 4) {
    return Response.json({
      items: [{ id: "run-1", status: "FINISHED", createdAt: at(now - 120_000) }],
    });
  }
  if (parts[5] === "stream") {
    return new Response(stream(), { headers: { "content-type": "text/event-stream" } });
  }
  return Response.json({ id: "run-1", status: "FINISHED", createdAt: at(now - 120_000) });
}

describe("[capture] redact_tool_calls on the server", () => {
  it("stores a listed Cursor Cloud agent's runs with tool calls redacted, another's as they came", async () => {
    booted = await bootInstance(
      `
[capture]
redact_tool_calls = ["acme/research"]

[[sources]]
id = "cursor-team"
type = "cursor-cloud"
api_key = "key-1"
api_url = "https://cursor.test"
usage = false
`,
      { connectors: connectorsOf(INTEGRATIONS), fetch: api as typeof fetch },
    );
    const report = await booted.instance.sources.run("cursor-team");
    expect(report).toMatchObject({ outcome: "ok", outcomes: { stored: 2 } });

    const owner = "svc:cursor-team";
    const stored = async (agent: string) => {
      const archive = archiveId(owner, "cursor-cloud-api", agent);
      const meta = await readMetadata(booted?.store as never, owner, archive);
      const trace = await getTrace(booted?.store as never, owner, archive, meta?.head as string);
      return { meta, records: trace?.records ?? [] };
    };

    const listed = await stored("bc-listed");
    const text = JSON.stringify(listed.records);
    expect(text).not.toContain("cat .env.production");
    expect(text).not.toContain("sk_live_from_the_tool");
    expect(listed.records).toContainEqual(
      expect.objectContaining({
        tool_calls: [
          expect.objectContaining({
            id: "call-1",
            name: "run_terminal_cmd",
            args: expect.any(String),
          }),
        ],
      }),
    );
    const call = listed.records.find((r) => "tool_calls" in r) as {
      tool_calls: { args: string }[];
    };
    expect(JSON.parse(call.tool_calls[0]?.args ?? "{}")).toEqual({
      command: "[redacted:tool-call]",
      timeout: 30,
    });
    // Reading a sensitive file is judged before the command is blanked: its result is withheld,
    // as it would be in any other repository.
    expect(listed.records).toContainEqual(
      expect.objectContaining({
        role: "tool",
        tool_call_id: "call-1",
        content: "[redacted:sensitive-file]",
        withheld: "sensitive-file",
      }),
    );
    // The conversation stays.
    expect(text).toContain("what is in the env file?");
    expect(text).toContain("The env holds one key.");
    expect(listed.meta?.redaction?.counts["tool-call"]).toBe(2);

    const other = JSON.stringify((await stored("bc-other")).records);
    expect(other).toContain("cat .env.production");
  });

  it("stores a raw Droid upload in a listed repo with Droid's own text redacted, whole and chunked", async () => {
    booted = await bootInstance(`[capture]\nredact_tool_calls = ["acme/calc"]\n`);
    // As a laptop that did not know the list yet sends it: unredacted, then a later chunk.
    const log = transcript("droid-session.droid.jsonl");
    const line = (id: string, seq: number, message: object) =>
      `${JSON.stringify({ type: "message", id, timestamp: "2026-12-08T20:40:00.000Z", message, seq })}\n`;
    const more =
      line("r2", 40, {
        role: "user",
        content: [{ type: "text", text: "Background task completed.\noutput: KEY=sk_live_report" }],
        visibility: "llm_only",
      }) +
      line("", 42, {
        role: "assistant",
        systemNotice: true,
        content: [
          { type: "thinking", thinking: "DIAGNOSTIC-REASON" },
          { type: "text", text: "DIAGNOSTIC-TEXT" },
        ],
      }) +
      line("a2", 41, {
        role: "assistant",
        content: [{ type: "text", text: "The second explorer is done." }],
        modelId: "claude-opus-5-5",
      });
    const send = (text: string, offset: number) =>
      booted?.instance.pipeline.submit({
        ...uploadEnvelope(
          {
            owner: "alice",
            format: "droid",
            session_id: "s1",
            transcript: text,
            encoding: "jsonl",
            offset,
          },
          { caller: { kind: "static", principal: "alice" }, owner_basis: "verified" },
        ),
        repo: "github.com/acme/calc",
      });
    const stored = async () => {
      const archive = archiveId("alice", "droid", "s1");
      const meta = await readMetadata(booted?.store as never, "alice", archive);
      const trace = await getTrace(booted?.store as never, "alice", archive, meta?.head as string);
      return JSON.stringify(trace?.records ?? []);
    };
    expect(await send(log, 0)).toMatchObject({ status: "stored" });
    let text = await stored();
    // The folder's state Droid reminded the model of, and the subagent's report.
    expect(text).not.toContain("% ls");
    expect(text).not.toContain("defines one function");
    expect(text).toContain("Use an explorer subagent to describe calc.py");
    expect(await send(more, Buffer.byteLength(log))).toMatchObject({ status: "stored" });
    text = await stored();
    expect(text).not.toContain("sk_live_report");
    expect(text).not.toContain("DIAGNOSTIC-");
    expect(text).toContain("The second explorer is done.");
  });

  it.each(["stored", "dropped", "repo learned after drop"])(
    "preserves a raw Droid subagent's lineage after a %s first upload",
    async (first) => {
      booted = await bootInstance(`[capture]\nredact_tool_calls = ["acme/calc"]\n`);
      // As an S3 source sends it: no parent in the upload.
      const answer = (n: number, text: string) =>
        `${JSON.stringify({ type: "message", id: `x${n}`, timestamp: "2026-12-08T20:40:00.000Z", message: { role: "assistant", content: [{ type: "text", text }], modelId: "claude-opus-5-5" }, seq: 40 + n })}\n`;
      // Long enough that what is left once redacted passes the session filter.
      const log =
        transcript("droid-subagent.droid.jsonl") +
        Array.from({ length: 30 }, (_, i) => answer(100 + i, `CHILD-ANSWER-1 part ${i}`)).join("");
      const send = (text: string, offset: number, listed = false) =>
        booted?.instance.pipeline.submit({
          ...uploadEnvelope(
            {
              owner: "alice",
              format: "droid",
              session_id: "sub1",
              transcript: text,
              encoding: "jsonl",
              offset,
            },
            { caller: { kind: "static", principal: "alice" }, owner_basis: "verified" },
          ),
          ...(listed ? { repo: "github.com/acme/calc" } : {}),
        });
      const stored = async () => {
        const archive = archiveId("alice", "droid", "sub1");
        const meta = await readMetadata(booted?.store as never, "alice", archive);
        const trace = meta?.head
          ? await getTrace(booted?.store as never, "alice", archive, meta.head)
          : undefined;
        return { meta, text: JSON.stringify(trace?.records ?? []) };
      };
      if (first !== "stored")
        booted.instance.pipeline.setReviewer({
          review: async () => ({
            action: "drop",
            reason: "review_drop",
            policy: "default",
            policy_hash: "f".repeat(64),
            decision_model: "test",
          }),
        });
      const lateRepo = first === "repo learned after drop";
      expect(await send(log, 0, !lateRepo)).toMatchObject({
        status: first === "stored" ? "stored" : "dropped",
      });
      let offset = Buffer.byteLength(log);
      if (lateRepo) {
        const chunk = answer(3, "first chunk with repository scope");
        expect(await send(chunk, offset, true)).toMatchObject({ status: "dropped" });
        offset += Buffer.byteLength(chunk);
      }
      booted.instance.pipeline.setReviewer(undefined);
      let now = await stored();
      expect(now.meta?.parent_session_id).toBe("601ab5bf-c2ff-4805-8f1d-a33c1b66bc28");
      expect(now.text).not.toContain("CHILD-ANSWER-1");
      // A later chunk has no first line: the parent stored with the first is used.
      expect(await send(answer(2, "CHILD-ANSWER-2 done."), offset)).toMatchObject({
        status: "stored",
      });
      now = await stored();
      expect(now.meta?.parent_session_id).toBe("601ab5bf-c2ff-4805-8f1d-a33c1b66bc28");
      expect(now.text).not.toContain("CHILD-ANSWER-2");
    },
  );
});
