/** An OTLP `ExportLogsServiceRequest` in its JSON mapping → spans grouped by resource, so log
 * events take the same road as spans: grouped into sessions, normalized, stored, assembled.
 *
 * Each log record becomes a span with no duration: named by its event name (`eventName`, else
 * a string body, else the `event.name` attribute), with the record's attributes, at the record's
 * time. A record joined to a trace (`traceId`, `spanId`) keeps that trace and becomes a child of
 * that span; one that is not gets a trace id derived from its resource, so one process's records
 * share one. Its own span id is derived from what it holds, so a record sent twice (exporters
 * retry) is the same span and kept once. A body that is not the event name is kept as the
 * `log.body` attribute. A record with no time is rejected, not stored. The protobuf decoder
 * (`@seshi/api`) produces the same JSON. */

import { createHash } from "node:crypto";
import type { ReceivedSpan, SpanAttribute } from "@seshi/model";
import { plainValue } from "./attributes";
import { hexId, nanosString, readAttributes, readValue, type SpanGroup } from "./request";

export interface ReadLogs {
  groups: SpanGroup[];
  /** Records that could not be read (no time). */
  rejected: number;
  reason?: string;
}

/** The attribute a log record's body is kept under when it is not the record's name. */
export const LOG_BODY = "log.body";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function field(value: Json, camel: string): unknown {
  if (camel in value) return value[camel];
  const snake = camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return value[snake];
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const digest = (text: string, hexChars: number) =>
  createHash("sha256").update(text).digest("hex").slice(0, hexChars);

function scopeOf(raw: unknown): { name?: string; version?: string } | undefined {
  if (!isObject(raw)) return undefined;
  const out: { name?: string; version?: string } = {};
  if (typeof raw.name === "string" && raw.name !== "") out.name = raw.name;
  if (typeof raw.version === "string" && raw.version !== "") out.version = raw.version;
  return out.name || out.version ? out : undefined;
}

export function readLogRecord(
  raw: unknown,
  context: { resourceTrace: string; scope?: { name?: string; version?: string } },
): ReceivedSpan | string {
  if (!isObject(raw)) return "a log record is not an object";
  const time =
    nanosString(field(raw, "timeUnixNano")) ?? nanosString(field(raw, "observedTimeUnixNano"));
  if (!time) return "a log record has no timeUnixNano";
  const attributes: SpanAttribute[] = readAttributes(raw.attributes);
  const body = readValue(field(raw, "body"));
  const bodyText = body && "stringValue" in body ? body.stringValue : undefined;
  const eventName = field(raw, "eventName");
  const named = attributes.find((a) => a.key === "event.name")?.value;
  const name =
    (typeof eventName === "string" && eventName !== "" ? eventName : undefined) ??
    (bodyText !== undefined && bodyText !== "" && !/\s/.test(bodyText) ? bodyText : undefined) ??
    (named && "stringValue" in named ? named.stringValue : "");
  if (body !== undefined && bodyText !== name) attributes.push({ key: LOG_BODY, value: body });
  const traceId = hexId(field(raw, "traceId"), 16) ?? context.resourceTrace;
  const parent = hexId(field(raw, "spanId"), 8);
  const severity = field(raw, "severityText");
  const identity = JSON.stringify([
    traceId,
    parent ?? "",
    name,
    time,
    attributes.map((a) => [a.key, plainValue(a.value)]),
  ]);
  const span: ReceivedSpan = {
    traceId,
    spanId: digest(identity, 16),
    name,
    startTimeUnixNano: time,
    endTimeUnixNano: time,
  };
  if (parent) span.parentSpanId = parent;
  if (attributes.length > 0) span.attributes = attributes;
  const level = field(raw, "severityNumber");
  // SEVERITY_NUMBER_ERROR is 17 to 20, FATAL 21 to 24.
  const levelNumber =
    typeof level === "number"
      ? level
      : typeof level === "string" && /^\d+$/.test(level)
        ? Number(level)
        : typeof level === "string" && /^SEVERITY_NUMBER_(ERROR|FATAL)/.test(level)
          ? 17
          : 0;
  if ((typeof severity === "string" && /^(ERROR|FATAL)/i.test(severity)) || levelNumber >= 17) {
    span.status = { code: 2 };
  }
  if (context.scope) span.scope = context.scope;
  return span;
}

export function readLogsExportRequest(value: unknown): ReadLogs {
  if (!isObject(value)) throw new Error("an ExportLogsServiceRequest is a JSON object");
  const groups: SpanGroup[] = [];
  let rejected = 0;
  let reason: string | undefined;
  for (const rl of list(field(value, "resourceLogs")).filter(isObject)) {
    const resource = isObject(rl.resource) ? readAttributes(rl.resource.attributes) : [];
    const resourceTrace = digest(
      `log-resource\n${JSON.stringify(resource.map((a) => [a.key, plainValue(a.value)]))}`,
      32,
    );
    const spans: ReceivedSpan[] = [];
    const scopes = [
      ...list(field(rl, "scopeLogs")),
      // OTLP before 0.19 named them instrumentationLibraryLogs.
      ...list(field(rl, "instrumentationLibraryLogs")),
    ].filter(isObject);
    for (const sl of scopes) {
      const scope = scopeOf(sl.scope ?? field(sl, "instrumentationLibrary"));
      for (const raw of list(field(sl, "logRecords"))) {
        const span = readLogRecord(raw, { resourceTrace, ...(scope ? { scope } : {}) });
        if (typeof span === "string") {
          rejected++;
          reason ??= span;
        } else {
          spans.push(span);
        }
      }
    }
    if (spans.length > 0) groups.push({ resource, spans });
  }
  return { groups, rejected, ...(reason ? { reason } : {}) };
}
