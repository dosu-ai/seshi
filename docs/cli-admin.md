# Admin command reference

These `seshi` commands run a server, manage a bucket, and look after a team. The [CLI reference](cli.md) has the everyday commands, the options that work everywhere, and what each [exit code](cli.md#exit-codes) means.

## Commands

### Run a server

| Command | What it does |
| --- | --- |
| [`seshi serve`](#seshi-serve) | Runs the HTTP API and the background worker |
| [`seshi healthcheck`](#seshi-healthcheck) | Asks a running server if it is up |
| [`seshi config`](#seshi-config) | Checks a config, or shows where each value came from |
| [`seshi workers status`](#seshi-workers-status) | Shows whether background jobs are working |

### Manage people and access

| Command | What it does |
| --- | --- |
| [`seshi admin init`](#seshi-admin-init) | Makes the first admin token and organization key |
| [`seshi invite`](sign-in.md#invite-a-teammate) | Makes a link that sets up one teammate |
| [`seshi tokens`](#seshi-tokens) | Lists, makes, and revokes tokens |
| [`seshi managed`](#seshi-managed) | Sets up many machines through MDM |

### Look after stored sessions

| Command | What it does |
| --- | --- |
| [`seshi admin config`, `mode`, `layout`](#seshi-admin-config-mode-and-layout) | Changes settings kept in the bucket |
| [`seshi admin rebuilds`](#seshi-admin-rebuilds) | Shows and starts rebuilds of stored sessions after an upgrade |
| [`seshi sync`](#seshi-sync) | Runs a source or a background job once, and shows what failed |
| [`seshi reprocess`](#seshi-reprocess) | Reads a source's sessions again |
| [`seshi redact`](#seshi-redact) | Tests redaction rules, and applies them to stored sessions |
| [`seshi review`](#seshi-review) | Tests a model review policy |
| [`seshi store check`](#seshi-store-check) | Looks for damage in a bucket |

## Which config these commands use

Commands that work on a server's bucket need the server's config. Pass it with `--config <file>`, or set `SESHI_CONFIG`. Otherwise they use `/etc/seshi/seshi.toml`. `--set path=value` changes one setting for this run, and you can repeat it.

`seshi serve` also uses a `seshi.toml` in the current folder. The other commands don't, so that running one inside a repository you don't trust can't load its config. They tell you when they skipped one.

Some commands don't need that file:

- **`workers status`, and `sync status`, `failed`, and `dropped`,** can ask a running server. Sign in to it as an admin, and add `--server <url>`.
- **`tokens`, `invite`, and `admin rebuilds`** always ask the server you are signed in to.
- **`store check`, and `admin mode`, `layout`, and `config`,** use the bucket in your own [CLI config](config-cli.md#serverless-mode) if you are in serverless mode and pass no `--config`.

## `seshi serve`

```text
seshi serve [--config <file>] [--listen <host:port>] [--roles api,worker] [--set path=value]…
```

| Option | What it does |
| --- | --- |
| `--listen <host:port>` | The address to listen on. The default is `:7200` |
| `--roles <roles>` | `api`, `worker`, or both, which is the default ([Roles and background work](server.md#roles-and-background-work)) |

It exits with `3` if the config is invalid or the address is in use. Send it `SIGHUP` to [reload the config](config.md#reloading).

## `seshi healthcheck`

```text
seshi healthcheck [--url <url>] [--config <file>] [--json]
```

This calls `/healthz` and gives up after 3 seconds, with exit code `7`. Without `--url`, it finds the server's address the way the server does, including from `seshi.toml` in the current folder.

## `seshi config`

```text
seshi config check [--cli] [--config <file>] [--json] [--set path=value]…
seshi config show  [--cli] [--config <file>] [--origin] [--json] [--set path=value]…
```

`check` exits with `0` if the server can start with this config, and `3` if it can't. With `--json`, it prints its report to standard output either way. `show` prints every value, and `--origin` adds the file or variable each one came from. `--cli` looks at your CLI config instead of a server's. See [Check and show your config](config.md#check-and-show-your-config).

## `seshi workers status`

```text
seshi workers status [--config <file>] [--set path=value]… [--server <url>] [--json]
```

It exits with `8` if the worker has stopped, if several are running, or if a job's last run failed. A bucket that never had a worker exits with `0`. In serverless mode there are no workers, and it exits with `3`. [Background work](server-jobs.md) explains the output.

## `seshi admin init`

```text
seshi admin init [--config <file>] [--set path=value]… [--owner <id>] [--force] [--rotate-org-key]
                 [--secrets-to <url>] [--json]
seshi admin init --store <url> [--region <r>] [--owner <id>] [--secrets-to <url>] [--json]
```

This prints an admin token and the organization key **once**. Save both.

| Option | What it does |
| --- | --- |
| `--store <url>` | First writes a starter config to `./seshi.toml`, or to the file in `--config`. It won't replace a file |
| `--owner <id>` | The username the admin token acts as. The default is `admin` |
| `--secrets-to <url>` | Saves them to `file:///path` or `aws-sm://<secret>[?region=r]`, and doesn't print them |
| `--force` | Makes another admin token |
| `--rotate-org-key` | Replaces the organization key |

> [!WARNING]
> `--rotate-org-key` cancels the current key. Everyone who signed in with it has to sign in again, and their uploads wait until they do.

It exits with `6` if the bucket already has an admin token. With `--json`, it prints `{"admin": {"id", "owner", "token"}, "org_key": {"id", "token"}, "revoked": […]}`. See [Sign-in and access](server-access.md).

## `seshi tokens`

```text
seshi tokens ls [--owner <id>] [--kind <kind>] [--all]
seshi tokens create org|admin|device|service [--owner <id>] [--service <name>] [--scope <s>]…
                    [--visibility org|owner] [--expires <30d|date>] [--label <text>]
seshi tokens revoke <id>
seshi tokens revoke --owner <id> [--kind <kind>]
```

Each one also takes `--server` and `--json`. You need to be signed in as an admin.

`ls` lists tokens that still work. `--all` adds the ones that were used, revoked, or have expired. `create` prints the token once.

| Kind | Who it is for | Expires after |
| --- | --- | --- |
| `device` | One person's machine. Uploads as them, and reads only their sessions | 90 days |
| `service` | A program. Reads everyone's sessions, or writes as one source | Never |
| `admin` | An admin | Never |
| `org` | Everyone who shares the organization key | Never |
| `invite` | A new teammate. Made by [`seshi invite`](sign-in.md#invite-a-teammate) | 7 days |

`--expires` sets another date for any of them. An invite lasts 30 days at most. On a server with no identity provider, the device token that an invite gives never expires.

Give a `service` token its permissions with `--scope`:

| Scope | What it allows |
| --- | --- |
| `sessions:read`, `search` | Read and search every session, including private ones. A service token has both by default |
| `sessions:write` | Upload as the source that `--service` names, and read what that source uploaded. The source has to be in the server's config |
| `sql` | Run SQL queries. In Seshi 0.63.0 the CLI refuses this scope, so [use the API](sql.md#who-can-run-sql) |

A service token can read or write, but not both.

```sh
seshi tokens create service --service ci --scope sessions:write --label CI
```

> [!WARNING]
> Without `--scope`, a service token can read every session on the server. Don't put one in CI or on a laptop.

## `seshi managed`

```text
seshi managed install --config <managed.toml> [--org-key <file>] [--bin <path>] [--dry-run] [--json]
seshi managed uninstall [--json]
seshi managed reconcile [--dry-run] [--quiet] [--json]
seshi managed status [--json]
```

| Subcommand | Run it as | What it does |
| --- | --- | --- |
| `install`, `uninstall` | root or SYSTEM | Adds or removes the managed config and the login entry for every user |
| `reconcile` | Each user | Sets up that user's agents. The login entry runs it |
| `status` | Each user | Checks that this machine follows the managed config |

`uninstall` leaves each user's hooks in place. Have each user run `seshi capture uninstall --service` before you delete the program.

`install` and `uninstall` exit with `5` if you aren't root. `install` exits with `3` if another user could change the program or its folder. `reconcile` exits with `2` if you run it as root. `status` exits with `8` if something is missing. See [Fleet deployment](fleet.md).

## `seshi admin config`, `mode`, and `layout`

```text
seshi admin config pull [<folder>]
seshi admin config push [<folder>] [--dry-run]
seshi admin mode server|serverless
seshi admin layout --min-version <v> | --clear-min-version
```

| Subcommand | What it does |
| --- | --- |
| `config pull` | Downloads the bucket's [shared settings](serverless-admin.md#change-shared-settings) to `seshi-config`, or the folder you name |
| `config push` | Checks them and uploads them. Exits with `6` if someone changed them since you pulled |
| `mode` | Records whether the bucket is used [by a server or directly](serverless-migrate.md) |
| `layout` | Sets the oldest Seshi version that can [write to the bucket](serverless-admin.md#require-a-newer-version-of-seshi) |

`push` refuses a file with a secret written in it. Refer to a secret by name instead ([Keep secrets out of the file](config.md#keep-secrets-out-of-the-file)).

## `seshi admin rebuilds`

```text
seshi admin rebuilds [--server <url>] [--json]
seshi admin rebuilds start --all | <format>… [--server <url>] [--json]
```

Without `start`, this lists each format the server reads, its current version, and whether laptops rebuild its older sessions (`open`). `start` starts a rebuild of the formats you name, or of every format with `--all`, at their current versions. You need to be signed in as an admin. See [Rebuild sessions only when you say so](config-capture.md#rebuild-sessions-only-when-you-say-so-capturerebuilds).

It exits with `1` and starts nothing if the server doesn't read a format you name. In serverless mode it exits with `3`. With `--json`, both print what `GET /v1/admin/rebuilds` returns.

## `seshi sync`

```text
seshi sync run <source> [--force] [--json]
seshi sync assemble [--json]
seshi sync prune [--json]
seshi sync search [--json]
seshi sync status [<source>] [--days N] [--json]
seshi sync failed <source> [--since <time>] [--limit N] [--json]
seshi sync dropped <source> [--since <time>] [--limit N] [--json]
```

Each one also takes `--config` and `--set`. The last three take `--server` instead.

| Subcommand | What it does |
| --- | --- |
| `run` | Reads a source once. `--force` also runs a source that has `enabled = false` |
| `assemble` | Turns spans that have gone quiet into sessions |
| `prune` | Deletes old records of drops, failures, and source health |
| `search` | Updates a [shared LanceDB index](search-lancedb.md) once |
| `status` | Shows how far each source has read, with counts for the last 7 days, or `--days` |
| `failed`, `dropped` | Lists sessions that couldn't be stored, or that model review dropped. 50 at a time unless you set `--limit` |

A running worker does the first four by itself. Run them from cron if you [have no worker](server-jobs.md#run-the-jobs-from-cron).

- **`run`** exits with `4` for a source that isn't in the config, and `6` if something else is reading it.
- **`search`** exits with `3` if a worker is running, or if the index isn't LanceDB.
- **In serverless mode,** only `prune`, `failed`, and `dropped` work. The others exit with `3`.

## `seshi reprocess`

```text
seshi reprocess --source <id> [--since <time>] [--dry-run] [--run] [--json]
                [--config <file>] [--set path=value]…
```

This moves a source back, so that the worker reads its sessions again. `--since` says how far, `--dry-run` shows where that is, and `--run` reads at once. Without `--since`, it goes back to the start and reads everything again. Always set `--since` for a [Cursor Cloud](cursor-cloud.md) source. It works only while the other service still has the sessions.

For sessions that people uploaded, run [`seshi capture resend`](backfill.md#send-a-session-again) on the machine that sent them.

## `seshi redact`

```text
seshi redact test [<file> | -] [--pack <file>]… [--config <file>] [--set path=value]…
                  [--agent <format> | --text] [--field text|tool_input|tool_output] [--print] [--json]
seshi redact backfill (--since <30d|time> | --all) [--owner <id>]… [--dry-run] [--limit N]
                      [--as <owner>] [--json] [--config <file>] [--set path=value]…
seshi redact sweep [--owner <id>]… [--dry-run] [--json] [--config <file>] [--set path=value]…
```

| Subcommand | What it does |
| --- | --- |
| `test` | Shows what your rules match in a file, without printing the matches. Runs on your machine and sends nothing |
| `backfill` | Applies the current rules to stored sessions |
| `sweep` | Deletes leftover trace files more than an hour old |

> [!CAUTION]
> `backfill` rewrites stored sessions and can't be undone. Run it with `--dry-run` first.

- **`test`** exits with `1` if one of a rule's own tests fails, `3` if a rule pack is invalid, and `4` if a file doesn't exist. `--print` shows the redacted text, which can still hold a secret that no rule matched.
- **`backfill`** exits with `8` if a session failed or changed while it ran. Run it again. It skips the sessions that are done.
- **`sweep`** exits with `1` if it couldn't finish a session.

[Trying and applying rules](redaction.md#trying-and-applying-rules) explains each option.

## `seshi review`

```text
seshi review eval [--policy <id>] [--fixtures <file or folder>] [--config <file>] [--set path=value]… [--json]
seshi review key set <provider> [--key -]
```

| Subcommand | What it does |
| --- | --- |
| `eval` | Runs a [model review](model-review.md) policy on sessions with known answers. It calls your provider, which can cost money |
| `key set` | Saves a provider's key on this machine, for [serverless mode](serverless-admin.md#set-up-model-review-keys) |

`eval` exits with `8` if an answer was wrong or private text got through, `3` if the config has no policy, and `4` if it can't find the policy or your test file.

`key set` asks for the key in a terminal. With `--key -`, it reads standard input. It refuses a key written in the command.

## `seshi store check`

```text
seshi store check [--owner <id>]… [--json] [--config <file>] [--set path=value]…
```

This reads the bucket and compares it with the [storage layout](../spec/layout.md). It changes nothing. It exits with `8` if it finds an error. See [Check the bucket for damage](server-jobs.md#check-the-bucket-for-damage).
