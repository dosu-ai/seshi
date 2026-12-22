# Upload through the API

Use this page to send sessions to a server from your own code, such as an agent that Seshi doesn't hook into. On a laptop you don't need it, because [Seshi's uploader](capture.md) does all of this for you.

The [TypeScript and Python clients](client.md) have a method for each request here. [Use the HTTP API](http-api.md) covers tokens, errors, and paging.

## Upload a session

1. Add a source to the server's config for your program, and restart the server or [reload it](config.md#reloading). A source of type `otlp` takes nothing until something writes to it.

   ```toml
   [[sources]]
   id = "myagent"
   type = "otlp"
   ```

2. Make a token that writes to that source. Your sessions then belong to `svc:myagent`.

   ```sh
   seshi tokens create service --service myagent --scope sessions:write
   ```

   To upload as a person instead, use that person's device token, or the org key with `X-Seshi-User`.

3. Send one JSON line that describes the session, then the agent's log exactly as it is on disk:

   ```sh
   { echo '{"format":"claude-code","session_id":"0199f3c2-7d41-4c1a-9e55-2f6b8f0d7a10","project":"widget"}'
     cat session.jsonl
   } | curl https://seshi.acme.com/v1/sessions \
     -H "Authorization: Bearer $TOKEN" \
     -H 'Content-Type: application/x-ndjson' \
     --data-binary @-
   ```

   ```json
   {
     "status": "stored",
     "archive_id": "845825b80d02…",
     "content_hash": "a3f4c5bf45c6…",
     "session_id": "0199f3c2-7d41-4c1a-9e55-2f6b8f0d7a10",
     "records": 3,
     "events": 2,
     "records_total": 3,
     "prefix_sha256": "b891f43958af…",
     "bytes_total": 1305
   }
   ```

Keep `bytes_total`. You need it to [send the next part](#send-only-what-is-new).

You can also send one JSON object with the log in a `transcript` string, as `application/json`. Use that form for logs that are a single JSON document, and set `encoding` to `json`. For line-based logs, the form above takes the server much less memory. `GET /v1/auth/config` lists the forms a server takes in `uploads`.

> [!NOTE]
> The server redacts what you send before it stores anything, but your request carries the original text. Use HTTPS. To redact on your side first, fetch your organization's rules from `GET /v1/redaction/rules`.

### What the answer means

| `status` | HTTP | What happened |
| --- | --- | --- |
| `stored` | `201` | The server stored new records |
| `unchanged` | `200` | There was nothing new |
| `duplicate` | `200` | The server already had this exact result |
| `filtered` | `200` | The session is too short to keep, and nothing was stored. Send the whole log again when it has grown |
| `dropped` | `200` | [Model review](model-review.md) dropped this part. Carry on from `bytes_total`, unless you were [replacing the session](#when-an-agent-rewrites-its-log) |

The filter looks only at a session's first upload. It keeps a session that has a user message, a reply or tool call from the agent, and at least 500 characters. That counts text, tool arguments, and tool results. You can change this in [`[filter]`](config-server.md#which-sessions-are-too-short-to-store-filter).

If a request fails halfway, send it again. The server remembers the last 16 uploads of each session, and gives the same answer to the same upload. To choose the key it goes by, send an `Idempotency-Key` header.

## Send only what is new

Agents add to the end of their logs, so you can send only the new part. Set `offset` to the last answer's `bytes_total`, and send the log from that byte on.

```sh
{ echo '{"format":"claude-code","session_id":"0199f3c2-7d41-4c1a-9e55-2f6b8f0d7a10","offset":1305}'
  tail -c +1306 session.jsonl
} | curl https://seshi.acme.com/v1/sessions …
```

- **Send whole lines.** The part has to end with a newline.
- **Send the whole log until something is stored.** After `filtered`, start again from `0`.
- **Only line-based logs work this way.** For a [format](formats.md#formats-you-can-upload) that is one document, send the whole file each time.

If `offset` is wrong, the server stores nothing and says where to carry on:

```json
{
  "error": {
    "code": "offset_mismatch",
    "message": "chunk starts at byte 5; the session's log ends at 1881",
    "expected": 1881
  }
}
```

Send the log again from `expected`. If you no longer have that part, send the whole log from `0`.

For a large log, send parts of up to 8 MiB, starting at `0`. Each part then stays well under the server's [limits](config-server.md#size-and-load-limits-limits), and a failure costs you only one part.

## When an agent rewrites its log

Some agents rewrite earlier messages, for example to save space. The log no longer matches what the server has, and the server answers `409 conflict`.

Send the whole log with `"replace": true` to replace the stored session. Your code has to notice a rewrite itself. Keep a hash of what you have sent, and compare it before you send more.

Only the account that first uploaded a session, or an admin, can replace it. With the org key, you also need the session's [retraction secret](#take-a-session-back), in the upload's `X-Seshi-Retract` header.

If model review drops a replacement, the stored session stays as it was, and `bytes_total` is still the end of the old log. Don't carry on from there. When the log has grown, send all of it with `replace` again. The same bytes get the same answer, unless you send a new `Idempotency-Key`.

### Rebuild sessions after an upgrade

A new version of Seshi may read a format better than the one that stored a session. The server can't convert old sessions again, because it doesn't keep the original logs.

`GET /v1/sessions/stale` lists your sessions that an older version converted:

```json
{
  "sessions": [
    {
      "format": "claude-code",
      "session_id": "…",
      "built_with": "2+trajectory.0.5.0",
      "current": "3+trajectory.0.5.0"
    }
  ],
  "cursor": "…",
  "truncated": false
}
```

Send each whole log again with `"rebuild": true`. The server converts, redacts, and reviews it from the start. A rebuild follows the same rules as a replacement. Seshi's uploader does this [by itself](uploads.md#sessions-are-rebuilt-after-an-upgrade).

On a server with `capture.rebuilds = "manual"`, the list stays empty until an admin [starts a rebuild](config-capture.md#rebuild-sessions-only-when-you-say-so-capturerebuilds) of the format at its current version. The server still takes every upload with `"rebuild": true`.

## Fields

Only `format`, `session_id`, and the log are required.

| Field | What it is |
| --- | --- |
| `format` | The [log's format](formats.md#formats-you-can-upload), such as `claude-code` |
| `session_id` | Your ID for the session. Together with the owner and format, it identifies the session for good |
| `transcript` | The log, if you send one JSON object |
| `encoding` | `jsonl` by default, or `json` for a single document |
| `offset` | Where this part starts in the log. `0` by default |
| `replace`, `rebuild` | [Replace](#when-an-agent-rewrites-its-log) or [rebuild](#rebuild-sessions-after-an-upgrade) the session |
| `visibility` | `org` or `owner`, for a new session. [What applies without it](server-access.md#who-can-read-what) |
| `labels` | [Labels](#labels) to search by |
| `project` | A name for the project. Seshi's uploader sends the folder name |
| `repo` | The repository, as `github.com/acme/widget`. A session keeps the first one it gets |
| `branch` | Used if the log doesn't record a branch |
| `commit`, `path_in_repo` | The full commit SHA, and the folder inside the repository |
| `harness_version`, `model` | Used if the log doesn't record the agent's version or model |
| `client` | The name and version of your program |
| `parent_session_id` | The session this one continues |
| `fork_of` | The session whose history this log starts with. If the server has it, only what comes after is stored |
| `claims` | Who the data says it is from, such as `email` or `git_name`. It never decides the owner |
| `idempotency_key` | The same as the `Idempotency-Key` header, which wins |
| `retract_hash` | The hash that lets you [take the session back](#take-a-session-back) |

The server leaves out a `repo`, `commit`, or `path_in_repo` that isn't in the right form, and stores the session anyway. A `repo` can't contain a scheme such as `https://`, or a username. No value can be longer than 1,024 characters.

## Labels

Labels are up to 32 key and value pairs that you can [search by](search.md#narrow-a-search).

- Keys have up to 64 lowercase letters, digits, dots, underscores, and hyphens, and start with a letter or digit.
- Values have 1 to 512 characters.

A label that breaks these rules fails the upload with `400 bad_field`. The server removes secrets from values, as it does from the session.

A session keeps the first labels it gets. To change them, send the whole log again with `"rebuild": true`. `replace` changes them only if the log no longer matches what is stored. If the source in the server's config has labels too, the source's win.

## Take a session back

Your code can delete a session that it uploaded, even though its token can't delete anything else. It proves that it was the uploader with a secret.

1. Before the first upload of a session, make a random secret and keep it on the machine.
2. Send its SHA-256 as `retract_hash`, in 64 lowercase hex digits. It has to be in the first upload. The server ignores it later.
3. To take the session back, delete it with the secret:

   ```sh
   curl -X DELETE https://seshi.acme.com/v1/sessions/claude-code/<session_id> \
     -H "Authorization: Bearer $TOKEN" \
     -H "X-Seshi-Retract: $SECRET"
   ```

   ```json
   {"removed":1}
   ```

This is how `seshi capture off --session` removes what was already uploaded. You can't upload to that session ID again. If the bucket keeps old versions of objects, the text stays in those until they expire, so change any secret that leaked.

| Answer | Why |
| --- | --- |
| `403 bad_retract_secret` | The secret is wrong, or the session was uploaded without one. The owner can delete it after signing in, or an admin can |
| `403 retract_disabled` | The server has `capture.allow_retract = false` |
| `404 not_found` | You have no such session |
| `410 redacted` | It is already gone |

## Errors

These come on top of the [general ones](http-api.md#how-requests-and-responses-work). Nothing from the request is stored, with one exception. If a whole new log is larger than 8 MiB, the parts before the failure can stay.

| Status | Code | What to do |
| --- | --- | --- |
| `403` | `excluded` | Stop sending this session. Your organization [excludes its repository](config-capture.md#keep-repositories-out-captureexclude) |
| `409` | `offset_mismatch` | Send the log again from `expected` |
| `409` | `conflict` | The log doesn't continue the stored session. [Replace it](#when-an-agent-rewrites-its-log) |
| `413` | `too_large` | Send the log in smaller parts |
| `422` | `too_large` | The same, unless a single record is larger than `limits.max_records_bytes` (32 MiB by default). That record can't be stored |
| `422` | `bad_chunk` | A part didn't end with a newline, or the format has to be sent whole |
| `422` | `unsupported_agent` | Check `format`. The message lists the ones the server knows |
| `422` | `empty`, `invalid`, `normalize_…` | The log is blank, or the server couldn't read it as that `format` |
| `422` | `redacted` | Stop sending this session. It was deleted |
| `429` | `ingest_busy` | Wait as long as `Retry-After` says, then send it again |

Don't send the same bytes again after a `422`. The answer won't change.

<details>
<summary>Notes for people who write an uploader</summary>

- **Size limits.** The server refuses a request with `413` when it is larger than `limits.max_upload_bytes` plus 1 MiB. For the JSON form, the limit is twice `max_upload_bytes`, plus 1 MiB. Both count bytes after decompression.
- **Large first uploads.** When you send a whole new log of more than 8 MiB, the server stores it in pieces. If a later piece fails for good, the earlier ones stay. This doesn't apply to a rebuild or a fork, or when model review is on.
- **Dropped first uploads.** If model review drops a session's first upload, the server keeps a placeholder with no text, so that you can carry on after the dropped part. The session doesn't appear in lists or searches until something is stored.
- **Tool calls.** If the repository is on your organization's [tool-call list](config-capture.md#store-sessions-without-tool-calls-captureredact_tool_calls), the server replaces every tool call's input and output with `[redacted:tool-call]`.
- **Pull requests.** The server finds links to GitHub, GitLab, and Bitbucket pull requests in the log, and records whether the session opened each one or only mentioned it.
- **Older clients.** Before 0.16, the field `agent` held the format, and `format` held the encoding. The server still accepts that.

</details>
