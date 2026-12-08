/** Claude Code's own OpenTelemetry export end to end: its events through
 * `POST /otlp/v1/logs` and its beta traces through `POST /otlp/v1/traces`, sent by one
 * exporter to one endpoint, into one session of the source's service account; its metrics
 * through `POST /otlp/v1/metrics`, acknowledged and dropped. The fixtures are hand-built from
 * Claude Code's monitoring reference (`integrations/claude-code/testdata/otel/README.md`). */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  createApp,
  encodeExportRequest,
  encodeLogsExportRequest,
  METADATA_ONLY_MESSAGE,
} from "@seshi/api";
import type { Instance } from "@seshi/instance";
import type { Trace } from "@seshi/model";
import { archiveId, listSpans, readHealth, readMetadata } from "@seshi/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootInstance } from "../tooling/instance";
import { ROOT } from "../tooling/testdata";

const FIXTURES = join(ROOT, "integrations", "claude-code", "testdata", "otel");
// biome-ignore lint/suspicious/noExplicitAny: fixtures are OTLP JSON, walked by path
const fixture = (name: string): any => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));

const SESSION = "3f6c2a1e-8b4d-4c2f-9a7e-5d1b0c9e8f7a";
const OWNER = "svc:claude-code";
const ARCHIVE = archiveId(OWNER, "otlp-genai", SESSION);

let booted: Awaited<ReturnType<typeof bootInstance>>;
let instance: Instance;
let app: ReturnType<typeof createApp>;
let clock: Date;
let admin: string;
let exporter: string;

beforeEach(async () => {
  clock = new Date("2026-11-01T10:03:00Z");
  booted = await bootInstance(
    // The fixture is one short turn: the session filter (X4.10) would drop it.
    '[[sources]]\nid = "claude-code"\ntype = "otlp"\nquiet_period = "10m"\nfilter = { min_chars = 50 }',
    { now: () => clock, roles: ["api", "worker"] },
  );
  instance = booted.instance;
  app = createApp(instance);
  admin = (await instance.auth.initAdmin({ owner: "ops" })).admin?.token as string;
  const response = await app.fetch(
    new Request("http://seshi.test/v1/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "service", service: "claude-code", scopes: ["sessions:write"] }),
    }),
  );
  expect(response.status).toBe(201);
  exporter = ((await response.json()) as { token: string }).token;
});
afterEach(() => booted.cleanup());

/** POST to `/otlp/v1/<signal>` as Claude Code's default `http/protobuf`, or JSON. */
async function send(
  signal: "traces" | "logs" | "metrics",
  request: unknown,
  encoding: "protobuf" | "json" = "protobuf",
): Promise<Response> {
  let body: Uint8Array;
  if (encoding === "json") body = new TextEncoder().encode(JSON.stringify(request));
  else if (signal === "logs")
    body = encodeLogsExportRequest(request as { resourceLogs: Record<string, unknown>[] });
  else if (signal === "traces")
    body = encodeExportRequest(request as { resourceSpans: Record<string, unknown>[] });
  else body = Uint8Array.from([0x0a, 0x00]); // an ExportMetricsServiceRequest with one empty ResourceMetrics
  return app.fetch(
    new Request(`http://seshi.test/otlp/v1/${signal}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${exporter}`,
        "content-type": encoding === "protobuf" ? "application/x-protobuf" : "application/json",
        "content-encoding": "gzip",
      },
      body: gzipSync(body) as Uint8Array<ArrayBuffer>,
    }),
  );
}

async function publish() {
  clock = new Date(clock.getTime() + 11 * 60_000);
  const record = await instance.jobs.runNow("assembler");
  expect(record.last_error).toBeUndefined();
  return record.last_summary ?? {};
}

