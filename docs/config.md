# Configuration

A Seshi server reads its settings from one TOML file, from environment variables, and from flags. This page explains which one wins, how to check what your server will use, and where each setting is documented.

The `seshi` command on each laptop has its own, smaller file. See [CLI config](config-cli.md).

## Check and show your config

Start from the commented [example config](../seshi.example.toml), and check it before you start the server:

```sh
seshi config check --config seshi.toml
```

A valid file prints `ok:` and its path. Otherwise Seshi lists every problem with the setting, the reason, and the file, and exits with code `3`:

```text
error: auth.tokens."alice@acme.com": environment variable ALICE_TOKEN is not set (in …/seshi.toml)
```

To see every setting Seshi ends up with, and where it came from:

```sh
seshi config show --config seshi.toml --origin
```

```text
store.url = "s3://acme-seshi/prod"  # file …/seshi.toml
auth.tokens."alice@acme.com" = "<secret: env ALICE_TOKEN>"  # file …/seshi.toml
```

- **`check` also warns** about settings that are risky or do nothing, and lists every model provider that a review policy sends sessions to.
- **`check` doesn't contact your bucket.** Once `seshi admin init` or the server has set the bucket up, `seshi doctor --config seshi.toml` tests the connection, the credentials, and the search index.
- **`check` doesn't read** a review policy's `prompt_file`, or settings [kept in the bucket](#runtime-config-in-the-bucket-serverruntime_config--store). A mistake there can still stop the server.
- **`show` hides secrets,** except `auth.oidc.client_secret`, which the server [gives to anyone who asks](config-server.md). It usually doesn't need to read one, so you can run it on a machine that doesn't have them. If your settings are kept in the bucket, it needs the bucket's credentials.
- **`show` masks a credential** in a URL or a repository entry, so `https://user:token@host/path` prints as `https://***@host/path`. It prints one written anywhere else, such as in a URL's query, as it is.

Both commands take `--json`, `--set path=value`, and `--cli` for the CLI's config.

## Find a setting

These are the sections of the server's file. Some take effect when you [reload](#reloading) the server, and the others need a restart.

| Section | What it sets | Takes effect after |
| --- | --- | --- |
| [`[server]`](config-server.md#address-and-process-server) | Address, roles, shutdown, and how settings are reloaded | Restart |
| [`[store]`](config-store.md) | The bucket, and how Seshi signs in to it | Restart |
| [`[auth]`](config-server.md#who-can-sign-in-auth) | Tokens, the shared organization key, and sign-in with your identity provider | Restart |
| [`[secrets]`](config-server.md#keys-for-sealed-secrets-secrets) | Keys that encrypt the secrets Seshi keeps in the bucket | Restart |
| [`default_visibility`](config-server.md#who-can-read-new-sessions-default_visibility) | Whether your organization can read a new session | Reload |
| [`[filter]`](config-server.md#which-sessions-are-too-short-to-store-filter) | Which short sessions Seshi skips | Reload |
| [`[limits]`](config-server.md#size-and-load-limits-limits) | How large and how many uploads the server accepts | Restart |
| [`[records]`](config-server.md#how-long-to-keep-operational-records-records) | How long Seshi keeps records of drops, failures, and health | Reload |
| [`[redaction]`](config-server.md#your-own-redaction-rules-redaction) | Your own redaction rules | Reload |
| [`[review]`](config-review.md) | Model review of sessions before they are stored | Reload |
| [`[[sources]]`](config-sources.md) | Sessions the server imports itself, such as from Datadog or a bucket | Reload |
| [`[capture]`](config-capture.md) | Repositories and folders that nobody may upload, and when sessions are rebuilt after an upgrade | Reload |
| [`[search]`](config-search.md) | The search index and SQL queries | Restart |
| [`[worker]`](config-server.md#background-jobs-worker) | How often background jobs run | Restart |

An unknown setting is an error, so a typo stops the server instead of being ignored. For completion and checks in your editor, put `#:schema ./spec/config.schema.json` on the first line. Taplo and Even Better TOML read it.

## Where settings come from

If a setting is in more than one place, the one highest in this list wins:

| Place | Details |
| --- | --- |
| Flags | `--listen`, `--roles`, and `--set path=value` for any setting |
| Environment variables | [`SESHI_…`](#environment-variables) |
| The config file | One TOML file. Files in a [`seshi.d/` folder](config-shared.md#add-settings-with-drop-in-files) beside it can add sources, rule packs, and capture rules |
| The bucket | Only if you [turn it on](#runtime-config-in-the-bucket-serverruntime_config--store) |
| Defaults | Listed with each setting |

Seshi reads the first config file it finds:

1. `--config <file>`. The file must exist.
2. `SESHI_CONFIG`. The file must exist.
3. `./seshi.toml`, for `seshi serve` only.
4. `/etc/seshi/seshi.toml`.

With no file at all, Seshi uses environment variables and defaults.

> [!IMPORTANT]
> Only `seshi serve` reads `./seshi.toml` unasked. Every other command needs `--config ./seshi.toml` or `SESHI_CONFIG`, and prints a hint if you leave it out. A config file can name local files and variables to read secrets from, so a repository you cloned could otherwise make Seshi send yours to its own bucket.

## Reloading

You can change most data settings while the server runs. Edit the file, check it, and tell the server to read it again:

```sh
seshi config check --config /etc/seshi/seshi.toml
kill -HUP <pid>                          # or: docker kill --signal HUP <container>
```

You can also call `POST /v1/admin/reload` with a token that has the `sources:admin` scope, which returns the result. To reload on every change, set `server.watch_config = true`. Seshi then watches the config file, its drop-ins, rule packs, and review prompt files, and reloads one second after the last change.

- **If anything is wrong, nothing changes.** The server keeps its running settings and logs the errors. The API answers `422 reload_rejected`.
- **Settings that need a restart wait for one.** Seshi applies the rest and lists the waiting ones in `restart_required`.
- **Sources keep their place.** New ones start, removed ones stop, and changed ones restart. A source you remove and add back continues where it stopped. To read older data again, use [`seshi reprocess`](cli-admin.md#seshi-reprocess).
- **New redaction rules and review prompts apply to new uploads.** To apply new redaction rules to sessions that are already stored, run `seshi redact backfill`. It doesn't run model review, so a new prompt doesn't change them.
- **A server started without a config file has nothing to reload.** The API answers `409 not_reloadable`, unless its settings are kept in the bucket.

`GET /v1/admin/reload` returns the last result. Its `generation` starts at `1` and goes up each time a reload changes something, so a script that writes the config can wait for it.

## Environment variables

Every setting has a variable. Start with `SESHI_`, write the path in capitals, and put `__` between levels:

| Setting | Variable |
| --- | --- |
| `[store] url` | `SESHI_STORE__URL` |
| `[auth.oidc] issuer` | `SESHI_AUTH__OIDC__ISSUER` |
| `[auth.tokens] alice` | `SESHI_AUTH__TOKENS__ALICE` |
| `api_key` of the source `datadog-prod` | `SESHI_SOURCES__DATADOG_PROD__API_KEY` |

> [!WARNING]
> A list set by a variable or by `--set` replaces the whole list. `SESHI_CAPTURE__EXCLUDE=acme/one` drops every entry in your config file, its drop-ins, and the bucket, so repositories you excluded there are stored again.

- **Lists** are separated by commas, as in `SESHI_SERVER__ROLES=api,worker`. A value that starts with `[` is read as a JSON array.
- **Names you choose,** such as an owner in `[auth.tokens]`, match the key in your file in capitals, with `_` for any other character. `alice.smith@acme.com` becomes `ALICE_SMITH_ACME_COM`. If no key matches, Seshi adds a new one in lowercase.
- **Sources** must be declared in a file. A variable can then change one field, by the source's `id`.
- **Secrets** can come from a file, with `__FILE` at the end of the name, as in `SESHI_AUTH__SESSION_KEYS__K1__FILE=/run/secrets/session-key`. `__ENV` names another variable to read.
- **An empty variable** counts as unset.
- **An unknown `SESHI_…` variable** is an error, like an unknown setting.

The `seshi` binary doesn't read `.env` files. Export the variables, or let Docker Compose pass the file to the container.

<details>
<summary>Variables that aren't settings</summary>

Seshi reads these for other purposes, so they are never reported as unknown:

| Variable | What it does |
| --- | --- |
| `SESHI_CONFIG` | The config file to read |
| `SESHI_NO_SYSTEM_CONFIG` | `1` skips `/etc/seshi/seshi.toml` |
| `SESHI_MANAGED_CONFIG` | Reads the [managed config](fleet.md) from another path, for testing |
| `SESHI_TOKEN` | A token for `seshi mcp`, or for a local server when `SESHI_SERVER` points to it. The CLI ignores it for any other server |
| `SESHI_LOCAL_DIR`, `SESHI_LOCAL_INSTANCE` | Used by `seshi local` |
| `SESHI_SESSION_ID`, `SESHI_AGENT`, `SESHI_NO_UPLOADER`, `SESHI_CLOUD_HOOKS` | Used by the capture hooks |

The server ignores the CLI's variables, such as `SESHI_SERVER` and `SESHI_USER`, and the CLI ignores the server's.

</details>

## Keep secrets out of the file

Any secret can be written as text, or name a variable or a file to read it from. That lets you commit `seshi.toml`:

```toml
[store.credentials]
access_key_id = { env = "AWS_ACCESS_KEY_ID" }
secret_access_key = { file = "/run/secrets/bucket-key" }
```

Seshi reads the secrets when it starts and on each reload. A variable that isn't set, or a file that is missing or empty, is an error that names the setting. Seshi drops one line break from the end of a file, so remove any extra ones yourself.

Give your own variables names that don't start with `SESHI_`. The server accepts one that its config names, but commands that read the CLI's config, such as `seshi admin config pull`, stop with an error while it is set.

If your config file holds a secret as text and other users on the machine can read it, Seshi warns you. Protect the file and the server's environment as carefully as the bucket's own keys.

## Durations and sizes

| Kind | Units | Examples |
| --- | --- | --- |
| Duration | `ms`, `s`, `m`, `h`, `d`, `w` | `"30s"`, `"7d"`. A plain number is milliseconds |
| Size | `B`, `KB`, `MB`, `GB`, `KiB`, `MiB`, `GiB` | `"32MiB"`. A plain number is bytes |

Use whole numbers, and write size units in the case shown.

## `[store]`

`store.url` is the one setting every server needs. It names a bucket that already exists:

```toml
[store]
url = "s3://acme-seshi/prod"
region = "us-east-2"
```

Use `s3://` for Amazon S3 and compatible stores, `r2://` for Cloudflare R2, `az://` for Azure, `gs://` for Google Cloud, or `file:///path` for a folder. On a cloud host, Seshi can use the host's own role instead of keys. [Storage settings](config-store.md) lists every key, the permissions Seshi needs, and the credentials it tries for each provider.

## Runtime config in the bucket (`server.runtime_config = "store"`)

By default, settings come only from files, variables, and flags, and no API call can change them. If several servers share one bucket and no disk, set `server.runtime_config = "store"`. An admin can then change sources, redaction, review, capture rules, and other data settings through the API, and every server picks them up in about 10 seconds.

Files still win. The API can't change a setting that a server's own file, variable, or flag sets. [Shared settings](config-shared.md) explains how to turn this on, what you can change, and how Seshi keeps secrets in the bucket.

## Credential storage

On a laptop, `seshi login` keeps your credentials in `credentials.json`, beside the CLI's `config.toml`. The file is plain text that only your user can read. To use your system's keychain instead, set `keychain = true` in the CLI config.

Keep both `credentials.json` and `logins.json` out of backups that others can read. [Where your credentials are kept](config-cli.md#where-your-credentials-are-kept) explains the keychain, and how older logins move out of it.
