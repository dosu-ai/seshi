/** Devin CLI's OpenTelemetry events through `POST /otlp/v1/logs` with its content switches off
 * (`integrations/devin/testdata/otel/README.md`): each batch is taken, and a session that never
 * carried content is dropped once quiet (F4.5). */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "@seshi/api";
import type { Instance } from "@seshi/instance";
import { archiveId, listSpans, readHealth, readMetadata } from "@seshi/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootInstance } from "../tooling/instance";
import { ROOT } from "../tooling/testdata";

const FIXTURES = join(ROOT, "integrations", "devin", "testdata", "otel");
// biome-ignore lint/suspicious/noExplicitAny: fixtures are OTLP JSON, walked by path
const fixture = (name: string): any =>
  JSON.parse(readFileSync(join(FIXTURES, `${name}.otlp-logs.json`), "utf8"));

const SESSION = "user-0a1b2c3d4e5f60718293a4b5c6d7e8f9:calm-meadow";
const OWNER = "svc:devin";
const ARCHIVE = archiveId(OWNER, "otlp-genai", SESSION);

let booted: Awaited<ReturnType<typeof bootInstance>>;
let instance: Instance;
let app: ReturnType<typeof createApp>;
let clock: Date;
let exporter: string;

beforeEach(async () => {
  clock = new Date("2026-01-15T10:41:00Z");
  booted = await bootInstance(
    '[[sources]]\nid = "devin"\ntype = "otlp"\nquiet_period = "10m"\nfilter = { min_chars = 1 }',
    { now: () => clock, roles: ["api", "worker"] },
  );
  instance = booted.instance;
  app = createApp(instance);
  const admin = (await instance.auth.initAdmin({ owner: "ops" })).admin?.token as string;
  const response = await app.fetch(
    new Request("http://seshi.test/v1/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "service", service: "devin", scopes: ["sessions:write"] }),
    }),
  );
  expect(response.status).toBe(201);
  exporter = ((await response.json()) as { token: string }).token;
});
afterEach(() => booted.cleanup());

const send = (request: unknown) =>
  app.fetch(
    new Request("http://seshi.test/otlp/v1/logs", {
      method: "POST",
      headers: { authorization: `Bearer ${exporter}`, "content-type": "application/json" },
      body: JSON.stringify(request),
    }),
  );

interface LogRecord {
  attributes: { key: string; value: { stringValue?: string } }[];
}
const eventOf = (r: LogRecord) =>
  r.attributes.find((a) => a.key === "event.name")?.value.stringValue ?? "";

/** The content-off export's records of these events alone. Their text is gone whichever of
 * Devin's two switches left it out. */
function batchOf(events: ReadonlySet<string>) {
  const all = fixture("content-off");
  let kept = 0;
  for (const resource of all.resourceLogs)
    for (const scope of resource.scopeLogs) {
      scope.logRecords = scope.logRecords.filter((r: LogRecord) => events.has(eventOf(r)));
      kept += scope.logRecords.length;
    }
  return { request: all, kept };
}

describe("Devin CLI's events with content logging off", () => {
  it("takes a batch of tool events only: disable_tool_logging alone still sends prompts", async () => {
    const { request, kept } = batchOf(new Set(["api_request", "tool_decision", "tool_result"]));
    expect(kept).toBe(7);
    const response = await send(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(kept);
  });

  it("takes a prompt without its text: disable_user_prompt_logging alone still sends tool output", async () => {
    const { request, kept } = batchOf(new Set(["session_start", "user_prompt"]));
    expect(kept).toBe(2);
    const response = await send(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(kept);
  });

  it("with both switches off, takes each batch and drops the session once quiet", async () => {
    const response = await send(fixture("content-off"));
    expect(await response.json()).toEqual({});
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(12);
    clock = new Date(clock.getTime() + 11 * 60_000);
    const record = await instance.jobs.runNow("assembler");
    expect(record.last_error).toBeUndefined();
    expect(record.last_summary).toMatchObject({ published: 0, empty: 1 });
    expect(await listSpans(booted.store, OWNER, ARCHIVE)).toHaveLength(0);
    expect(await readMetadata(booted.store, OWNER, ARCHIVE)).toBeFalsy();
    await instance.health.flush();
    const health = await readHealth(booted.store, "devin");
    expect(health.map((d) => d.counts.rejected)).toEqual([1]);
  });
});
