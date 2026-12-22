import { gzipSync } from "node:zlib";
import {
  type AllChangesPage,
  type ChangesPage,
  type Fetch,
  Forbidden,
  type Identity,
  type IngestOptions,
  type ListSessionsOptions,
  OffsetMismatch,
  type ReadChangesOptions,
  type RebuildsStatus,
  type RenderFormat,
  type SearchRequest,
  type SearchResults,
  type Seshi,
  SessionConflict,
  type SessionEvents,
  type SessionEventsRequest,
  SessionExcluded,
  type SessionList,
  type SessionListRequest,
  type SessionMetadata,
  SessionRejected,
  type SessionsPage,
  type SqlRequest,
  type SqlResult,
  type SqlSchema,
  type StaleSessionsPage,
  type StoredTrace,
  StoreError,
  type StoreSessionResult,
  type Upload,
  VERSION,
  type Visibility,
} from "@seshi/model";
import type {
  AuthConfig,
  ConfigStatus,
  ExchangeRequest,
  ExchangeResult,
  JobsStatus,
  OwnersPage,
  RecordKind,
  RecordsPage,
  RedeemRequest,
  RedeemResult,
  ReloadReport,
  ReviewDecision,
  ReviewKeyView,
  RuntimeConfigStatus,
  SourceDetail,
  SourceStatus,
  TokenInfo,
  TokenKind,
  TokenRequest,
  WriteCondition,
} from "./types";

/** How a client reaches the server, with or without a credential. */
export interface TransportOptions {
  /** The server's base URL (`https://seshi.example.com`). */
  server: string;
  /** For tests and custom transports: defaults to the global `fetch`. */
  fetch?: Fetch;
  /** Per request; a large transcript can take the server a while to normalize and verify.
   * Default 120 s, the server's own idle timeout. 0 disables. */
  timeoutMs?: number;
  /** Sent as `User-Agent`, so a server's logs say which program called
   * (`dosu-cli/0.68.5`). Default `@dosu/seshi-client/<version>`; the seshi CLI sends
   * `seshi/<version>`. */
  userAgent?: string;
}

export interface HttpClientOptions extends TransportOptions {
  /** Sent as `Authorization: Bearer <token>`. Empty sends no `Authorization` header, for a
   * network whose egress proxy adds the credential itself (Claude Code's cloud environments). */
  token: string;
  /** With the org key (X5.12): the username to write as, sent as `X-Seshi-User`. The CLI
   * resolves it from SESHI_USER, the CLI config's `user`, git's user.email, then the OS user
   * name (X5.7). Other credentials name their owner themselves. */
  user?: string;
  /** Bodies past this many bytes are sent `Content-Encoding: gzip`. Default 8 KiB. */
  gzipFrom?: number;
  /** A `jsonl` upload whose transcript is at least this many bytes is sent as NDJSON (its fields
   * on a first line, then the transcript as it is) to a server that takes it, which then never
   * holds the transcript as JSON. Default 1 MiB; `Infinity` always sends JSON. */
  ndjsonFrom?: number;
}

/** The media type of an upload sent as NDJSON (`POST /v1/sessions`). */
export const NDJSON_UPLOAD = "application/x-ndjson";

/** The header a retraction carries its secret in (F9.7). */
export const RETRACT_HEADER = "x-seshi-retract";

/** Whose session a read or change is about: the caller's own when `owner` is omitted. A member
 * reads another owner's sessions as far as visibility allows (X5.10). */
export interface OwnerOption {
  owner?: string;
}

/** A response the server gave that is not one of the pipeline's own refusals: unauthorized, a
 * bad request, an internal error, a route that is not there. */
export class ServerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Where a refused `sql` statement went wrong (`sql_refused`): a 0-based offset into it. */
    readonly at?: number,
    /** How long the server asked to wait before trying again (`Retry-After`), in ms: on a 429
     * or 503, such as `ingest_busy` when it is taking in all the uploads it allows. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ServerError";
  }
}

/** A conditional runtime config write whose condition did not hold: it changed since its ETag
 * was read, or exists when created. Read it again and redo the change. */
export class PreconditionFailed extends Error {
  readonly code = "precondition_failed";
  constructor(message: string) {
    super(message);
    this.name = "PreconditionFailed";
  }
}

/** A runtime config change the server refused before writing anything (`invalid`, `sealing`),
 * with each problem. */
export class ConfigRejected extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly problems: string[],
  ) {
    super(message);
    this.name = "ConfigRejected";
  }
}

interface ErrorBody {
  error?: {
    code?: string;
    message?: string;
    expected?: number;
    problems?: string[];
    at?: number;
  };
}

interface RequestOptions {
  body?: unknown;
  /** Sent as it is (`application/octet-stream`), instead of `body` as JSON. */
  content?: Uint8Array;
  /** `content`'s media type, when not `application/octet-stream`; such content is gzipped past
   * `gzipFrom` as a JSON body is. */
  contentType?: string;
  query?: Record<string, string | number | boolean | readonly string[] | undefined>;
  headers?: Record<string, string>;
  gzipFrom?: number;
}

