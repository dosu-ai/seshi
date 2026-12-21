# Source settings

A source is a place the server reads sessions from by itself, such as Datadog or a bucket. Uploads from laptops need no source. This page lists every setting of each type. The guides explain how to set one up.

| `type` | Reads | Guide |
| --- | --- | --- |
| `otlp` | OpenTelemetry spans sent to the server | [OTLP ingest](otlp.md) |
| `datadog` | Traces in Datadog LLM Observability | [Datadog sync](datadog.md) |
| `s3` | Session files in a bucket or folder | [S3 bucket sync](s3-sync.md) |
| `cursor-cloud` | Cursor Cloud agents | [Cursor Cloud sync](cursor-cloud.md) |
| `devin-cloud` | Devin Cloud sessions | [Devin Cloud sync](devin-cloud.md) |
| `claude-compliance` | Claude's cloud sessions, on Claude Enterprise | [Claude Compliance API sync](claude-compliance.md) |

## Add a source

Add a `[[sources]]` block to `seshi.toml`, then [reload](config.md#reloading) the server:

```toml
[[sources]]
id = "datadog-prod"
type = "datadog"
api_key = { env = "DD_API_KEY" }
app_key = { env = "DD_APP_KEY" }
labels = { team = "platform" }

[sources.filter]
min_chars = 2000
```

Then check that it runs:

```sh
seshi sync run datadog-prod         # Poll once now
seshi sync status                   # When each source last ran, and what it stored
seshi sync failed datadog-prod      # Items that Seshi couldn't store
```

These commands read the server's config, so add `--config <file>` if it isn't in `/etc/seshi/seshi.toml`. `status` and `failed` can ask a running server instead, with `--server <url>`.

Sessions from a source belong to its service account, `svc:<id>`. The server's [worker](config-server.md#address-and-process-server) polls every type except `otlp`, which waits for data to be sent to it. You can also add sources [through the API](config-shared.md) if your servers keep their settings in the bucket.

## Settings every source has

| Key | Default | Description |
| --- | --- | --- |
| `id` | Required | The source's name. Lowercase letters and digits, with single `-` between them, up to 63 characters. `upload` is taken |
| `type` | Required | One of the types above |
| `enabled` | `true` | `false` keeps the settings and stops the source |
| `visibility` | [`default_visibility`](config-server.md#who-can-read-new-sessions-default_visibility) | `"org"` or `"owner"`, for the sessions it stores |
| `filter` | The server's [`[filter]`](config-server.md#which-sessions-are-too-short-to-store-filter) | `enabled`, `min_chars`, `require_user`, and `require_reply`, for this source only |
| `labels` | None | Up to 32 [labels](config-cli.md#label-your-sessions) to put on every session. They win over labels in the data |

Keep the `id` when you edit a source. Seshi records how far it has read under that name, so a new `id` starts again from the beginning.

`api_url`, where a type has it, sends requests to a proxy or a test server. It must use `https`, except on `localhost`, because the request carries your key.

## `otlp`

| Key | Default | Description |
| --- | --- | --- |
| `quiet_period` | `"10m"` | Seshi stores a session once no new spans have arrived for this long |

Send spans to `POST /otlp/v1/traces` and logs to `POST /otlp/v1/logs`, with a service token for this source.

## `datadog`

| Key | Default | Description |
| --- | --- | --- |
| `api_key` | Required | A Datadog API key. A [secret](config.md#keep-secrets-out-of-the-file) |
| `app_key` | Required | A Datadog application key. A secret |
| `site` | `"datadoghq.com"` | Your Datadog site, such as `datadoghq.eu` |
| `api_url` | `https://api.<site>` | Another address for the API |
| `ml_app` | All | The LLM Observability app to read |
| `tags` | `[]` | Only spans that carry all of these tags, each as `key:value` |
| `interval` | `"5m"` | How often to poll |
| `backfill` | `"7d"` | How far back the first poll reads |
| `overlap` | `"10m"` | How much each poll reads again, to catch late spans |
| `lag` | `"2m"` | How long to wait before reading a new span |
| `page_size` | `500` | Spans per request, up to `5000` |
| `quiet_period` | `"10m"` | Seshi stores a session once no new spans have arrived for this long |

## `s3`

| Key | Default | Description |
| --- | --- | --- |
| `url` | Required | `s3://`, `r2://`, `az://`, `gs://`, or `file:///path`. It can't be the place Seshi stores its own sessions |
| `prefix` | None | A folder under the URL to read. `"runs"` reads `runs/`, not `runs-old/` |
| `credentials` | The provider's own | Read-only keys, with the same names as in [`store.credentials`](config-store.md#every-store-key). Secrets |
| `role` | None | An AWS role to assume instead of keys, for `s3://` only. Takes `arn`, and an `external_id` if the role needs one |
| `region`, `endpoint`, `account_id`, `account_name` | As for [`[store]`](config-store.md#every-store-key) | Where the bucket is |
| `include` | `[]` | Only keys that match one of these patterns, such as `"**/*.jsonl"`. Empty reads every key |
| `format` | `"auto"` | The format of the files, such as `claude-code` or `atif`. By default, Seshi detects it for each file |
| `path` | None | A template that reads details from each key. See below |
| `ordered_keys` | `false` | `true` if your keys sort by time. Seshi then lists only the newest ones |
| `interval` | `"5m"` | How often to poll |

Seshi compares `include` and `path` with the part of the key after the URL and `prefix`.

`path` is a template such as `"{username}/{session}.jsonl"`:

- `{session}` names the session. Without it, the whole key is the name.
- `{format}`, `{project}`, and `{branch}` set those fields.
- `{email}`, `{name}`, `{username}`, `{git_email}`, and `{git_name}` record who the session is from. They never change who owns it.
- `*` matches within one folder level, and `**` matches any number of levels.

Use each name once, and don't start with `/`. Seshi skips keys that don't match.

## `cursor-cloud`

| Key | Default | Description |
| --- | --- | --- |
| `api_key` | Required | A Cursor API key, from a member or a service account. Seshi reads the agents it can see. A secret |
| `api_url` | `https://api.cursor.com` | Another address for the API |
| `interval` | `"5m"` | How often to poll. Cursor keeps a run's events for 24 hours, so keep this well below that |
| `lookback` | `"25h"` | How far back the first poll looks |
| `max_streams` | `20` | The most runs to read in one poll, up to `60`. The rest wait for the next poll |
| `usage` | `true` | Also read token usage, with one more request per run |

## `devin-cloud`

| Key | Default | Description |
| --- | --- | --- |
| `token` | Required | A member's personal access token (`cog_…`). Seshi reads the sessions that member started. A secret |
| `org_id` | Required | The Devin organization to read (`org-…`) |
| `api_url` | `https://api.devin.ai` | Another address for the API |
| `interval` | `"5m"` | How often to poll |
| `lookback` | `"25h"` | How far back the first poll looks |
| `max_sessions` | `20` | The most sessions to read in one poll, up to `200`. The rest wait for the next poll |
| `full_output` | `false` | `true` also downloads each command's full output and each edited file. It uses a request that isn't part of Devin's published API |

## `claude-compliance`

| Key | Default | Description |
| --- | --- | --- |
| `api_key` | Required | A Compliance Access Key with `read:compliance_user_data`. A secret |
| `api_url` | `https://api.anthropic.com` | Another address for the API |
| `interval` | `"5m"` | How often to poll |
| `lookback` | `"30d"` | Seshi checks sessions created within this time for changes. It doesn't read older ones again |
| `product_surfaces` | `[]` | Only these products, such as `claude_projects` or `cowork_remote`. Empty reads all |
| `organization_ids` | `[]` | Only these claude.ai organizations, up to 500. Empty reads all that the key can see |
| `user_ids` | `[]` | Only these users' sessions, up to 10. Empty reads all |
| `max_sessions` | `50` | The most sessions to read in one poll, up to `1000`. The rest wait for the next poll |
