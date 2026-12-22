# Client libraries

Call a Seshi server from your own TypeScript or Python code. Use a client to upload sessions from a tool Seshi doesn't capture, to follow new sessions as they arrive, or to build on search and SQL.

| Package | Install | Needs |
| --- | --- | --- |
| [`@dosu/seshi-client`](https://www.npmjs.com/package/@dosu/seshi-client) | `npm i @dosu/seshi-client` or `bun add @dosu/seshi-client` | Node 20 or later, or Bun |
| [`seshi`](https://pypi.org/project/seshi/) | `pip install seshi` or `uv add seshi` | Python 3.10 or later |

Both have the same version as the Seshi release they came with. They talk to a server and never write to a bucket, so the server's redaction always runs. To capture sessions on your own machine, [install Seshi](capture.md) instead.

## TypeScript

```ts
import { HttpSeshi, OffsetMismatch } from "@dosu/seshi-client";

const seshi = new HttpSeshi({
  server: "https://seshi.acme.com",
  token: process.env.ACME_SESHI_TOKEN!,
  user: "alice@acme.com", // Only with the org key
});
```

Upload a session, then send only what was added as its log grows:

```ts
const answer = await seshi.ingest({
  format: "claude-code",
  session_id: id,
  transcript: log,
  repo: "github.com/acme/widget",
});

try {
  await seshi.ingest({
    format: "claude-code",
    session_id: id,
    transcript: tail,
    offset: answer.bytes_total,
  });
} catch (err) {
  if (!(err instanceof OffsetMismatch)) throw err;
  // Send the log again from byte err.expected
}
```

Find sessions, and read what happened around each match:

```ts
const found = await seshi.search({ q: "flaky checkout test", repo: "widget", sort: "recent" });
for (const { owner, archive_id, matches } of found.results) {
  const seq = matches[0]?.seq;
  const read = await seshi.sessionEventsByArchive(owner, archive_id, { around: seq, context: 3 });
  for (const event of read.events) console.log(event.seq, event.role, event.text);
}
```

> [!WARNING]
> Don't start the names of your own environment variables with `SESHI_`. The `seshi` command and server read every variable with that prefix as a setting, and refuse to start if they don't know it.

## Python: `seshi`

```python
import os

from seshi import OffsetMismatch, SeshiClient, Upload

with SeshiClient(
    "https://seshi.acme.com",
    os.environ["ACME_SESHI_TOKEN"],
    user="alice@acme.com",  # Only with the org key
) as seshi:
    answer = seshi.ingest(Upload(format="claude-code", session_id=session_id, transcript=log))
    try:
        seshi.ingest(
            Upload(
                format="claude-code",
                session_id=session_id,
                transcript=tail,
                offset=answer.bytes_total,
            )
        )
    except OffsetMismatch as err:
        ...  # Send the log again from byte err.expected

    for hit in seshi.search("flaky checkout test", repo="widget", sort="recent").results:
        read = seshi.session_events_by_archive(
            hit.owner, hit.archive_id, around=hit.matches[0].seq, context=3
        )
```

`AsyncSeshiClient` has the same methods for async code. Use it with `async with`, and loop over its `iter_*` methods with `async for`.

Requests and answers are [Pydantic](https://docs.pydantic.dev/) v2 models from `seshi.models`. A few things to know:

- **Names** match the server's JSON, except `schema`, which is `schema_`, and OpenTelemetry's fields, which are in snake case. Use `model_dump(by_alias=True)` to get the JSON names back.
- **Times** stay the text the server sent. You can pass a `datetime` for `since` and `until`.
- **New fields** from a newer server are kept in `model_extra`, so an older client keeps working.
- **Typos** in a request are refused before anything is sent. You can pass a plain `dict` instead of a request model.

## Read the answer to an upload

`ingest` returns a `status`:

| Status | What happened |
| --- | --- |
| `stored` | The records were saved. |
| `duplicate`, `unchanged` | There was nothing new in them. |
| `filtered` | The session is too short to keep yet, so the server kept nothing. Send the whole log again once it has grown. |
| `dropped` | [Model review](model-review.md) decided not to keep these records. Later parts are reviewed as usual. |

Whatever the status, the next part starts at `bytes_total`. That is 0 when the server kept nothing.

[Upload sessions over HTTP](http-api-upload.md) covers whole sessions, parts, and rewrites. Some [formats](formats.md) can only be sent whole.

## Methods

Python uses the same names in snake case, so `getSession` is `get_session`. Exceptions are in the table. Methods that look up one session return `null` or `None` when it isn't stored or you may not read it, except the two that read events, which throw.

### Sessions

| TypeScript | What it does |
| --- | --- |
| `ingest(upload)` | Stores a session or adds to one. |
| `getSession(format, id)` | Gets a session's details. |
| `getTrace(format, id, hash?, render?)` | Gets the whole session as `seshi`, `letta`, `otlp`, or `atif`. See [Trace formats](formats.md#save-a-session-in-another-format). |
| `sessionEvents(format, id, request)` | Reads part of a session. |
| `getSessionByArchive`, `getTraceByArchive`, `sessionEventsByArchive`, `reviewsByArchive` | The same, by the `owner` and `archive_id` that search and change feeds give you. |
| `listSessions({ owner, after, limit })` | Lists one owner's sessions, a page at a time. Yours by default. |
| `setVisibility(format, id, visibility)` | Makes a session `org` or `owner`. |
| `tombstone(format, id)` | Deletes a session. |
| `reviews(format, id)` | Shows what model review decided for each upload. |
| `staleSessions()` | Lists your sessions that an older version stored, so you can upload them again with `rebuild`. |

Methods that take a format and an id look among your own sessions. Pass `{ owner }`, or `owner=` in Python, for somebody else's.

### Search and SQL

| TypeScript | What it does |
| --- | --- |
| `search(request)` | [Searches](search.md). In Python, the query comes first: `search("flaky test", repo="widget")`. |
| `searchSessions(request)` | Lists the sessions active in a period, 7 days by default. |
| `sql({ sql, since, until, max_rows })` | Runs a [SQL query](sql.md). In Python, `sql("SELECT …", since="7d")`. |
| `sqlSchema()` | Gets the tables and the dialect. |

### Changes

Every session that is stored, changed, or deleted adds an entry to its owner's change feed. Save the cursor, and pass it as `after` next time.

| TypeScript | What it does |
| --- | --- |
| `changes({ after, since, limit })` | Reads your own feed. For another owner's, use Python's `changes(owner=…)` or [the API](http-api.md#follow-one-owner). |
| `allChanges({ after, since, limit })` | Reads [everyone's feed](http-api.md#follow-new-sessions). Needs an admin or a service token, and a server with search on. |

```ts
let cursor: string | undefined;
for (;;) {
  const page = await seshi.allChanges({ after: cursor });
  for (const { owner, entry } of page.entries) console.log(owner, entry.kind, entry.archive_id);
  if (page.cursor) cursor = page.cursor;
  if (!page.truncated) break;
}
```

Python can turn the pages for you with `iter_changes`, `iter_all_changes`, and `iter_sessions`. To carry on later from `all_changes`, keep the page's `cursor`. For one owner's feed, the `key` of the last entry works too.

### Rules, access, and server administration

| TypeScript | What it does |
| --- | --- |
| `me()` | Says who your token belongs to. |
| `owners()` | Lists everyone with stored sessions. |
| `redactionRules()`, `redactionRulesSince(etag)` | Gets the server's redaction rules, to apply before you upload. |
| `captureRulesSince(etag)` | Gets the organization's capture rules. Python also has `capture_rules()`. |
| `createToken`, `listTokens`, `revokeToken`, `revokeOwnerTokens` | Manages tokens. Admins only. |
| `jobs()`, `sources()`, `source(id)`, `records(kind, id)` | Shows background jobs and what each source took in, failed, or dropped. Admins only. |
| `reload()`, `configStatus()` | Loads the server's config again, and shows the active one. A config with mistakes comes back as a report, not an error. Admins only. |
| `rebuilds()`, `startRebuilds(formats?)` | Shows whether each format's stale sessions are rebuilt, and [starts a rebuild](config-capture.md#rebuild-sessions-only-when-you-say-so-capturerebuilds) of some formats, or all of them by default. Admins only. |
| `runtimeConfig`, `patchRuntimeConfig`, `putConfigFile`, `deleteConfigFile`, `putSource`, `deleteSource`, `reviewKeys`, `putReviewKey`, `deleteReviewKey`, `resealSecrets` | Changes [config kept in the bucket](config.md#runtime-config-in-the-bucket-serverruntime_config--store). Pass `ifMatch` with the ETag you read, so that you don't overwrite someone else's change. Admins only. |

These work without a token. In TypeScript they are functions. In Python, `auth_config` and `exchange_id_token` are both functions and methods.

| TypeScript | What it does |
| --- | --- |
| `authConfig({ server })` | Says how people sign in to this server. |
| `exchangeIdToken({ server }, request)` | Trades a token from your identity provider for a Seshi one. |
| `redeemInvite({ server }, request)` | Accepts an invite. TypeScript only. |

Python also has `health()`. Neither client covers `GET …/export`, which is `getTrace` as a download, or `POST /otlp/v1/traces`, which is for [OpenTelemetry exporters](otlp.md).

## Errors

| Error | What it means | What to do |
| --- | --- | --- |
| `OffsetMismatch` | Your part doesn't start where the stored log ends. | Send again from byte `expected`. |
| `SessionConflict` | The log you sent doesn't continue the stored one. | Send it with `replace` if you wrote the first one. |
| `SessionRejected` | The server can't store this session. `code` says why, such as `too_large` or `bad_chunk`. | Fix it first. The same bytes fail again. |
| `Forbidden` | Your token may not do this. | Use another token. |
| `StoreError` | The bucket failed, or the server can't be reached. | Try again. |
| `PreconditionFailed` | Someone changed the config since you read it. | Read it again, then repeat your change. |
| `ConfigRejected` | The new config has mistakes, listed in `problems`. Nothing was saved. | Fix them. |
| `ServerError` | Anything else, with `status` and `code`. `at` points into a refused SQL query. | Depends on the status. |

In TypeScript, a `ServerError` also has `retryAfterMs` when the server says how long to wait. A repository on the organization's exclude list gives a `SessionRejected` with the code `excluded` in TypeScript, and a `ServerError` with that code in Python.

In Python, all of these are kinds of `SeshiError`. An answer that doesn't match its model raises Pydantic's `ValidationError`.

## Options

| TypeScript | Python | Default | What it does |
| --- | --- | --- | --- |
| `server` | first argument | required | The server's address. |
| `token` | second argument | none | A device, service, admin, session, or static token, or the org key. |
| `user` | `user` | none | The person the sessions belong to. Needed with the org key. |
| `timeoutMs` | `timeout` | 120 seconds | How long one request can take. `0` turns it off. |
| `gzipFrom` | `gzip_from` | 8 KiB | Compresses bodies from this size. |
| `ndjsonFrom` | none | 1 MiB | Streams bigger uploads as NDJSON when the server can read it. `Infinity` turns it off. |
| `userAgent` | `user_agent` | the package and its version | Names your program in the server's logs. |
| `fetch` | `http_client`, `transport` | built in | Your own HTTP client, for a proxy or a test. |

If a proxy adds the `Authorization` header for you, pass an empty string as `token` in TypeScript, and the client leaves the header out.

In Python, use the client in a `with` block or call `close()`. An `http_client` that you passed in stays open.

## Shared types: `@dosu/seshi-model`

The TypeScript client installs this package too. Use it alone in a program that reads stored sessions. It has the types for sessions, traces, and change entries, `parseTrace` to check a trace, and `canonicalText`, `canonicalJson`, `prefixSha256`, and `PrefixHash` to compute the same hashes as the server.

## Write a client in another language

[`spec/openapi.yaml`](../spec/openapi.yaml) describes the API, [`spec/schemas/`](../spec/schemas) the JSON, and [`spec/layout.md`](../spec/layout.md) the bucket. [`spec/testdata/`](../spec/testdata) has examples to test against. If you only need clean records from a transcript, call [`seshi normalize`](formats.md#find-out-which-format-a-file-is-in).

<details>
<summary>Rules for a client in Seshi's own repository</summary>

Official clients live in `packages/<language>/client` and are released with the same version as Seshi.

1. Cover every operation of the TypeScript client, with the language's own naming and typed requests and answers.
2. Use the error names above. Return null for a 404, and for a 410 when reading a trace.
3. Send `Authorization: Bearer`, and `X-Seshi-User` with the org key. Leave the token out of requests to `/healthz`, `/v1/auth/config`, and `/v1/auth/exchange`. Compress from 8 KiB, time out after 120 seconds, and send a `User-Agent` with the package and version.
4. Add a test that compares the client with `spec/openapi.yaml`, like [the Python one](../packages/py/client/tests/test_spec_drift.py), so that a change to the API fails CI until the client has it.
5. Test against a real local server in CI, like [the Python client does](../packages/py/client/tests/conftest.py).

</details>
