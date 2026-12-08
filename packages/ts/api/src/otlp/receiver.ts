import { createHash } from "node:crypto";
import { type Principal, pickClaims, requireScope, serviceSourceId } from "@seshi/auth";
import {
  OTLP_GENAI,
  type ReadSpans,
  readExportRequest,
  readLogsExportRequest,
  type SpanGroup,
} from "@seshi/formats";
import type { Instance } from "@seshi/instance";
import {
  type Claims,
  ENVELOPE_SCHEMA,
  type Envelope,
  Forbidden,
  type ReceivedSpan,
  SessionRejected,
  StoreError,
  Unauthorized,
} from "@seshi/model";
import { IngestBusy, type IngestTicket } from "../admission";
import { type OtlpBodyCaps, readOtlpBody } from "./body";
import {
  decodeExportRequest,
  decodeLogsExportRequest,
  encodeExportResponse,
  encodeStatus,
} from "./protobuf";

export const METADATA_ONLY_MESSAGE =
  "seshi stores conversations, and nothing in this batch carries prompt or response content: set this destination's content mode to Full content, or for Claude Code set OTEL_LOG_USER_PROMPTS=1 (nothing was stored)";

/** The OTLP signals the receiver answers: traces and logs are read into sessions; metrics are
 * acknowledged and dropped (counters say nothing a session holds that events do not). */
export type OtlpSignal = "traces" | "logs" | "metrics";

interface SignalShape {
  /** The request message, for errors. */
  message: string;
  /** `partialSuccess`'s count field in the JSON mapping. */
  rejectedKey: string;
  read?(body: Uint8Array, encoding: Encoding): ReadSpans;
}

const parseJson = (body: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(body));

const SIGNALS: Record<OtlpSignal, SignalShape> = {
  traces: {
    message: "ExportTraceServiceRequest",
    rejectedKey: "rejectedSpans",
    read: (body, encoding) =>
      readExportRequest(encoding === "protobuf" ? decodeExportRequest(body) : parseJson(body)),
  },
  logs: {
    message: "ExportLogsServiceRequest",
    rejectedKey: "rejectedLogRecords",
    read: (body, encoding) =>
      readLogsExportRequest(
        encoding === "protobuf" ? decodeLogsExportRequest(body) : parseJson(body),
      ),
  },
  metrics: { message: "ExportMetricsServiceRequest", rejectedKey: "rejectedDataPoints" },
};

const GRPC = {
  INVALID_ARGUMENT: 3,
  PERMISSION_DENIED: 7,
  UNAUTHENTICATED: 16,
  UNAVAILABLE: 14,
  INTERNAL: 13,
};

type Encoding = "protobuf" | "json";

export interface ReceiverDeps {
  bearer(request: Request): string | undefined;
  caps: OtlpBodyCaps;
  /** A hold on the ingest gate for an authorized request, or undefined when the gate is full
   * (`429` with `Retry-After`). Always let in when absent. */
  admit?(request: Request): IngestTicket | undefined;
  /** The `Retry-After` of a request the gate refused, in seconds; picked per refusal. */
  retryAfterS?: () => number;
}

/** The encoding a `Content-Type` names, or null for one OTLP/HTTP does not define. */
export function encodingOf(contentType: string | null): Encoding | null {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase();
  if (type === "application/x-protobuf" || type === "application/protobuf") return "protobuf";
  if (type === "application/json") return "json";
  return null;
}