interface Answer {
  status: number;
  body: unknown;
  headers: Headers;
}

async function send(
  transport: TransportOptions,
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<Answer> {
  const server = transport.server.replace(/\/+$/, "");
  const fetchImpl = transport.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = transport.timeoutMs ?? 120_000;
  const url = new URL(`${server}${path}`);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, String(item));
    else if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = {
    "user-agent": transport.userAgent ?? `@dosu/seshi-client/${VERSION}`,
    ...options.headers,
  };
  let body: BodyInit | undefined;
  if (options.content !== undefined && options.contentType !== undefined) {
    headers["content-type"] = options.contentType;
    if (options.content.length >= (options.gzipFrom ?? Number.POSITIVE_INFINITY)) {
      headers["content-encoding"] = "gzip";
      body = new Uint8Array(gzipSync(options.content));
    } else {
      body = new Uint8Array(options.content);
    }
  } else if (options.content !== undefined) {
    headers["content-type"] = "application/octet-stream";
    body = new Uint8Array(options.content);
  } else if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    const json = new TextEncoder().encode(JSON.stringify(options.body));
    if (json.length >= (options.gzipFrom ?? Number.POSITIVE_INFINITY)) {
      headers["content-encoding"] = "gzip";
      body = new Uint8Array(gzipSync(json));
    } else {
      body = json;
    }
  }
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method,
      headers,
      body,
      ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new StoreError(`cannot reach ${server}: ${reason}`, err);
  }
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (response.ok) {
        throw new ServerError(response.status, "bad_response", `not JSON: ${text.slice(0, 200)}`);
      }
    }
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

function errorCode(body: unknown): string | undefined {
  return (body as ErrorBody | null)?.error?.code;
}

