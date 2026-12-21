# Server settings

This page lists the server settings that don't have a page of their own. They cover its address, who can sign in, what it accepts, and how long it keeps records. For the bucket, sources, search, model review, and capture rules, see [Find a setting](config.md#find-a-setting).

A server that people sign in to with their identity provider needs little more than this:

```toml
[store]
url = "s3://acme-seshi/prod"
region = "us-east-2"

[auth]
org_key = { enabled = false }

[auth.oidc]
issuer = "https://login.acme.com"
client_id = "seshi-cli"
admin_group = "seshi-admins"

[auth.session_keys]
k1 = { env = "SIGNING_KEY" }   # 32 or more characters, such as from: openssl rand -hex 32
```

Check it with `seshi config check --config seshi.toml`. To set up the identity provider itself, see [Setting up who may call it](server-access.md#create-the-first-credentials).

## Address and process (`[server]`)

A change here needs a restart.

| Key | Default | Description |
| --- | --- | --- |
| `listen` | `":7200"` | `host:port`, `:port` for every interface, or a port. For IPv6, `[::1]:7200`. Flag: `--listen` |
| `roles` | `["api", "worker"]` | What this process does. `api` serves requests, and `worker` runs the background jobs. Flag: `--roles` |
| `instance_id` | The host name | This server's name in health records. Letters, digits, `_`, and `-`, up to 64 characters |
| `shutdown_grace` | `"5s"` | How long requests get to finish when you stop the server, up to `10m` |
| `watch_config` | `false` | [Reload](config.md#reloading) by itself when a config file changes. Off by default, so a half-saved file isn't loaded |
| `runtime_config` | `"file"` | `"store"` also reads [settings from the bucket](config-shared.md) |
| `config_poll` | `"10s"` | How often to check the bucket for new settings, with `runtime_config = "store"` |
| `public_url` | None | Not used. `seshi config check` warns if you set it |

- **Run exactly one `worker`** for each bucket. You can run as many `api` servers as you need. A server with only the `worker` role answers `/healthz` and `/readyz` and nothing else.
- **After `shutdown_grace`,** Seshi can take up to 10 more seconds to stop its jobs and close the index. On Kubernetes, set `terminationGracePeriodSeconds` higher than both together. A second stop signal ends the process at once.

## Who can sign in (`[auth]`)

You can sign people in through an identity provider or through GitHub, but not both. Either one needs at least one key in `session_keys`. A change here needs a restart.

### An identity provider (`[auth.oidc]`)

| Key | Default | Description |
| --- | --- | --- |
| `issuer` | Required | The provider's issuer URL |
| `client_id` | Required | The client ID you registered for the CLI, as a public client |
| `client_secret` | None | Only for providers that require one from installed apps, such as Google |
| `audience` | `client_id` | The `aud` claim an ID token must have |
| `owner_claim` | `"sub"` | The claim to take a person's owner ID from, such as `sub`, `oid` on Entra, or `email`. Seshi refuses an email that the provider marks as unverified, and trusts one if the provider doesn't say |
| `admin_group` | None | People in this group are admins |
| `groups_claim` | `"groups"` | The claim that lists a person's groups |
| `hosted_domains` | `[]` | Google Workspace domains that may sign in. Required with Google |

> [!WARNING]
> The server sends `oidc.client_secret` to anyone who asks for its sign-in settings. Use only a secret from an app type where that is expected, such as Google's "Desktop app". Never put a confidential secret there.

### GitHub (`[auth.github]`)

| Key | Default | Description |
| --- | --- | --- |
| `client_id` | Required | The client ID of a GitHub OAuth app with device flow turned on |
| `client_secret` | None | The app's secret, which stays on the server. With it, Seshi accepts only tokens issued to your app. `seshi config check` warns if you leave it out |
| `orgs` | Required | Active members of these GitHub organizations may sign in. Someone you remove can't read your team's sessions after an hour, but their laptop can upload for up to 90 days unless you [revoke their tokens](server-access.md#remove-someone) |
| `admin_team` | None | People in this team are admins, as `org/team-slug` |
| `owner` | `"login"` | Take owner IDs from the GitHub username, or use `"id"` for the numeric ID, which survives a rename |
| `url` | `"https://github.com"` | Your GitHub Enterprise Server address. Must use `https` |

### Tokens, admins, and signing keys

| Key | Default | Description |
| --- | --- | --- |
| `org_key.enabled` | `true` | Accept the shared organization key that `seshi admin init` creates |
| `tokens` | `{}` | Fixed tokens, as `owner = token`, of 16 or more characters. Each one can do everything for that owner. For development, or a server only you use |
| `admins` | `[]` | Email addresses of admins, for providers that don't send groups. An email that the provider marks as unverified doesn't count |
| `owner_aliases` | `{}` | `old = "new"` owner IDs. Sessions stored under the old ID are read as the new one, for example after a rename |
| `session_keys` | `{}` | Keys that sign the one-hour session tokens, as `id = secret`, of 32 or more characters |
| `session_key_id` | The only key | Which key signs new tokens. Required if there is more than one |

To replace a signing key, add the new one, point `session_key_id` at it, and remove the old one after an hour.

> [!WARNING]
> Anyone with the organization key can upload under any username, and read sessions as any username. Set `org_key.enabled = false` once everyone signs in another way.

## Who can read new sessions (`default_visibility`)

```toml
default_visibility = "owner"
```

With `"org"`, the default, everyone in your organization can read a new session. With `"owner"`, only the person it belongs to can, until they [share it](capture-rules.md#share-a-session). Admins and service tokens that can read everything still do.

This applies when nothing more specific sets the visibility. The upload, the credential it came with, and the source's own `visibility` all come first. `owner` is private only if the organization key is off, and `seshi config check` warns you if it's on.

## Which sessions are too short to store (`[filter]`)

Seshi skips a session until it holds a real exchange. The uploader sends it again as it grows.

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | `false` stores every session |
| `min_chars` | `500` | The fewest characters of text, tool input, and tool output |
| `require_user` | `true` | Needs a message from the user. `false` has no effect yet |
| `require_reply` | `true` | Needs a reply or a tool call. `false` has no effect yet |

The filter looks only at the first part of a session. Once Seshi has stored that, it stores everything that follows. A skipped upload gets `200` with `"status": "filtered"`. A source can have its own [`filter`](config-sources.md#settings-every-source-has).

## Size and load limits (`[limits]`)

A change here needs a restart.

| Key | Default | Description | Past it |
| --- | --- | --- | --- |
| `max_upload_bytes` | `"256MiB"` | One upload's transcript | `422 too_large` |
| `max_records` | `50000` | Records in one trace | Stored as several traces |
| `max_records_bytes` | `"32MiB"` | JSON size of one trace's records | Stored as several traces |
| `max_tool_chars` | `1048576` | Characters kept of one tool result or tool input. `0` for no limit, or at least `1024` | The middle is cut |
| `max_otlp_bytes` | `"64MiB"` | One OTLP request, as sent | `413` |
| `max_otlp_inflated_bytes` | `"256MiB"` | One OTLP request, after unzipping | `413` |
| `max_concurrent_ingest` | `8` | Uploads and OTLP requests at once, for each server. `0` for no limit | `429 ingest_busy` |
| `max_ingest_bytes` | `"512MiB"` | Memory those requests may hold together, for each server. `0` for no limit | `429 ingest_busy` |

- **When the server is busy,** clients wait and try again. `seshi upload` keeps trying for up to 30 minutes, and the background uploader comes back later. Raise the last two limits if the server has memory to spare. One request always gets in, whatever its size.
- **A cut tool result** keeps its beginning, its end, and its original size. Tool input is never cut below 20,000 characters, because redaction reads it. The limit applies to sessions stored after you change it, and not to OTLP spans.
- **If OTLP requests are too large,** configure your exporter to send [smaller batches](otlp.md#batch-size).

<details>
<summary>Uploads that can't be split</summary>

Seshi refuses these with `422 too_large` instead of storing them as several traces:

- One record that is larger than `max_records_bytes`.
- One model call whose records together are over a limit.
- An upload whose first trace would hold no reply.
- A write to a session whose beginning isn't stored, such as the first write of a fork, or a session whose first part model review kept out.

If the bucket fails halfway through a split upload, the finished traces stay, and sending the session again adds the rest.

The server also limits the size of a request before it reads the transcript, and answers `413`. The limit is `max_upload_bytes` plus 1 MiB for an NDJSON upload, and twice `max_upload_bytes` plus 1 MiB for a JSON one.

</details>

## How long to keep operational records (`[records]`)

The worker deletes old records every 6 hours. These settings never delete sessions.

| Key | Default | Description |
| --- | --- | --- |
| `dropped_retention` | `"30d"` | Records of sessions that model review kept out |
| `failed_retention` | `"30d"` | Records of items Seshi couldn't store |
| `health_retention` | `"90d"` | Daily counts for each source. Rounded up to whole days |

## Your own redaction rules (`[redaction]`)

| Key | Default | Description |
| --- | --- | --- |
| `packs` | `[]` | Paths of rule files, applied in order after the built-in rules |

```toml
[redaction]
packs = ["/etc/seshi/packs/acme.toml"]
```

Write full paths. Seshi reads a relative path from the folder the server was started in, not from the config file's folder.

The built-in rules always run. Seshi checks every pack at startup, on reload, and in `seshi config check`, including the test strings inside it. A pack with an error stops the server from starting. On reload, the old rules stay. [Write redaction rules](redaction-rules.md) explains how to write a pack, and [Redaction](redaction.md#apply-new-rules-to-stored-sessions) how to apply new rules to stored sessions.

## Background jobs (`[worker]`)

You rarely need to change these. A change needs a restart.

| Key | Default | Description |
| --- | --- | --- |
| `heartbeat_interval` | `"1m"` | How often the worker reports that it is alive. After three missed reports, it shows as `stopped` |
| `assembly_interval` | `"30s"` | How often to look for OTLP and Datadog sessions that are ready to store |
| `more_delay` | `"1s"` | The pause before a job continues when it has more to do. `0` for none |

## Keys for sealed secrets (`[secrets]`)

You need these only with `runtime_config = "store"`, when an admin saves source keys or review keys through the API. Seshi encrypts them with your key before it writes them to the bucket.

| Key | Default | Description |
| --- | --- | --- |
| `keys` | `{}` | Encryption keys, as `id = secret`, of 32 or more characters |
| `key_id` | The only key | Which key encrypts new secrets. Required if there is more than one |

A change needs a restart. Before you remove an old key, follow [Replace the encryption key](config-shared.md#replace-the-encryption-key), or Seshi can't read the secrets that it encrypted.
