# Use the HTTP API

Everything Seshi does with a server goes over HTTP, so your own code can do it too. This page shows how to call the server, which endpoint does what, and how to follow new sessions as they arrive. To send sessions, see [Upload through the API](http-api-upload.md).

In TypeScript or Python, use the [client libraries](client.md). For every field and response, see the [API reference](https://docs.dosu.dev/seshi/api/), which is generated from [`spec/openapi.yaml`](../spec/openapi.yaml).

## Make your first request

1. As an admin, make a service token for your script. It can read and search every session, private ones included, so keep it on a server.

   ```sh
   seshi tokens create service --service reports
   ```

2. Check that it works:

   ```sh
   curl -H "Authorization: Bearer $TOKEN" https://seshi.acme.com/v1/me
   ```

   ```json
   {
     "owner": "svc:reports",
     "storage": { "url": "s3://acme-sessions/seshi" },
     "kind": "service",
     "role": "service",
     "scopes": ["search", "sessions:read"],
     "owner_basis": "service",
     "credential_id": "a91b4a2ccd3a74c7d4b8"
   }
   ```

3. Search for something, then read the session it finds. Use the `owner`, `format`, and `session_id` from the result.

   ```sh
   curl -H "Authorization: Bearer $TOKEN" 'https://seshi.acme.com/v1/search?q=webhook&limit=1'
   curl -H "Authorization: Bearer $TOKEN" \
     'https://seshi.acme.com/v1/sessions/claude-code/<session_id>/events?owner=alice'
   ```

> [!NOTE]
> Don't store your token in a variable that starts with `SESHI_`. Seshi treats those as settings and stops at one it doesn't know.

## How requests and responses work

- **Sign in with a header.** Send `Authorization: Bearer <token>`. With the org key, also send `X-Seshi-User: <username>`. The [tokens table](server-access.md#tokens) says what each kind can do.
- **Bodies are JSON** unless the reference says otherwise. You can compress any request with `Content-Encoding: gzip`. Other encodings get `415`.
- **Lists come in pages.** If `truncated` is `true`, ask again and pass `cursor` back as `after`. Don't go by `cursor` alone, because the last page has one too. `GET /v1/search` takes it as `cursor` instead.
- **Another person's sessions** need `owner`, as in `?owner=alice`. Without it, you get your own.
- **Check your parameter names.** The search, events, and SQL endpoints answer `400 bad_query` to a query parameter they don't know. `POST /v1/sql` answers `400 bad_field` to an unknown field in its body.

Errors look like this:

```json
{ "error": { "code": "unauthorized", "message": "a valid token is required" } }
```

| Status | Code | What it means |
| --- | --- | --- |
| `400` | `bad_json`, `bad_encoding`, `missing_field`, `bad_field`, `bad_query` | The request is wrong. The message names the field |
| `401` | `unauthorized` | The token is missing, wrong, revoked, or expired |
| `403` | `forbidden` | The token can't do this |
| `404` | `not_found` | It doesn't exist, or you can't read it |
| `404` | `search_disabled` | Search is turned off on this server |
| `405` | `method_not_allowed` | The path exists, but not with this method |
| `410` | `redacted` | The session was deleted |
| `413` | `too_large` | The body is too large |
| `429` | `ingest_busy`, `sql_busy` | The server is busy. Wait as long as `Retry-After` says |
| `500` | `internal` | The server failed. Its log says why |
| `502` | `storage_error` | The bucket didn't answer properly. Try again |
| `503` | `index_building`, `index_unavailable` | The search index isn't ready. Wait as long as `Retry-After` says |

Uploads have [a few more](http-api-upload.md#errors).

## Find the right endpoint

`:format` is the agent's format, such as `claude-code`, and `:id` is the session's ID.

### Read sessions

| Endpoint | What it returns |
| --- | --- |
| `GET /v1/sessions` | The sessions of one owner |
| `GET /v1/sessions/:format/:id` | A session's metadata, such as its repository, labels, and models |
| `GET /v1/sessions/:format/:id/events` | Its messages and tool calls, in order. You can ask for a part with `from`, `to`, or `around` |
| `GET /v1/sessions/:format/:id/trace` | The stored trace. `render` converts it to `letta`, `otlp`, or `atif` |
| `GET /v1/sessions/:format/:id/export` | The same as `trace`, as a file download |
| `GET /v1/sessions/:format/:id/reviews` | What [model review](model-review.md#see-what-review-did) decided. Admins see the full record |
| `GET /v1/owners` | Every owner with sessions. Needs `sessions:read` |

You can read your own sessions with any credential. Another owner's need `sessions:read`.

Change entries and search results also give an `owner` and an `archive_id`. With those, you can use `/v1/owners/:owner/sessions/:archive_id` and the same endings. That path looks up the exact folder and ignores `auth.owner_aliases`.

### Search

| Endpoint | What it does |
| --- | --- |
| `GET /v1/search` | [Searches the text](search.md#find-a-session) of sessions |
| `GET /v1/search/sessions` | Lists sessions by filter instead of text, newest first. Covers the last 7 days unless you set `since` |
| `POST /v1/sql` | Runs one read-only [SQL](sql.md) `SELECT`. Needs the `sql` scope |
| `GET /v1/sql/schema` | The tables and columns you can query |

Without the `search` scope, a search covers only your own sessions.

### Change sessions

| Endpoint | What it does |
| --- | --- |
| `POST /v1/sessions` | [Uploads a session](http-api-upload.md), or the next part of one |
| `PATCH /v1/sessions/:format/:id` | Changes its `visibility` to `org` or `owner`. For its owner or an admin |
| `DELETE /v1/sessions/:format/:id` | Deletes it for good and blocks its ID from being uploaded again. Needs `sessions:delete`, or the [retraction secret](http-api-upload.md#take-a-session-back) |
| `GET /v1/sessions/stale` | Lists your sessions that an [older version converted](http-api-upload.md#rebuild-sessions-after-an-upgrade) |

> [!CAUTION]
> A delete can't be undone. On a bucket that keeps old versions, it doesn't erase those versions either. See [Delete sessions from a versioned bucket](serverless-admin.md#delete-sessions-from-a-versioned-bucket).

### Send OpenTelemetry data

`POST /otlp/v1/traces` and `POST /otlp/v1/logs` take OpenTelemetry exports, with a service token that writes for an [`otlp` source](otlp.md). `POST /otlp/v1/metrics` accepts metrics and discards them, so an exporter that sends everything to one address doesn't fail.

### Manage the server

These need an admin token or an admin's sign-in.

| Endpoint | What it does |
| --- | --- |
| `GET`, `POST /v1/tokens` | Lists tokens, or makes one |
| `DELETE /v1/tokens/:id` | Revokes one token |
| `POST /v1/tokens/revoke` | Revokes every token of one owner |
| `GET /v1/admin/jobs` | The same as `seshi workers status --json` |
| `GET /v1/admin/sources`, `GET /v1/admin/sources/:id` | Each source's progress and counts |
| `GET /v1/admin/sources/:id/failed`, `…/dropped` | Sessions that failed, or that review dropped, without their text |
| `GET`, `POST /v1/admin/reload` | Shows which config is running, or [reloads it](config.md#reloading) |
| `GET`, `POST /v1/admin/rebuilds` | Shows whether each format's stale sessions are rebuilt, or [starts a rebuild](config-capture.md#rebuild-sessions-only-when-you-say-so-capturerebuilds) of some formats, or all of them |
| `GET`, `PATCH /v1/admin/config` | Reads or changes the [config kept in the bucket](config.md#runtime-config-in-the-bucket-serverruntime_config--store) |
| `PUT`, `DELETE /v1/admin/config/files/:name` | Adds or removes a file that config uses, such as a rule pack |
| `PUT`, `DELETE /v1/admin/sources/:id` | Adds, changes, or removes a source |
| `GET /v1/admin/review/keys`, `PUT`, `DELETE …/:name` | Manages stored model review keys |
| `POST /v1/admin/secrets/reseal` | Encrypts stored secrets again with the newest key |

The endpoints that change config, sources, or review keys work only when `server.runtime_config` is `store`. Otherwise they answer `409 runtime_config_off`.

### Health, sign-in, and rules for uploaders

| Endpoint | What it does | Needs a token? |
| --- | --- | --- |
| `GET /healthz`, `GET /readyz` | [Health checks](server-deploy.md#health-checks) | No |
| `GET /v1/auth/config` | How to sign in, and which upload formats the server takes | No |
| `POST /v1/auth/exchange` | Turns an ID token or GitHub token into a session token, and a device token if you name a machine | No |
| `POST /v1/auth/invites/redeem` | Uses up an invite and returns the new member's tokens | No |
| `GET /join` | The page an invite link opens | No |
| `GET /v1/me` | Who you are, and what you can do | Yes |
| `GET /v1/redaction/rules` | Your organization's redaction rules, so that a client can redact before it uploads | Yes |
| `GET /v1/capture/rules` | Your organization's exclude and tool-call lists, with credentials before a host masked as `***` (query parameters are not masked) | Yes |

The two rules endpoints support `ETag` and `If-None-Match`.

## Follow new sessions

To keep another system up to date, read the change feed instead of listing sessions over and over. `GET /v1/changes/all` covers every owner. It needs a service token that reads, or an admin.

1. Start from a time. Use a date, or a time with its offset.

   ```sh
   curl -H "Authorization: Bearer $TOKEN" 'https://seshi.acme.com/v1/changes/all?since=2026-12-21&limit=100'
   ```

   ```text
   {
     "entries": [
       {
         "owner": "alice",
         "key": "owners/alice/changes/20261221T213858.565Z-845825b8….json",
         "entry": {
           "kind": "published",
           "at": "2026-12-21T21:38:58.565Z",
           "format": "claude-code",
           "session_id": "0199f3c2-7d41-4c1a-9e55-2f6b8f0d7a10",
           …
         }
       }
     ],
     "cursor": "MQoyMDI2…",
     "truncated": true,
     "through": "2026-12-21T21:44:51.090Z"
   }
   ```

2. Handle each entry, and read the session if you need it. An entry tells you that something changed, but only the session itself has its current state. The server writes the entry just before it makes the change. If the session doesn't show the change yet, keep checking for up to five minutes. After that, count the entry as handled, because the change failed or a later one replaced it.

   | `kind` | What happened |
   | --- | --- |
   | `published` | New records were stored |
   | `visibility_changed` | Someone shared the session or made it private |
   | `tombstone` | The session was deleted. Delete your copy |

3. Save `cursor` and pass it as `after` in the next request. While `truncated` is `true`, ask again at once. Otherwise wait, then poll again. Cursors stay valid when the server restarts, when it rebuilds its index, and on other instances.

4. Every few minutes, read the last five minutes again with `since`, and skip each `key` you have already handled. Each entry's time comes from the clock of the machine that wrote it. If that clock is slow, the entry can land behind your cursor.

A new entry usually shows up within 90 seconds. `through` is the time up to which the feed is complete. On a quiet server that uses LanceDB, it can stand still for up to 6.5 minutes.

This feed comes from the search index. It answers `404 search_disabled` if search is off, and `503 index_building` until the first build is done.

### Follow one owner

`GET /v1/changes?owner=alice` reads one owner's feed straight from the bucket, so it works without search. Any credential can read its own feed. Another owner's needs `sessions:read`, and leaves out sessions you can't see. A page can therefore hold fewer entries than `limit`, or none, while `truncated` is still `true`. Keep going until it is `false`.

## Read the bucket directly

You can also skip the server and read the [storage layout](../spec/layout.md) with a read-only key. On S3, that is `s3:ListBucket` on the prefix and `s3:GetObject` below it.

Such a key bypasses every access check. Whoever has it can read every session, including private ones. A service token reads the same sessions, and you can revoke it with one command.