/** `Retry-After` in ms, from its seconds or its HTTP date; undefined without a usable one. */
export function retryAfterMs(headers: Headers | undefined, now = Date.now()): number | undefined {
  const value = headers?.get("retry-after")?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function refuse(status: number, body: unknown, offset = 0, headers?: Headers): never {
  const error = (body as ErrorBody | null)?.error ?? {};
  const code = error.code ?? "unknown";
  const message = error.message ?? `HTTP ${status}`;
  if (status === 409 && code === "offset_mismatch") {
    throw new OffsetMismatch(offset, error.expected ?? 0);
  }
  if (status === 409 && code === "conflict") throw new SessionConflict(message);
  if (status === 403 && code === "forbidden") throw new Forbidden(message);
  if (status === 403 && code === "excluded") throw new SessionExcluded(message);
  if (status === 422) throw new SessionRejected(code, message);
  if (status === 502) throw new StoreError(message);
  throw new ServerError(
    status,
    code,
    message,
    typeof error.at === "number" ? error.at : undefined,
    retryAfterMs(headers),
  );
}

/** A runtime config write's refusal: 412 and 422 as their own errors, the rest as `refuse`. */
function refuseChange(status: number, body: unknown): never {
  const error = (body as ErrorBody | null)?.error ?? {};
  const message = error.message ?? `HTTP ${status}`;
  if (status === 412) throw new PreconditionFailed(message);
  if (status === 422)
    throw new ConfigRejected(error.code ?? "invalid", message, error.problems ?? []);
  refuse(status, body);
}

function conditionHeaders(condition: WriteCondition = {}): Record<string, string> {
  if (condition.ifMatch !== undefined && condition.create) {
    throw new TypeError("pass ifMatch or create, not both");
  }
  if (condition.ifMatch !== undefined) {
    return {
      "if-match": condition.ifMatch.startsWith('"') ? condition.ifMatch : `"${condition.ifMatch}"`,
    };
  }
  return condition.create ? { "if-none-match": "*" } : {};
}

/** `GET /v1/auth/config`: whether the server takes the org key and which IdP it signs in
 * through (X5.7). Needs no credential. */
export async function authConfig(transport: TransportOptions): Promise<AuthConfig> {
  const { status, body } = await send(transport, "GET", "/v1/auth/config");
  if (status !== 200) refuse(status, body);
  return body as AuthConfig;
}

/** `POST /v1/auth/exchange`: an IdP ID token for a session token, and a device token when the
 * request names a machine (X5.2). Needs no credential; a token the server does not accept is
 * `ServerError` 401, a server without an IdP 404 `no_idp`. */
export async function exchangeIdToken(
  transport: TransportOptions,
  request: ExchangeRequest,
): Promise<ExchangeResult> {
  const { status, body } = await send(transport, "POST", "/v1/auth/exchange", { body: request });
  if (status !== 200) refuse(status, body);
  return body as ExchangeResult;
}

/** `POST /v1/auth/invites/redeem`: use up an invite and sign in on this machine. Needs no
 * credential; an invite that is not live is `ServerError` 401, the wrong person 403. */
export async function redeemInvite(
  transport: TransportOptions,
  request: RedeemRequest,
): Promise<RedeemResult> {
  const { status, body } = await send(transport, "POST", "/v1/auth/invites/redeem", {
    body: request,
  });
  if (status !== 200) refuse(status, body);
  return body as RedeemResult;
}

/** Whether a server takes NDJSON uploads, by the `fetch` that reaches it and its URL: asked once
 * for all the clients of one process (the uploader makes one an upload). */
const ndjsonServers = new WeakMap<object, Map<string, Promise<boolean>>>();

function ndjsonKnown(transport: TransportOptions): Map<string, Promise<boolean>> {
  const via = transport.fetch ?? globalThis.fetch;
  let known = ndjsonServers.get(via);
  if (!known) {
    known = new Map();
    ndjsonServers.set(via, known);
  }
  return known;
}

/** The server's API over `fetch`. Every refusal the server maps to a status comes back as the
 * error the pipeline would have thrown. */
export class HttpSeshi implements Seshi {
  readonly server: string;
  private readonly token: string;
  private readonly user: string | undefined;
  private readonly transport: TransportOptions;
  private readonly gzipFrom: number;
  private readonly ndjsonFrom: number;

  constructor(options: HttpClientOptions) {
    this.server = options.server.replace(/\/+$/, "");
    this.token = options.token;
    this.user = options.user;
    this.gzipFrom = options.gzipFrom ?? 8 * 1024;
    this.ndjsonFrom = options.ndjsonFrom ?? 1024 * 1024;
    this.transport = {
      server: this.server,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.userAgent !== undefined ? { userAgent: options.userAgent } : {}),
    };
  }

  private request(method: string, path: string, options: RequestOptions = {}): Promise<Answer> {
    return send(this.transport, method, path, {
      ...options,
      gzipFrom: this.gzipFrom,
      headers: {
        ...options.headers,
        // An empty token sends no credential: an egress proxy adds it (`seshi login --proxy-auth`).
        ...(this.token !== "" ? { authorization: `Bearer ${this.token}` } : {}),
        ...(this.user !== undefined ? { "x-seshi-user": this.user } : {}),
      },
    });
  }

  /** `POST /v1/sessions`. With `retractSecret` (for a `replace` with the org key) the secret
   * goes in `X-Seshi-Retract`, never the body. */
  async ingest(upload: Upload, options: IngestOptions = {}): Promise<StoreSessionResult> {
    const secret =
      options.retractSecret !== undefined
        ? { headers: { [RETRACT_HEADER]: options.retractSecret } }
        : {};
    let answer: Answer | undefined;
    if (await this.sendsNdjson(upload)) {
      const { transcript, ...fields } = upload;
      const encoder = new TextEncoder();
      const head = encoder.encode(`${JSON.stringify(fields)}\n`);
      const text = encoder.encode(transcript);
      const content = new Uint8Array(head.length + text.length);
      content.set(head);
      content.set(text, head.length);
      answer = await this.request("POST", "/v1/sessions", {
        content,
        contentType: NDJSON_UPLOAD,
        ...secret,
      });
      // A server (or a proxy before it) that did not read the body as NDJSON after all: JSON
      // from now on. Another 400 is the upload's own fault, answered as it is.
      const code = (answer.body as ErrorBody | null)?.error?.code;
      if (answer.status === 415 || (answer.status === 400 && code === "bad_json")) {
        ndjsonKnown(this.transport).set(this.server, Promise.resolve(false));
        answer = undefined;
      }
    }
    const { status, body, headers } =
      answer ?? (await this.request("POST", "/v1/sessions", { body: upload, ...secret }));
    if (status !== 200 && status !== 201) refuse(status, body, upload.offset ?? 0, headers);
    return body as StoreSessionResult;
  }

  /** Whether `upload` goes as NDJSON: a `jsonl` log of at least `ndjsonFrom` bytes, to a server
   * whose `GET /v1/auth/config` lists `ndjson` in `uploads`. */
  private async sendsNdjson(upload: Upload): Promise<boolean> {
    if ((upload.encoding ?? "jsonl") !== "jsonl") return false;
    // A string is at most 3 bytes of UTF-8 a unit: a short one is never measured.
    if (upload.transcript.length * 3 < this.ndjsonFrom) return false;
    if (Buffer.byteLength(upload.transcript, "utf8") < this.ndjsonFrom) return false;
    const known = ndjsonKnown(this.transport);
    let takes = known.get(this.server);
    if (!takes) {
      // Not answered, or not readably (the server restarting): JSON this time, and asked again
      // next time.
      takes = authConfig(this.transport)
        .then((config) => config.uploads?.includes("ndjson") === true)
        .catch(() => {
          known.delete(this.server);
          return false;
        });
      known.set(this.server, takes);
    }
    return takes;
  }

  private sessionPath(format: string, sessionId: string): string {
    return `/v1/sessions/${encodeURIComponent(format)}/${encodeURIComponent(sessionId)}`;
  }

  /** The session's metadata; null for one not stored, or one the caller may not read. */
  async getSession(
    format: string,
    sessionId: string,
    options: OwnerOption = {},
  ): Promise<SessionMetadata | null> {
    const { status, body } = await this.request("GET", this.sessionPath(format, sessionId), {
      query: { owner: options.owner },
    });
    if (status === 404) return null;
    if (status !== 200) refuse(status, body);
    return body as SessionMetadata;
  }

  /** The head trace, or `hash`, rendered as `render`; null for a session not stored,
   * unreadable or redacted. */
  async getTrace(
    format: string,
    sessionId: string,
    hash?: string,
    render?: RenderFormat,
    options: OwnerOption = {},
  ): Promise<StoredTrace | null> {
    const { status, body } = await this.request(
      "GET",
      `${this.sessionPath(format, sessionId)}/trace`,
      { query: { hash, render, owner: options.owner } },
    );
    if (status === 404 || status === 410) return null;
    if (status !== 200) refuse(status, body);
    return body as StoredTrace;
  }

  private archivePath(owner: string, archiveId: string): string {
    return `/v1/owners/${encodeURIComponent(owner)}/sessions/${encodeURIComponent(archiveId)}`;
  }

  /** The session's metadata by its owner and archive id, as change entries, search results and
   * listings name it (that owner's folder exactly); null when not stored or not readable. */
  async getSessionByArchive(owner: string, archiveId: string): Promise<SessionMetadata | null> {
    const { status, body } = await this.request("GET", this.archivePath(owner, archiveId));
    if (status === 404) return null;
    if (status !== 200) refuse(status, body);
    return body as SessionMetadata;
  }

  /** `getTrace` by owner and archive id. */
  async getTraceByArchive(
    owner: string,
    archiveId: string,
    hash?: string,
    render?: RenderFormat,
  ): Promise<StoredTrace | null> {
    const { status, body } = await this.request(
      "GET",
      `${this.archivePath(owner, archiveId)}/trace`,
      { query: { hash, render } },
    );
    if (status === 404 || status === 410) return null;
    if (status !== 200) refuse(status, body);
    return body as StoredTrace;
  }

  /** `reviews` by owner and archive id. */
  async reviewsByArchive(owner: string, archiveId: string): Promise<ReviewDecision[] | null> {
    const { status, body } = await this.request(
      "GET",
      `${this.archivePath(owner, archiveId)}/reviews`,
    );
    if (status === 404) return null;
    if (status !== 200) refuse(status, body);
    return (body as { reviews: ReviewDecision[] }).reviews;
  }

  async listSessions(options: ListSessionsOptions = {}): Promise<SessionsPage> {
    const { status, body } = await this.request("GET", "/v1/sessions", {
      query: { after: options.after, limit: options.limit, owner: options.owner },
    });
    if (status !== 200) refuse(status, body);
    return body as SessionsPage;
  }

  /** `GET /v1/sessions/stale`: the caller's own sessions an older normalizer built (X4.9), a
   * page at a time. Needs `sessions:write`, which the uploader's credential has. */
  async staleSessions(
    options: { after?: string; limit?: number } = {},
  ): Promise<StaleSessionsPage> {
    const { status, body } = await this.request("GET", "/v1/sessions/stale", {
      query: { after: options.after, limit: options.limit },
    });
    if (status !== 200) refuse(status, body);
    return body as StaleSessionsPage;
  }

  /** Delete the session: a tombstone in its owner's change feed (X5.3); null for one not
   * stored. Needs `sessions:delete`, and with an IdP a session token under 10 minutes old.
   * With `retractSecret` it is a retraction instead (F9.7): the machine that uploaded the
   * session proves it with the secret whose hash it sent, using its normal upload credential
   * (`sessions:write`), and the tombstone says `retracted`. A refused retraction is
   * `ServerError` 403 `bad_retract_secret` or `retract_disabled`. */
  async tombstone(
    format: string,
    sessionId: string,
    options: OwnerOption & { retractSecret?: string } = {},
  ): Promise<{ removed: number } | null> {
    const { status, body } = await this.request("DELETE", this.sessionPath(format, sessionId), {
      query: { owner: options.owner },
      ...(options.retractSecret !== undefined
        ? { headers: { [RETRACT_HEADER]: options.retractSecret } }
        : {}),
    });
    if (status === 404) return null;
    if (status !== 200) refuse(status, body);
    return body as { removed: number };
  }

  /** Change who may read a session (X5.10); the metadata as it now is, null for one not
   * stored. A redacted session is `ServerError` 410. The owner or an admin may. */
  async setVisibility(
    format: string,
    sessionId: string,
    visibility: Visibility,
    options: OwnerOption = {},
  ): Promise<SessionMetadata | null> {
    const { status, body } = await this.request("PATCH", this.sessionPath(format, sessionId), {
      body: { visibility },
      query: { owner: options.owner },
    });
    if (status === 404) return null;
    if (status !== 200) refuse(status, body);
    return body as SessionMetadata;
  }

  /** What model review decided for each stored write of the session, oldest first (F3.8,
   * `GET …/reviews`): the whole audit record for admins, only `n`, `at`, `content_hash` and
   * `decision` for anyone else who may read it. Null for a session not stored. */
  async reviews(
    format: string,
    sessionId: string,
    options: OwnerOption = {},
  ): Promise<ReviewDecision[] | null> {
    const { status, body } = await this.request(
      "GET",
      `${this.sessionPath(format, sessionId)}/reviews`,
      { query: { owner: options.owner } },
    );
    if (status === 404) return null;
    if (status !== 200) refuse(status, body);
    return (body as { reviews: ReviewDecision[] }).reviews;
  }

  async changes(options: ReadChangesOptions = {}): Promise<ChangesPage> {
    const { status, body } = await this.request("GET", "/v1/changes", {
      query: { after: options.after, since: options.since, limit: options.limit },
    });
    if (status !== 200) refuse(status, body);
    return body as ChangesPage;
  }

  /** Every owner's change feed as one (`GET /v1/changes/all`), by stamp, then owner, then
   * key; each entry names its owner. Only for a credential that reads every session (a
   * service token or an admin): any other is `Forbidden`. `after` is the last page's opaque
   * `cursor`. While the server's search index is first being built it is a `ServerError` with
   * status 503 (`index_building`), and 404 (`search_disabled`) when search is turned off. */
  async allChanges(options: ReadChangesOptions = {}): Promise<AllChangesPage> {
    const { status, body } = await this.request("GET", "/v1/changes/all", {
      query: { after: options.after, since: options.since, limit: options.limit },
    });
    if (status !== 200) refuse(status, body);
    return body as AllChangesPage;
  }

  /** Keyword search over the sessions this credential may read (F10, `GET /v1/search`). A
   * request the server cannot run is a `ServerError` with status 400 (`bad_query`); while the
   * server's index is first being built, status 503 (`index_building`), and 404
   * (`search_disabled`) when the server has search turned off. */
  async search(request: SearchRequest): Promise<SearchResults> {
    const { status, body } = await this.request("GET", "/v1/search", {
      query: {
        q: request.q,
        owner: request.owner,
        agent: request.agent,
        repo: request.repo,
        branch: request.branch,
        harness: request.harness,
        agent_version: request.agent_version,
        model: request.model,
        label: Object.entries(request.labels ?? {}).map(([key, value]) => `${key}=${value}`),
        source: request.source,
        role: request.role && request.role.length > 0 ? request.role.join(",") : undefined,
        since: request.since,
        until: request.until,
        sort: request.sort,
        limit: request.limit,
        matches: request.matches,
        cursor: request.cursor,
      },
    });
    if (status !== 200) refuse(status, body);
    return body as SearchResults;
  }

  /** One read-only SELECT over the views `sessions`, `events` and `llm_calls`, in the server's
   * dialect (`POST /v1/sql`; needs the `sql` scope). A statement the server refuses or cannot run
   * is a `ServerError` with status 400 (`sql_refused` with `at`, `sql_error`, `sql_timeout`,
   * `sql_memory`, `sql_runtime`); 429 (`sql_busy`) when its workers are busy; 501
   * (`sql_unavailable`) when its index cannot answer `sql`; 503 while the index is built. A
   * service token may send `as` (an owner) and `own_only`, for what that owner may read; any
   * other credential is refused 403. */
  async sql(request: SqlRequest): Promise<SqlResult> {
    const { status, body } = await this.request("POST", "/v1/sql", {
      body: {
        sql: request.sql,
        ...(request.since ? { since: request.since } : {}),
        ...(request.until ? { until: request.until } : {}),
        ...(request.max_rows !== undefined ? { max_rows: request.max_rows } : {}),
        ...(request.as !== undefined ? { as: request.as } : {}),
        ...(request.own_only ? { own_only: true } : {}),
      },
    });
    if (status !== 200) refuse(status, body);
    return body as SqlResult;
  }

  /** What a `sql` statement may read on this server: its dialect, the views' DDL and examples
   * (`GET /v1/sql/schema`); with `as` (a service token's), what it may read as that owner. */
  async sqlSchema(
    request: Pick<SqlRequest, "since" | "until" | "as" | "own_only"> = {},
  ): Promise<SqlSchema> {
    const { status, body } = await this.request("GET", "/v1/sql/schema", {
      query: {
        since: request.since ?? undefined,
        until: request.until ?? undefined,
        as: request.as,
        own_only: request.own_only ? "true" : undefined,
      },
    });
    if (status !== 200) refuse(status, body);
    return body as SqlSchema;
  }

  /** Sessions by who, where and when, with no search words (`GET /v1/search/sessions`): those
   * this credential may read that overlap the window (the last 7 days by default), newest
   * first. Refused as `search` is: 400 `bad_query`, 503 while the index is first built, 404
   * `search_disabled`. */
  async searchSessions(request: SessionListRequest = {}): Promise<SessionList> {
    const { status, body } = await this.request("GET", "/v1/search/sessions", {
      query: {
        owner: request.owner,
        agent: request.agent,
        repo: request.repo,
        branch: request.branch,
        harness: request.harness,
        agent_version: request.agent_version,
        model: request.model,
        label: Object.entries(request.labels ?? {}).map(([key, value]) => `${key}=${value}`),
        source: request.source,
        since: request.since,
        until: request.until,
        limit: request.limit,
        after: request.after,
      },
    });
    if (status !== 200) refuse(status, body);
    return body as SessionList;
  }

  /** Part of a session's events, numbered by `seq` across its current traces (`GET
   * …/events`). Every refusal is a `ServerError`: 404 for a session not stored or not readable,
   * 410 `redacted`, 409 `head_changed` (with `head`), 400 `bad_query`. */
  async sessionEvents(
    format: string,
    sessionId: string,
    request: SessionEventsRequest = {},
    options: OwnerOption = {},
  ): Promise<SessionEvents> {
    return this.events(`${this.sessionPath(format, sessionId)}/events`, request, options.owner);
  }

  /** `sessionEvents` by owner and archive id, as search results and listings name a session. */
  async sessionEventsByArchive(
    owner: string,
    archiveId: string,
    request: SessionEventsRequest = {},
  ): Promise<SessionEvents> {
    return this.events(`${this.archivePath(owner, archiveId)}/events`, request);
  }

  private async events(
    path: string,
    request: SessionEventsRequest,
    owner?: string,
  ): Promise<SessionEvents> {
    const { status, body } = await this.request("GET", path, {
      query: {
        owner,
        from: request.from,
        to: request.to,
        around: request.around,
        context: request.context,
        mode: request.mode,
        roles: request.roles?.join(","),
        max_chars: request.max_chars,
        event: request.event,
        offset: request.offset,
        head: request.head,
      },
    });
    if (status !== 200) refuse(status, body);
    return body as SessionEvents;
  }

  async me(): Promise<Identity> {
    const { status, body } = await this.request("GET", "/v1/me");
    if (status !== 200) refuse(status, body);
    return body as Identity;
  }

  /** The org's redaction rule packs (`GET /v1/redaction/rules`, F2.4), for redacting before
   * upload: a `seshi/redaction-rules/1` document, unchecked. `@seshi/redact`'s
   * `ruleSetFromDocument` validates it and builds the rule set. */
  async redactionRules(): Promise<unknown> {
    const { status, body } = await this.request("GET", "/v1/redaction/rules");
    if (status !== 200) refuse(status, body);
    return body;
  }

  /** `redactionRules` with HTTP caching, for a client that keeps the document between runs:
   * `etag`, from an earlier answer, goes as If-None-Match. `null` means the rule set has not
   * changed since; otherwise the document comes back with its own ETag. */
  async redactionRulesSince(
    etag?: string,
  ): Promise<{ document: unknown; etag: string | undefined } | null> {
    const { status, body, headers } = await this.request("GET", "/v1/redaction/rules", {
      ...(etag ? { headers: { "if-none-match": etag } } : {}),
    });
    if (status === 304 && etag) return null;
    if (status !== 200) refuse(status, body);
    return { document: body, etag: headers.get("etag") ?? undefined };
  }

  /** The org's capture rules (`GET /v1/capture/rules`): the server's exclude list, which a
   * laptop applies before upload, with HTTP caching as `redactionRulesSince`. `null` means the
   * list has not changed since `etag`; a server older than the route answers 404 (`ServerError`). */
  async captureRulesSince(
    etag?: string,
  ): Promise<{ document: unknown; etag: string | undefined } | null> {
    const { status, body, headers } = await this.request("GET", "/v1/capture/rules", {
      ...(etag ? { headers: { "if-none-match": etag } } : {}),
    });
    if (status === 304 && etag) return null;
    if (status !== 200) refuse(status, body);
    return { document: body, etag: headers.get("etag") ?? undefined };
  }

  /** The owners with sessions stored. */
  async owners(options: { after?: string; limit?: number } = {}): Promise<OwnersPage> {
    const { status, body } = await this.request("GET", "/v1/owners", {
      query: { after: options.after, limit: options.limit },
    });
    if (status !== 200) refuse(status, body);
    return body as OwnersPage;
  }

  /** Issue a token; its secret is in the answer only. */
  async createToken(request: TokenRequest): Promise<{ token: string; record: TokenInfo }> {
    const { status, body } = await this.request("POST", "/v1/tokens", { body: request });
    if (status !== 201) refuse(status, body);
    return body as { token: string; record: TokenInfo };
  }

  /** Live tokens, or every one with `all`. */
  async listTokens(
    filter: { owner?: string; kind?: TokenKind; all?: boolean } = {},
  ): Promise<TokenInfo[]> {
    const { status, body } = await this.request("GET", "/v1/tokens", {
      query: { owner: filter.owner, kind: filter.kind, all: filter.all ? "true" : undefined },
    });
    if (status !== 200) refuse(status, body);
    return (body as { tokens: TokenInfo[] }).tokens;
  }

  /** Revoke one token; null for an unknown id. */
  async revokeToken(id: string): Promise<TokenInfo | null> {
    const { status, body } = await this.request("DELETE", `/v1/tokens/${encodeURIComponent(id)}`);
    if (status === 404) return null;
    if (status !== 200) refuse(status, body);
    return (body as { token: TokenInfo }).token;
  }

  /** Revoke every token of an owner (offboarding, X5.11), or every one of a kind. */
  async revokeOwnerTokens(owner: string, kind?: TokenKind): Promise<TokenInfo[]> {
    const { status, body } = await this.request("POST", "/v1/tokens/revoke", {
      body: { owner, ...(kind ? { kind } : {}) },
    });
    if (status !== 200) refuse(status, body);
    return (body as { revoked: TokenInfo[] }).revoked;
  }

  /** The worker, its jobs and every source. */
  async jobs(): Promise<JobsStatus> {
    const { status, body } = await this.request("GET", "/v1/admin/jobs");
    if (status !== 200) refuse(status, body);
    return body as JobsStatus;
  }

  /** The running config's generation, hash and rule set, and how the last reload went. */
  async configStatus(): Promise<ConfigStatus> {
    const { status, body } = await this.request("GET", "/v1/admin/reload");
    if (status !== 200) refuse(status, body);
    return body as ConfigStatus;
  }

  /** Have the server read its config files again and apply them (all or nothing). A rejected
   * reload is returned, not thrown: its `errors` say why, and the running config stays. */
  async reload(): Promise<{ reload: ReloadReport; config: ConfigStatus }> {
    const { status, body } = await this.request("POST", "/v1/admin/reload");
    const answer = body as { reload?: ReloadReport; config?: ConfigStatus } | null;
    if ((status === 200 || status === 422) && answer?.reload && answer.config) {
      return { reload: answer.reload, config: answer.config };
    }
    refuse(status, body);
  }

  /** The server's rebuild mode (`capture.rebuilds`), and each format's normalizer version and
   * whether its stale sessions are rebuilt. */
  async rebuilds(): Promise<RebuildsStatus> {
    const { status, body } = await this.request("GET", "/v1/admin/rebuilds");
    if (status !== 200) refuse(status, body);
    return body as RebuildsStatus;
  }

  /** Start rebuilds of `formats` (every format by default) at their current normalizer
   * versions: with manual rebuilds, uploaders then resend those formats' stale sessions. */
  async startRebuilds(formats?: readonly string[]): Promise<RebuildsStatus> {
    const { status, body } = await this.request("POST", "/v1/admin/rebuilds", {
      body: formats === undefined ? {} : { formats },
    });
    if (status !== 200) refuse(status, body);
    return body as RebuildsStatus;
  }

  /** Every configured source and `upload`: checkpoints, record counts, health over `days`. */
  async sources(options: { days?: number } = {}): Promise<SourceStatus[]> {
    const { status, body } = await this.request("GET", "/v1/admin/sources", {
      query: { days: options.days },
    });
    if (status !== 200) refuse(status, body);
    return (body as { sources: SourceStatus[] }).sources;
  }

  /** One source's status; null for an unknown source. */
  async source(id: string, options: { days?: number } = {}): Promise<SourceDetail | null> {
    const { status, body } = await this.request(
      "GET",
      `/v1/admin/sources/${encodeURIComponent(id)}`,
      { query: { days: options.days } },
    );
    if (status === 404 && errorCode(body) === "unknown_source") return null;
    if (status !== 200) refuse(status, body);
    return body as SourceDetail;
  }

  /** A source's failure or drop records, oldest first (X6.4); null for an unknown source. */
  async records(
    kind: RecordKind,
    id: string,
    options: { since?: string; after?: string; limit?: number } = {},
  ): Promise<RecordsPage | null> {
    const { status, body } = await this.request(
      "GET",
      `/v1/admin/sources/${encodeURIComponent(id)}/${kind}`,
      { query: { since: options.since, after: options.after, limit: options.limit } },
    );
    if (status === 404 && errorCode(body) === "unknown_source") return null;
    if (status !== 200) refuse(status, body);
    return body as RecordsPage;
  }

  // The runtime config (server.runtime_config = store; docs/config.md, "Runtime config in the
  // bucket"). Each write is checked as a reload would check it before anything is written
  // (`ConfigRejected`), made under its condition (`PreconditionFailed`), and applied on the
  // server that took it at once; the other instances apply it within `server.config_poll`.

  /** The bucket's runtime config, its version, the settings the files lock, and which live
   * instances run it; `wait` (`"30s"`) waits for them all to. */
  async runtimeConfig(options: { wait?: string } = {}): Promise<RuntimeConfigStatus> {
    const { status, body } = await this.request("GET", "/v1/admin/config", {
      query: { wait: options.wait },
    });
    if (status !== 200) refuse(status, body);
    return body as RuntimeConfigStatus;
  }

  /** Change data-policy settings in `config/seshi.toml`: `set` maps dotted paths to values,
   * `unset` removes paths. */
  async patchRuntimeConfig(
    change: { set?: Record<string, unknown>; unset?: string[] },
    condition: WriteCondition = {},
  ): Promise<{ etag: string; version: string }> {
    const { status, body } = await this.request("PATCH", "/v1/admin/config", {
      body: change,
      headers: conditionHeaders(condition),
    });
    if (status !== 200) refuseChange(status, body);
    return body as { etag: string; version: string };
  }

  /** Write a file under `config/` (`packs/org.json`), checked when the doc names it. */
  async putConfigFile(
    name: string,
    content: Uint8Array | string,
    condition: WriteCondition = {},
  ): Promise<{ name: string; etag?: string; version: string }> {
    const { status, body } = await this.request(
      "PUT",
      `/v1/admin/config/files/${encodeURIComponent(name)}`,
      {
        content: typeof content === "string" ? new TextEncoder().encode(content) : content,
        headers: conditionHeaders(condition),
      },
    );
    if (status !== 200) refuseChange(status, body);
    return body as { name: string; etag?: string; version: string };
  }

  /** Remove a file under `config/`; null when there is none. */
  async deleteConfigFile(
    name: string,
    condition: { ifMatch?: string } = {},
  ): Promise<{ name: string; deleted: boolean; version: string } | null> {
    const { status, body } = await this.request(
      "DELETE",
      `/v1/admin/config/files/${encodeURIComponent(name)}`,
      { headers: conditionHeaders(condition) },
    );
    if (status === 404 && errorCode(body) === "no_such_file") return null;
    if (status !== 200) refuseChange(status, body);
    return body as { name: string; deleted: boolean; version: string };
  }

  /** Store source `id` in the bucket: its settings as in `[[sources]]`. Secret values are
   * sealed and never returned; one left out keeps its sealed value when the type stays. */
  async putSource(
    id: string,
    source: Record<string, unknown>,
    condition: WriteCondition = {},
  ): Promise<{ id: string; etag: string; source: Record<string, unknown>; version: string }> {
    const { status, body } = await this.request(
      "PUT",
      `/v1/admin/sources/${encodeURIComponent(id)}`,
      { body: source, headers: conditionHeaders(condition) },
    );
    if (status !== 200 && status !== 201) refuseChange(status, body);
    return body as { id: string; etag: string; source: Record<string, unknown>; version: string };
  }

  /** Remove a stored source; null when there is none. Its sessions and checkpoint stay. */
  async deleteSource(
    id: string,
    condition: { ifMatch?: string } = {},
  ): Promise<{ id: string; deleted: boolean; version: string } | null> {
    const { status, body } = await this.request(
      "DELETE",
      `/v1/admin/sources/${encodeURIComponent(id)}`,
      { headers: conditionHeaders(condition) },
    );
    if (status === 404 && errorCode(body) === "unknown_source") return null;
    if (status !== 200) refuseChange(status, body);
    return body as { id: string; deleted: boolean; version: string };
  }

  /** The review keys stored in the bucket, by name, and the policies that read each; never
   * their values. */
  async reviewKeys(): Promise<{ keys: ReviewKeyView[]; version: string }> {
    const { status, body } = await this.request("GET", "/v1/admin/review/keys");
    if (status !== 200) refuseChange(status, body);
    return body as { keys: ReviewKeyView[]; version: string };
  }

  /** Store review key `name` in the bucket, sealed: a policy names it with
   * `api_key = { stored = "<name>" }`. The value is never returned. */
  async putReviewKey(
    name: string,
    value: string,
    condition: WriteCondition = {},
  ): Promise<{ key: ReviewKeyView; version: string }> {
    const { status, body } = await this.request(
      "PUT",
      `/v1/admin/review/keys/${encodeURIComponent(name)}`,
      { body: { value }, headers: conditionHeaders(condition) },
    );
    if (status !== 200 && status !== 201) refuseChange(status, body);
    return body as { key: ReviewKeyView; version: string };
  }

  /** Remove a stored review key; null when there is none. Refused while a policy reads it. */
  async deleteReviewKey(
    name: string,
    condition: { ifMatch?: string } = {},
  ): Promise<{ name: string; deleted: boolean; version: string } | null> {
    const { status, body } = await this.request(
      "DELETE",
      `/v1/admin/review/keys/${encodeURIComponent(name)}`,
      { headers: conditionHeaders(condition) },
    );
    if (status === 404 && errorCode(body) === "no_such_key") return null;
    if (status !== 200) refuseChange(status, body);
    return body as { name: string; deleted: boolean; version: string };
  }

  /** Seal every stored source's secrets and review key again with `secrets.key_id`'s key. */
  async resealSecrets(): Promise<{
    key_id: string | null;
    resealed: string[];
    changed: string[];
    current: string[];
  }> {
    const { status, body } = await this.request("POST", "/v1/admin/secrets/reseal");
    if (status !== 200) refuseChange(status, body);
    return body as {
      key_id: string | null;
      resealed: string[];
      changed: string[];
      current: string[];
    };
  }
}
