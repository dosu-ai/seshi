# Client libraries

Official clients for the Seshi HTTP API are available in TypeScript ([`@dosu/seshi-client`](#dosuseshi-client)) and Python ([`seshi`](#python-seshi)). Both packages are released in lockstep at the same version as the `seshi` binary.

Two TypeScript packages are published to npm on every release ([install.md](install.md#npm)) as ES modules for Node 20+ and Bun, complete with TypeScript declarations:

| Package | Description |
|---|---|
| `@dosu/seshi-client` | Typed HTTP client for communicating with a Seshi server. Depends only on `@dosu/seshi-model`. |
| `@dosu/seshi-model` | Shared types (canonical traces, stored objects, session API), canonical text and hashing utilities, and trace validation. |

Use these client libraries for programmatic access to a Seshi server, such as custom uploaders, change-feed consumers, and search tools. To capture sessions on developer laptops, use the `seshi` binary ([capture.md](capture.md)); to write directly to a bucket without running a server, use CLI serverless mode ([serverless.md](serverless.md)).

> [!NOTE]
> No client library writes directly to a storage bucket. Only the Seshi server (or serverless mode's in-process `Instance`) writes to storage, guaranteeing that redaction rules always run.

## `@dosu/seshi-client`

Install from npm:

```sh
npm i @dosu/seshi-client      # or: bun add @dosu/seshi-client
```

### Quickstart

```ts
import { HttpSeshi, OffsetMismatch } from "@dosu/seshi-client";

const db = new HttpSeshi({
  server: "https://seshi.acme.internal",
  token: process.env.ACME_SESHI_TOKEN!, // device, service, admin, static token, or org key
  user: "alice@acme.com",               // required with the org key only: username to write as
});

const answer = await db.ingest({
  format: "claude-code",
  session_id: "8f1c…",
  transcript: await Bun.file("8f1c….jsonl").text(),
  project: "github.com/acme/widget",
});
// { status: "stored", content_hash: "…", records_total: 41, bytes_total: 48213, … }

// As the log grows, send only the newly appended bytes from the previous offset.
await db.ingest({
  format: "claude-code",
  session_id: "8f1c…",
  transcript: tail,
  offset: answer.bytes_total,
});

const session = await db.getSession("claude-code", "8f1c…");
const trace = await db.getTrace("claude-code", "8f1c…", undefined, "otlp");
const page = await db.listSessions({ limit: 50 });
const feed = await db.changes({ after: cursor });
const everyone = await db.allChanges({ after: allCursor }); // requires service token or admin
const found = await db.search({ q: "flaky checkout test", repo: "widget", sort: "recent" });
```

> [!WARNING]
> Do not prefix your application's environment variables with `SESHI_` (notice `ACME_SESHI_TOKEN` above). Both the `seshi` CLI and server interpret every `SESHI_*` environment variable as a configuration setting and refuse to start if an unrecognized one is set ([config.md](config.md)).

Upload semantics (whole documents, chunks, continuations, forks, and resends) are governed by the server ([server.md](http-api-upload.md#upload-a-session)). The client forwards your request payloads and maps server responses to typed objects or errors.

### Methods

| Method | Endpoint and behavior |
|---|---|
| `ingest(upload)` | `POST /v1/sessions` |
| `getSession(format, id, {owner})` | `GET /v1/sessions/:format/:id`. Returns `null` when not stored or not readable. |
| `getTrace(format, id, hash?, render?, {owner})` | `GET …/trace`, rendered as `seshi` (default), `letta`, `otlp`, or `atif` ([formats.md](formats.md#what-seshi-writes)). Returns `null` when not stored or redacted. |
| `listSessions({owner, limit, after})` | `GET /v1/sessions` |
| `staleSessions({limit, after})` | `GET /v1/sessions/stale`: returns the caller's sessions built by an older normalizer, for resending with `rebuild`. |
| `tombstone(format, id, {owner, retractSecret})` | `DELETE /v1/sessions/:format/:id`, or retracts using the uploading machine's secret. |
| `setVisibility(format, id, visibility, {owner})` | `PATCH /v1/sessions/:format/:id` |
| `reviews(format, id, {owner})` | `GET …/reviews`: returns model review decisions for each write. |
| `getSessionByArchive(owner, archiveId)`, `getTraceByArchive(owner, archiveId, hash?, render?)`, `reviewsByArchive(owner, archiveId)` | `GET /v1/owners/:owner/sessions/:archive_id`, `/trace`, and `/reviews`: fetches sessions by the owner and archive ID returned in change entries or search results. |
| `changes({after, since, limit})` | `GET /v1/changes`: reads the caller's change feed. |
| `allChanges({after, since, limit})` | `GET /v1/changes/all`: unified change feed across all owners, each entry including `owner`; pass the previous page's opaque `cursor` as `after`. Requires a service token or admin (`Forbidden` otherwise). Throws `ServerError` with `503` while the search index performs its initial build, or `404` when search is disabled ([server.md](http-api.md#follow-new-sessions)). |
| `search(request)` | `GET /v1/search` ([search.md](search.md)) |
| `searchSessions(request)` | `GET /v1/search/sessions`: lists sessions overlapping a time window (last 7 days by default), newest first as `SessionList`. `since` and `until` accept timestamps or durations (such as `7d`); `after` accepts the previous page's `cursor` ([search.md](search.md#listing-and-reading-sessions)). |
| `sessionEvents(format, id, request, {owner})`, `sessionEventsByArchive(owner, archiveId, request)` | `GET …/events`: reads a slice of session events numbered by `seq` across traces (`SessionEvents`). All refusals throw `ServerError` (`404`, `410 redacted`, `409 head_changed`, `400 bad_query`). |
| `me()` | `GET /v1/me`: returns the authenticated credential's identity and the server's storage bucket. |
| `owners({after, limit})` | `GET /v1/owners` |
| `redactionRules()`, `redactionRulesSince(etag)` | `GET /v1/redaction/rules`: fetches rules for client-side redaction prior to upload. |
| `captureRulesSince(etag)` | `GET /v1/capture/rules`: fetches the organization's exclude list applied by laptops before upload (returns `404` on older servers). |
| `createToken`, `listTokens`, `revokeToken`, `revokeOwnerTokens` | `/v1/tokens` *(admin only)* |
| `jobs()`, `sources({days})`, `source(id)`, `records(kind, id, …)` | `/v1/admin/jobs` and `/v1/admin/sources` *(admin only)* |
| `reload()`, `configStatus()` | `POST` and `GET /v1/admin/reload` *(admin only)*: reapplies config files and inspects the active configuration generation. A rejected reload returns its `errors` instead of throwing. |
| `runtimeConfig({wait})`, `patchRuntimeConfig({set, unset}, {ifMatch, create})`, `putConfigFile(name, content, …)`, `deleteConfigFile(name, …)`, `putSource(id, source, …)`, `deleteSource(id, …)`, `reviewKeys()`, `putReviewKey(name, value, …)`, `deleteReviewKey(name, …)`, `resealSecrets()` | Bucket runtime configuration endpoints for servers running with `server.runtime_config = "store"` ([config.md](config.md#runtime-config-in-the-bucket-serverruntime_config--store)) *(admin only)*. Writes are validated before saving and guarded with `If-Match` (`ifMatch` ETag) or `If-None-Match: *` (`create`). Source secrets and review keys are sealed and never returned. |

Two standalone functions handle unauthenticated discovery and token exchange:
- `authConfig({server})`: discovers which authentication methods the server accepts.
- `exchangeIdToken({server}, request)`: exchanges an IdP ID token for a Seshi session token.

### Options

Pass `server`, `token`, and any of the following optional settings to `new HttpSeshi(...)`:

| Option | Description |
|---|---|
| `user` | Required when authenticating with the org key: sets the target username via `X-Seshi-User`. |
| `timeoutMs` | Per-request timeout in milliseconds. Defaults to `120000` (120 seconds, matching the server's idle timeout); set to `0` to disable. |
| `gzipFrom` | Minimum body size in bytes to gzip-compress before sending. Defaults to 8 KiB. |
| `ndjsonFrom` | Minimum size in bytes for `jsonl` uploads to stream as NDJSON (metadata fields on the first line, followed by the raw transcript) when the server's `GET /v1/auth/config` advertises NDJSON support (checked once per server per process). Defaults to 1 MiB; set to `Infinity` to always send JSON. |
| `userAgent` | Custom `User-Agent` header so server logs identify your client. Defaults to `@dosu/seshi-client/<version>`. |
| `fetch` | Custom `fetch` implementation for tests or custom transports. |

### Errors

Server error responses are mapped directly to typed client error classes:

| Error | Cause and recovery |
|---|---|
| `SessionRejected` (`code`) | The transcript cannot be stored (`unsupported_agent`, `too_large`, `bad_chunk`, `normalize_<code>`, etc.). Retrying the same bytes will not succeed. |
| `OffsetMismatch` (`expected`) | A chunk's `offset` does not match the end of the server's stored log. Resend starting from `expected`. |
| `SessionConflict` | A full upload does not extend the stored session. Resend with `replace` if you are the original writer. |
| `Forbidden` | The credential lacks permission for the requested action. |
| `StoreError` | The server's storage backend failed. Safe to retry. |
| `PreconditionFailed` | A runtime config write's `ifMatch` or `create` precondition failed. Re-read the config and retry. |
| `ConfigRejected` (`code`, `problems`) | A runtime config update failed validation (`invalid`) or secret sealing (`sealing`). Nothing was written. |
| `ServerError` (`status`, `code`) | Any other unexpected HTTP error response. |

## `@dosu/seshi-model`

`@dosu/seshi-model` exports the shared TypeScript types (`SessionMetadata`, `ChangeEntry`, `StoredTrace`, upload envelopes, and search types) along with canonical helper functions that all implementations must match:

- `canonicalText` and `canonicalJson` for deterministic serialization.
- `prefixSha256` and `PrefixHash` for computing the running hash of a session's records.
- `parseTrace` for validating canonical trace documents.

Use this package in readers that tail the change feed or inspect traces independently.

## Python: `seshi`

The Python client lives in [`packages/py/client`](../packages/py/client). It requires Python 3.10+, builds on [httpx](https://www.python-httpx.org/) and [pydantic](https://docs.pydantic.dev/) v2, and provides synchronous (`SeshiClient`) and asynchronous (`AsyncSeshiClient`) clients with identical methods. It is published to PyPI as `seshi` at the binary's version.

Install from PyPI:

```sh
pip install seshi        # or: uv add seshi
```

### Quickstart

```python
import os
from seshi import OffsetMismatch, SeshiClient, Upload

with SeshiClient(
    "https://seshi.acme.internal",
    os.environ["ACME_SESHI_TOKEN"],   # device, service, admin, static token, or org key
    user="alice@acme.com",            # required with the org key only: username to write as
) as db:
    answer = db.ingest(Upload(format="claude-code", session_id="8f1c…", transcript=log))
    # Stored(status='stored', content_hash='…', records_total=41, bytes_total=48213, …)

    # As the log grows, send only the newly appended bytes from the previous offset.
    try:
        db.ingest(
            Upload(
                format="claude-code",
                session_id="8f1c…",
                transcript=tail,
                offset=answer.bytes_total,
            )
        )
    except OffsetMismatch as err:
        ...  # resend starting from err.expected

    session = db.get_session("claude-code", "8f1c…")
    trace = db.get_trace("claude-code", "8f1c…", render="otlp")  # returns OtlpTrace
    page = db.list_sessions(limit=50)
    for change in db.iter_changes(after=cursor):  # paginates automatically
        cursor = change.key
    for change in db.iter_all_changes(since="2026-11-01T00:00:00.000Z"):  # service token or admin
        trace = db.get_trace_by_archive(change.owner, change.entry.archive_id)
    found = db.search("flaky checkout test", repo="widget", sort="recent")
```

For async code, use `AsyncSeshiClient`:

```python
from seshi import AsyncSeshiClient

async with AsyncSeshiClient(server, token) as db:
    async for change in db.iter_changes():
        ...
```

### Pydantic models and compatibility

All request and response payloads are defined as Pydantic models in `seshi.models`:

- **Field naming:** Models match server JSON keys except `schema` (exposed as `schema_`) and OTLP camelCase fields (exposed as `snake_case`). Both serialize and deserialize using their JSON aliases (`model_dump(by_alias=True)`).
- **Timestamps:** Preserved as the exact RFC 3339 strings returned by the server so timestamps and cursors round-trip faithfully. `since` and `until` parameters also accept `datetime` instances.
- **Forward compatibility:** Response models preserve unknown fields in `model_extra` and unknown enum values as raw strings, allowing older clients to communicate with newer servers. Response models also accept `agent` as a legacy alias for `format` (used by servers prior to 0.16).
- **Request validation:** Request models reject unknown fields, except `Upload.format`, which accepts any string format name for the server to validate. Any method accepting a request model also accepts a plain `dict` (for example, `db.ingest({"format": "codex", …})`).

### Python methods

All `@dosu/seshi-client` operations are exposed in `snake_case`, along with auto-paginating `iter_*` helpers:

| Python | TypeScript | Endpoint and notes |
|---|---|---|
| `ingest(upload, retract_secret=, idempotency_key=)` | `ingest(upload, {retractSecret})` | `POST /v1/sessions` (`idempotency_key` sends the `Idempotency-Key` header) |
| `get_session(format, id, owner=)` | `getSession` | `GET /v1/sessions/:format/:id`; returns `None` when not stored or not readable |
| `get_trace(format, id, hash=, render=, owner=)` | `getTrace` | `GET …/trace`; returns `Trace`, `LettaTrace`, `OtlpTrace`, or `AtifDocument` matching `render`, or `None` when not stored or redacted |
| `list_sessions(owner=, after=, limit=)`, `iter_sessions(owner=, limit=)` | `listSessions` | `GET /v1/sessions` (single page or iterator over all pages) |
| `stale_sessions(after=, limit=)` | `staleSessions` | `GET /v1/sessions/stale` |
| `tombstone(format, id, owner=, retract_secret=)` | `tombstone` | `DELETE /v1/sessions/:format/:id` |
| `set_visibility(format, id, visibility, owner=)` | `setVisibility` | `PATCH /v1/sessions/:format/:id` |
| `reviews(format, id, owner=)` | `reviews` | `GET …/reviews` |
| `get_session_by_archive(owner, archive_id)`, `get_trace_by_archive(owner, archive_id, hash=, render=)`, `reviews_by_archive(owner, archive_id)` | `getSessionByArchive`, `getTraceByArchive`, `sessionReviewsByArchive` | `GET /v1/owners/:owner/sessions/:archive_id`, `/trace`, and `/reviews` |
| `session_events(format, id, owner=, from_=, to=, around=, context=, mode=, roles=, max_chars=, event=, offset=, head=)`, `session_events_by_archive(owner, archive_id, …)` | `getEvents`, `getEventsByArchive` | `GET …/events`: returns `SessionEvents` numbered by `seq` (`from_` sends `from`; `roles` accepts a list and sends comma-separated values). Refusals raise `ServerError` (`404`, `410 redacted`, `409 head_changed`, `400 bad_query`). |
| `changes(owner=, after=, since=, limit=)`, `iter_changes(…)` | `changes` | `GET /v1/changes` (single page or iterator to the end) |
| `all_changes(after=, since=, limit=)`, `iter_all_changes(…)` | `allChanges` | `GET /v1/changes/all` (single page or iterator up to `through`) |
| `search(q, owner=, agent=, repo=, branch=, harness=, agent_version=, model=, labels=, source=, since=, until=, sort=, limit=, matches=, cursor=)` | `search` | `GET /v1/search` (`labels` dict sends repeated `label=key=value` params) |
| `search_sessions(owner=, agent=, repo=, branch=, harness=, agent_version=, model=, labels=, source=, since=, until=, limit=, after=)` | `searchSessions` | `GET /v1/search/sessions`: returns `SessionList` newest first (last 7 days by default; `since`/`until` accept timestamp or age like `"7d"`, `after` takes previous page `cursor`) |
| `me()` | `me` | `GET /v1/me` |
| `owners(after=, limit=)` | `owners` | `GET /v1/owners` |
| `redaction_rules()`, `redaction_rules_since(etag)` | `redactionRules`, `redactionRulesSince` | `GET /v1/redaction/rules` (returns `RedactionRules`) |
| `capture_rules()`, `capture_rules_since(etag)` | `captureRulesSince` | `GET /v1/capture/rules` (returns `CaptureRules`) |
| `create_token`, `list_tokens(owner=, kind=, all=)`, `revoke_token`, `revoke_owner_tokens` | Same (camelCase) | `/v1/tokens` *(admin only)* |
| `jobs()`, `sources(days=)`, `source(id, days=)`, `records(kind, id, since=, after=, limit=)` | Same (camelCase) | `/v1/admin/jobs` and `/v1/admin/sources` *(admin only)* |
| `reload()`, `config_status()` | Same (camelCase) | `POST` and `GET /v1/admin/reload` *(admin only)*; rejected reloads are returned, not raised |
| `runtime_config(wait=)`, `patch_runtime_config(set=, unset=, if_match=, create=)`, `put_config_file`, `delete_config_file`, `put_source(id, source, if_match=, create=)`, `delete_source`, `review_keys()`, `put_review_key(name, value, if_match=, create=)`, `delete_review_key`, `reseal_secrets()` | `runtimeConfig`, `patchRuntimeConfig`, … | Bucket runtime config endpoints (`server.runtime_config = "store"`, *admin only*) |
| `health()` | *(none)* | `GET /healthz` |
| `auth_config()`, `exchange_id_token(request)` | `authConfig`, `exchangeIdToken` | Unauthenticated endpoints; callable on a tokenless client or via module functions `seshi.auth_config(server)` and `seshi.exchange_id_token(server, request)` |

Two server routes are intentionally omitted from the client: `GET …/export` (returns the same trace as `get_trace` formatted as a browser download) and `POST /otlp/v1/traces` (for OTLP telemetry exporters).

### Python options

`SeshiClient(server, token=None, *, …)` and `AsyncSeshiClient` accept:

| Option | Description |
|---|---|
| `user` | Required when authenticating with the org key: sets the target username via `X-Seshi-User`. |
| `timeout` | Per-request timeout in seconds. Defaults to `120` (matching the server's idle timeout); pass `0` or `None` to disable. |
| `gzip_from` | Minimum body size in bytes to gzip-compress before sending. Defaults to 8 KiB. |
| `user_agent` | Custom `User-Agent` header. Defaults to `seshi-python/<version>`. |
| `http_client` | Custom `httpx.Client` (or `httpx.AsyncClient`). Calling `close()` leaves caller-supplied clients open. |
| `transport` | Custom `httpx` transport for tests (such as `httpx.MockTransport`) or custom networking. |

Use clients as context managers (`with` / `async with`) or call `close()` / `aclose()` when finished.

### Python errors

All exceptions inherit from `SeshiError` and are exported from both `seshi.errors` and the top-level `seshi` package:

- `SessionRejected` (`code`)
- `OffsetMismatch` (`offset`, `expected`)
- `SessionConflict`
- `Forbidden`
- `StoreError` (also raised when the server cannot be reached)
- `PreconditionFailed` and `ConfigRejected` (`code`, `problems`) for runtime config operations
- `ServerError` (`status`, `code`) for any other unexpected response

Responses that fail schema validation raise Pydantic's `ValidationError`.

## Building clients for other languages

The full API and storage specification lives in [`spec/`](../spec):

- **Storage layout:** [`spec/layout.md`](../spec/layout.md)
- **HTTP API specification:** [`spec/openapi.yaml`](../spec/openapi.yaml)
- **JSON Schemas:** [`spec/schemas/`](../spec/schemas) (traces, envelopes, and stored objects)
- **Test vectors and goldens:** [`spec/testdata/`](../spec/testdata)

If a tool only needs transcript normalization without linking Seshi, invoke `seshi normalize` to emit canonical, redacted records to stdout.

Official clients for additional languages live alongside TypeScript and Python under `packages/<language>/client`, release at the binary's version, and follow five conventions:

1. **API parity:** Implement all `@dosu/seshi-client` operations using idiomatic language naming with typed request and response models.
2. **Consistent error mapping:** Map `409 offset_mismatch` to `OffsetMismatch` (with sent offset and `expected`), `409 conflict` to `SessionConflict`, `403 forbidden` to `Forbidden`, `422` to `SessionRejected` (`code`), `502` or unreachable server to `StoreError`, and all other errors to `ServerError` (`status`, `code`). Return null/None rather than throwing on `404` (and `410` for traces).
3. **Transport defaults:** Send `Authorization: Bearer` and `X-Seshi-User` (for org keys), omitting auth headers on `/healthz`, `/v1/auth/config`, and `/v1/auth/exchange`. Gzip request bodies of 8 KiB or more, default to a 120-second timeout, and set a `User-Agent` containing the client name and version.
4. **OpenAPI drift tests:** Include a test validating coverage against `spec/openapi.yaml` (modeled on [`tests/test_spec_drift.py`](../packages/py/client/tests/test_spec_drift.py)) that checks every route is either implemented or explicitly excluded with a reason, along with methods, paths, parameters, body properties, and required fields so API changes fail CI until all clients update.
5. **Live server integration tests:** Run integration tests in CI against a real local server initialized from the repository (`seshi admin init` followed by `seshi serve` on a folder store, modeled on [`tests/conftest.py`](../packages/py/client/tests/conftest.py)).