async function trace(): Promise<Trace> {
  const response = await app.fetch(
    new Request(
      `http://seshi.test/v1/sessions/otlp-genai/${SESSION}/trace?owner=${encodeURIComponent(OWNER)}`,
      { headers: { authorization: `Bearer ${admin}` } },
    ),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Trace;
}

/** The prompt event, redacted, and the request events: a batch with no content of its own. */
function redactedPromptBatch() {
  const all = fixture("events.otlp-logs.json");
  const records = all.resourceLogs[0].scopeLogs[0].logRecords;
  // biome-ignore lint/suspicious/noExplicitAny: OTLP JSON
  const prompt = records.find((r: any) => r.body.stringValue === "claude_code.user_prompt");
  // biome-ignore lint/suspicious/noExplicitAny: OTLP JSON
  prompt.attributes = prompt.attributes.map((a: any) =>
    a.key === "prompt" ? { ...a, value: { stringValue: "<REDACTED>" } } : a,
  );
  all.resourceLogs[0].scopeLogs[0].logRecords = records.filter(
    // biome-ignore lint/suspicious/noExplicitAny: OTLP JSON
    (r: any) => r === prompt || r.body.stringValue === "claude_code.api_request",
  );
  return all;
}

const said = (t: Trace) =>
  t.records.slice(1).map((r) => [r.role, "content" in r ? r.content : null]);

describe("POST /otlp/v1/logs", () => {
  it("stores Claude Code's events and publishes the session, by its session.id", async () => {
    const response = await send("logs", fixture("events.otlp-logs.json"));
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array());
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(7);

    expect(await publish()).toMatchObject({ published: 1 });
    const metadata = await readMetadata(booted.store, OWNER, ARCHIVE);
    expect(metadata).toMatchObject({
      owner_basis: "service",
      provenance: { source: "otlp", source_id: "claude-code", format: "otlp-genai" },
      claims: { account_ids: { anthropic: "a1b2c3d4-0000-4000-8000-000000000002" } },
    });
    const stored = await trace();
    expect(said(stored)).toEqual([
      ["user", "Run the auth tests and fix whatever fails."],
      ["assistant", "I'll run the auth tests first."],
      ["assistant", null],
      ["tool", ""],
      ["assistant", "All 12 auth tests pass; there is nothing to fix."],
    ]);
    expect(stored.llm_calls?.map((c) => c.cost_usd)).toEqual([0.0123, 0.0101]);
  });

  it("keeps a record sent twice once (exporters retry)", async () => {
    expect((await send("logs", fixture("events.otlp-logs.json"))).status).toBe(200);
    expect((await send("logs", fixture("events.otlp-logs.json"), "json")).status).toBe(200);
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(7);
  });

  it("refuses events whose prompts and replies are redacted, saying how to export them (F4.5)", async () => {
    const response = await send("logs", fixture("events-redacted.otlp-logs.json"), "json");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      partialSuccess: { rejectedLogRecords: "7", errorMessage: METADATA_ONLY_MESSAGE },
    });
    expect(METADATA_ONLY_MESSAGE).toContain("OTEL_LOG_USER_PROMPTS=1");
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(0);
    await instance.health.flush();
    const health = await readHealth(booted.store, "claude-code");
    expect(health.map((d) => d.counts.rejected)).toEqual([1]);
  });

  it("takes a batch with no content of its own, the prompt having come earlier", async () => {
    const all = fixture("events.otlp-logs.json");
    const records = all.resourceLogs[0].scopeLogs[0].logRecords;
    const requests = records.filter(
      // biome-ignore lint/suspicious/noExplicitAny: OTLP JSON
      (r: any) => r.body.stringValue === "claude_code.api_request",
    );
    all.resourceLogs[0].scopeLogs[0].logRecords = requests;
    expect((await send("logs", all)).status).toBe(200);
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(2);
  });

  it("takes a batch whose prompt alone is redacted: replies may still be exported", async () => {
    const response = await send("logs", redactedPromptBatch(), "json");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(3);
  });

  it("drops a session that has carried no content by the time it goes quiet (default settings)", async () => {
    // Claude Code with no content flags: the prompt is redacted, and no reply or body is sent.
    expect((await send("logs", redactedPromptBatch(), "json")).status).toBe(200);
    expect(await publish()).toMatchObject({ published: 0, empty: 1 });
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(0);
    expect(await readMetadata(booted.store, OWNER, ARCHIVE)).toBeFalsy();
    await instance.health.flush();
    const health = await readHealth(booted.store, "claude-code");
    expect(health.map((d) => d.counts.rejected)).toEqual([1]);
  });

  it("publishes it when its content arrives before it goes quiet", async () => {
    expect((await send("logs", redactedPromptBatch(), "json")).status).toBe(200);
    expect((await send("logs", fixture("events.otlp-logs.json"))).status).toBe(200);
    expect(await publish()).toMatchObject({ published: 1, empty: 0 });
  });

  it("answers a body that is not an ExportLogsServiceRequest with 400", async () => {
    const response = await send("logs", "not a request", "json");
    expect(response.status).toBe(400);
    expect(((await response.json()) as { message: string }).message).toContain(
      "ExportLogsServiceRequest",
    );
  });
});

describe("Claude Code's traces and events together", () => {
  it("are one session that says each thing once", async () => {
    expect((await send("logs", fixture("events.otlp-logs.json"))).status).toBe(200);
    expect((await send("traces", fixture("traces.otlp.json"))).status).toBe(200);
    expect((await send("logs", fixture("response-bodies.otlp-logs.json"))).status).toBe(200);
    expect(await publish()).toMatchObject({ published: 1 });
    const stored = await trace();
    expect(said(stored).map(([role]) => role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(stored.records[3]).toMatchObject({
      role: "tool",
      tool_call_id: "toolu_01Bash",
      content: expect.stringContaining("12 pass"),
    });
    expect(stored.llm_calls?.map((c) => c.stop_reason)).toEqual(["tool_use", "end_turn"]);
  });
});

describe("POST /otlp/v1/metrics", () => {
  it("acknowledges Claude Code's metrics and stores nothing", async () => {
    const response = await send("metrics", undefined);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-protobuf");
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(0);
  });

  it("asks for the same credential as the other signals", async () => {
    const response = await app.fetch(
      new Request("http://seshi.test/otlp/v1/metrics", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(response.status).toBe(401);
  });
});
