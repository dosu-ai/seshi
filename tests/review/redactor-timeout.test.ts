/** A redactor that never answers, through the whole server path (the HTTP API over a real
 * Instance, its reviewer and a folder store), with the policy's defaults: 4 calls (`retries` 3)
 * and `on_failure = "drop"`. Pins what the `adx-seshi` warning "the redactor model failed after 4
 * call(s) (timeout); on_failure = drop" means for the envelope: it is dropped, not stored, and
 * neither a resend nor a rebuild brings it back. */

import { createApp } from "@seshi/api";
import { lineLogger } from "@seshi/instance";
import { type FakeServer, fakeProviderServer } from "@seshi/review/testing";
import { listRecords } from "@seshi/store";
import { afterEach, describe, expect, it } from "vitest";
import { bootInstance } from "../tooling/instance";

const TOKEN = "alice-token-0123456789";
const SECRET = "Tangerine-Ladder-1987";
const ts = "2026-12-11T10:00:00Z";
const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
const TRANSCRIPT =
  line({ role: "meta", source: "trajectory", cwd: "/repo/app" }) +
  line({ role: "user", content: `deploy staging; the ops password is ${SECRET}`, timestamp: ts }) +
  line({ role: "assistant", content: "deployed", timestamp: ts });

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Decision answers `redact` at once; the redactor's calls hang until the server gives up. */
function provider(redactor: "hang" | "answer"): FakeServer {
  const s = fakeProviderServer({
    reply: async (_request, schema) => {
      if (schema === "decision") return { answer: { label: "redact" } };
      if (redactor === "hang") await Bun.sleep(30_000);
      return { answer: { findings: [] } };
    },
  });
  cleanups.push(() => s.close());
  return s;
}

async function server(s: FakeServer, extra = "") {
  const warnings: string[] = [];
  const booted = await bootInstance(
    `[filter]\nenabled = false\n[auth.tokens]\nalice = "${TOKEN}"\n[[review.policies]]\nid = "default"\n${extra}decision = { api_key = "sk-test", base_url = "${s.url}" }\nredactor = { timeout = "1s" }\n`,
    {
      log: lineLogger(
        () => {},
        (l) => warnings.push(l),
      ),
    },
  );
  cleanups.push(() => booted.cleanup());
  const app = createApp(booted.instance);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.fetch(
      new Request(`http://seshi.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await response.text();
    // biome-ignore lint/suspicious/noExplicitAny: a test reads whatever the route answered
    return { status: response.status, body: (text ? JSON.parse(text) : null) as any };
  };
  const upload = (extraBody: Record<string, unknown> = {}) =>
    call("POST", "/v1/sessions", {
      format: "trajectory",
      session_id: "s1",
      transcript: TRANSCRIPT,
      offset: 0,
      ...extraBody,
    });
  return { ...booted, call, upload, warnings };
}

const redactorCalls = (s: FakeServer) =>
  s.requests.filter((r) => JSON.stringify(r.body).includes('"findings"')).length;

describe("a redactor that times out on every call (on_failure = drop)", () => {
  it("drops the envelope: the warning, 4 redactor calls, a 200 'dropped' answer, nothing stored", async () => {
    const s = provider("hang");
    const { upload, call, store, warnings } = await server(s);

    const answer = await upload();
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ status: "dropped", records_total: 3 });
    expect(warnings).toEqual([
      "seshi: warning: review policy 'default': the redactor model failed after 4 call(s) (timeout); on_failure = drop",
    ]);
    expect(s.requests).toHaveLength(5);
    expect(redactorCalls(s)).toBe(4);

    // The session is not stored: not listed, not served.
    expect((await call("GET", "/v1/sessions")).body.sessions).toEqual([]);
    expect((await call("GET", "/v1/sessions/trajectory/s1")).status).toBe(404);
    const { records } = await listRecords(store, "dropped", "upload");
    expect(records.map((r) => r.record)).toEqual([
      expect.objectContaining({
        reason: "review_failed",
        session_key: "s1",
        redactor_model: "anthropic/claude-haiku-5-5",
        failure: { step: "redactor", code: "timeout", attempts: 4 },
      }),
    ]);

    // Sending it again gets the recorded answer and is not reviewed again; a rebuild (what
    // `seshi capture resend` sends) leaves the dropped part out. Either way it stays lost.
    expect((await upload()).body).toEqual(answer.body);
    const rebuilt = await upload({ rebuild: true, idempotency_key: "rebuild-1@0" });
    expect(rebuilt.body).toMatchObject({ status: "unchanged" });
    expect(s.requests).toHaveLength(5);
    expect((await call("GET", "/v1/sessions")).body.sessions).toEqual([]);
  }, 30_000);

  it("stores the same envelope when the redactor answers (control)", async () => {
    const s = provider("answer");
    const { upload, call, warnings } = await server(s);
    const answer = await upload();
    expect(answer.status).toBe(201);
    expect(answer.body).toMatchObject({ status: "stored" });
    expect(warnings).toEqual([]);
    expect((await call("GET", "/v1/sessions")).body.sessions).toHaveLength(1);
  });

  it("stores it with regex redaction only when on_failure = skip", async () => {
    const s = provider("hang");
    const { upload, call, warnings } = await server(s, 'on_failure = "skip"\n');
    const answer = await upload();
    expect(answer.status).toBe(201);
    expect(answer.body).toMatchObject({ status: "stored" });
    expect(warnings).toEqual([
      "seshi: warning: review policy 'default': the redactor model failed after 4 call(s) (timeout); on_failure = skip",
    ]);
    // The redactor would have removed it; regex rules alone do not.
    const trace = await call("GET", "/v1/sessions/trajectory/s1/trace");
    expect(JSON.stringify(trace.body)).toContain(SECRET);
  }, 30_000);
});