function respond(
  encoding: Encoding,
  status: number,
  body: Uint8Array | object,
  headers: Record<string, string> = {},
): Response {
  if (encoding === "protobuf") {
    return new Response(body as Uint8Array<ArrayBuffer>, {
      status,
      headers: { "content-type": "application/x-protobuf", ...headers },
    });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function failure(
  encoding: Encoding,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return respond(
    encoding,
    status,
    encoding === "protobuf" ? encodeStatus(code, message) : { code, message },
    headers,
  );
}

function success(
  encoding: Encoding,
  rejected: number,
  message: string | undefined,
  rejectedKey = "rejectedSpans",
): Response {
  const partial =
    rejected > 0 || message ? { rejected_spans: rejected, error_message: message } : undefined;
  if (encoding === "protobuf") return respond(encoding, 200, encodeExportResponse(partial));
  return respond(
    encoding,
    200,
    partial
      ? {
          partialSuccess: {
            [rejectedKey]: String(partial.rejected_spans),
            ...(partial.error_message ? { errorMessage: partial.error_message } : {}),
          },
        }
      : {},
  );
}

function batchKey(spans: readonly ReceivedSpan[]): string {
  const ids = spans.map((s) => `${s.traceId}-${s.spanId}`).sort();
  return `otlp:${createHash("sha256").update(ids.join("\n")).digest("hex")}`;
}

function mergeClaims(into: Claims | undefined, more: Claims | undefined): Claims | undefined {
  if (!more) return into;
  return {
    ...into,
    ...more,
    ...(into?.account_ids || more.account_ids
      ? { account_ids: { ...into?.account_ids, ...more.account_ids } }
      : {}),
  };
}

interface SessionBatch {
  session_key: string;
  resource: SpanGroup["resource"];
  spans: ReceivedSpan[];
}

export function otlpTraces(instance: Instance, deps: ReceiverDeps) {
  return otlpReceiver(instance, deps, "traces");
}

/** `POST /otlp/v1/<signal>`: the same credential, source and body rules for each signal. */
export function otlpReceiver(instance: Instance, deps: ReceiverDeps, signal: OtlpSignal) {
  const shape = SIGNALS[signal];
  const done = (encoding: Encoding, rejected: number, message: string | undefined) =>
    success(encoding, rejected, message, shape.rejectedKey);
  return async (request: Request): Promise<Response> => {
    const accept = encodingOf(request.headers.get("content-type"));
    const encoding: Encoding = accept ?? "json";
    let principal: Principal;
    try {
      principal = await instance.auth.authenticate(deps.bearer(request), undefined);
      requireScope(principal, "sessions:write");
    } catch (err) {
      if (err instanceof Unauthorized)
        return failure(encoding, 401, GRPC.UNAUTHENTICATED, err.message);
      if (err instanceof Forbidden)
        return failure(encoding, 403, GRPC.PERMISSION_DENIED, err.message);
      throw err;
    }
    const sourceId = principal.kind === "service" ? serviceSourceId(principal.owner) : undefined;
    let source = sourceId ? instance.source(sourceId) : undefined;
    const lastSync = instance.runtime?.lastSync?.getTime() ?? 0;
    if (sourceId && !source && instance.runtime && instance.now().getTime() - lastSync > 1_000) {
      // A source the admin API just stored may not have reached this instance yet; read the
      // bucket again, at most once a second, so a token for a deleted source is not a sync
      // per request.
      await instance.refreshConfig().catch(() => undefined);
      source = instance.source(sourceId);
    }
    if (!sourceId || !source || source.type !== "otlp") {
      return failure(
        encoding,
        403,
        GRPC.PERMISSION_DENIED,
        sourceId
          ? `source ${sourceId} is not an otlp source in [[sources]]`
          : "an OTLP destination sends with a service token for its otlp source (POST /v1/tokens, kind service)",
      );
    }
    if (!source.enabled) {
      return failure(encoding, 403, GRPC.PERMISSION_DENIED, `source ${sourceId} is disabled`);
    }
    if (accept === null) {
      return failure(
        encoding,
        415,
        GRPC.INVALID_ARGUMENT,
        "Content-Type must be application/x-protobuf or application/json",
      );
    }
    // Metrics are acknowledged unread, so an exporter sending every signal to one endpoint
    // (Claude Code's OTEL_EXPORTER_OTLP_ENDPOINT) does not retry them or log failures.
    if (!shape.read) return done(accept, 0, undefined);
    // Before the body is read: a refused exporter retries after Retry-After (OTLP/HTTP's 429).
    const ticket = deps.admit ? deps.admit(request) : undefined;
    if (deps.admit && !ticket) return busy(encoding);
    try {
      return await receive(request, encoding, principal, sourceId, ticket);
    } finally {
      ticket?.leave();
    }
  };

  function busy(encoding: Encoding): Response {
    const after = deps.retryAfterS?.() ?? 1;
    return failure(
      encoding,
      429,
      GRPC.UNAVAILABLE,
      `the server is taking in as many requests as [limits] allows; retry in ${after}s`,
      { "retry-after": String(after) },
    );
  }

  async function receive(
    request: Request,
    encoding: Encoding,
    principal: Principal,
    sourceId: string,
    ticket: IngestTicket | undefined,
  ): Promise<Response> {
    let groups: SpanGroup[];
    let rejected: number;
    let reason: string | undefined;
    const read = shape.read as NonNullable<SignalShape["read"]>;
    try {
      const body = await readOtlpBody(request, deps.caps, ticket?.reach);
      ({ groups, rejected, reason } = read(body, encoding));
    } catch (err) {
      if (err instanceof IngestBusy) return busy(encoding);
      const http = err as { status?: unknown; code?: unknown; message?: string };
      if (typeof http.status === "number" && typeof http.code === "string") {
        return failure(encoding, http.status, GRPC.INVALID_ARGUMENT, http.message ?? http.code);
      }
      if (err instanceof Error) {
        return failure(
          encoding,
          400,
          GRPC.INVALID_ARGUMENT,
          `not an ${shape.message}: ${err.message}`,
        );
      }
      throw err;
    }

    const adapter = instance.formats.get(OTLP_GENAI)?.spans;
    if (!adapter) {
      return failure(encoding, 503, GRPC.UNAVAILABLE, `this binary has no ${OTLP_GENAI} format`);
    }
    const total = groups.reduce((n, g) => n + g.spans.length, 0);
    if (total === 0) return done(encoding, rejected, reason);

    const any = (test: (span: ReceivedSpan, resource: SpanGroup["resource"]) => boolean) =>
      groups.some((g) => g.spans.some((s) => test(s, g.resource)));
    // A batch with no content is from a metadata-only sender (F4.5), unless its producer puts
    // content on a few spans only and none of them says it was withheld.
    const metadataOnly =
      !any((s, r) => adapter.hasContent(s, r)) &&
      (any((s, r) => adapter.withheld?.(s, r) === true) ||
        !any((s, r) => adapter.sparse?.(s, r) === true));
    if (metadataOnly) {
      instance.pipeline.health.count(sourceId, "rejected");
      return done(encoding, rejected + total, METADATA_ONLY_MESSAGE);
    }

    const batches = new Map<string, SessionBatch>();
    groups.forEach((group, g) => {
      for (const span of group.spans) {
        const key = adapter.sessionKey(span, group.resource);
        const id = `${g}\n${key}`;
        const batch = batches.get(id) ?? { session_key: key, resource: group.resource, spans: [] };
        batch.spans.push(span);
        batches.set(id, batch);
      }
    });

    const now = instance.now().toISOString();
    let message = reason;
    try {
      for (const batch of batches.values()) {
        let claims: Claims | undefined;
        for (const span of batch.spans)
          claims = mergeClaims(claims, adapter.claims?.(span, batch.resource));
        const picked = pickClaims(claims);
        const envelope: Envelope = {
          schema: ENVELOPE_SCHEMA,
          source: "otlp",
          source_id: sourceId,
          format: OTLP_GENAI,
          session_key: batch.session_key,
          payload: {
            kind: "spans",
            spans: batch.spans as unknown as Record<string, unknown>[],
            ...(batch.resource.length > 0
              ? { resource: batch.resource as unknown as Record<string, unknown>[] }
              : {}),
          },
          caller: {
            kind: "service",
            principal: principal.owner,
            credential_id: principal.credential_id,
          },
          owner: principal.owner,
          owner_basis: "service",
          idempotency_key: batchKey(batch.spans),
          received_at: now,
          ...(picked ? { claims: picked } : {}),
          ...(principal.visibility ? { visibility: principal.visibility } : {}),
        };
        try {
          const result = await instance.pipeline.submit(envelope, { onFailure: "throw" });
          if (result.status === "accepted" && result.rejected) {
            rejected += result.rejected;
            message ??=
              "some spans could not be read (no start time, or ids that are not OTLP hex)";
          }
        } catch (err) {
          if (err instanceof SessionRejected) {
            rejected += batch.spans.length;
            message ??= err.message;
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      if (err instanceof StoreError)
        return failure(encoding, 503, GRPC.UNAVAILABLE, `storage failed: ${err.message}`);
      if (err instanceof Forbidden)
        return failure(encoding, 403, GRPC.PERMISSION_DENIED, err.message);
      const text = err instanceof Error ? err.message : String(err);
      console.error(`[seshi] POST /otlp/v1/${signal}: ${text}`);
      return failure(encoding, 500, GRPC.INTERNAL, "internal error");
    }
    return done(encoding, rejected, rejected > 0 ? message : undefined);
  }
}
