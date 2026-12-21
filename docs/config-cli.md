# CLI config

The `seshi` command and its capture hooks read `~/.config/seshi/config.toml`. You rarely need to write it yourself. `seshi login`, `seshi init --serverless`, and `seshi capture off` change it for you and keep the rest of the file.

```toml
server = "https://seshi.acme.internal"

[capture]
exclude = ["acme/payments", "~/clients"]

[labels]
team = "platform"
```

To check the file, and to see every setting and where it came from:

```sh
seshi config check --cli
seshi config show --cli --origin
```

If `XDG_CONFIG_HOME` is set, the file is `$XDG_CONFIG_HOME/seshi/config.toml`. On Windows, it's `%APPDATA%\seshi\config.toml`. A file with an error stops commands and pauses capture until you fix it.

## Settings

| Key | Default | Description |
| --- | --- | --- |
| `server` | None | Your team's Seshi server |
| `user` | Your git email, then your system username | The username to send with the shared organization key |
| `theme` | `"auto"` | Terminal colors: `"auto"`, `"dark"`, or `"light"` |
| `keychain` | `false` | `true` keeps credentials in your system's keychain. See [Where your credentials are kept](#where-your-credentials-are-kept) |
| `capture.enabled` | `true` | Capture sessions on this machine |
| `capture.paths` | `[]` | Turn capture on or off by folder. Each entry has a `path` and `capture = true` or `false` |
| `capture.exclude` | `[]` | Repositories and folders never to capture |
| `capture.redact_tool_calls` | `[]` | Repositories and folders to upload without tool calls |
| `capture.remotes` | `[]` | Capture only repositories with a matching git remote, such as `github.com/acme` |
| `labels` | None | [Labels](#label-your-sessions) for your sessions |
| `serverless`, `search` | None | [Serverless mode](#serverless-mode) |

Every setting has an [environment variable](config.md#environment-variables), such as `SESHI_SERVER` or `SESHI_CAPTURE__ENABLED`. A variable wins over the file.

## Choose what to capture

```toml
[[capture.paths]]
path = "~/clients/acme"
capture = false
```

`seshi capture off --path ~/clients/acme` writes the same rule. For `capture.paths`, the longest matching folder wins. The exclude and tool-call lists add to the ones your organization set on the server, so you can add entries but can't remove theirs. If a place is on both of your lists, it isn't captured.

[Choose what to capture](capture-rules.md) explains how the rules combine, and [Write an entry](config-capture.md#write-an-entry) shows what you can put in a list. `seshi config check --cli` reports a bad entry in `exclude`. It doesn't check `redact_tool_calls`, where a bad entry never matches, so run `seshi capture status` in the repository to see that it works.

## Label your sessions

Labels are names and values that Seshi stores with each session. Use them to search, or to tell another tool which project a session belongs to.

```toml
[labels]
team = "platform"
"dosu.project" = { env = "DOSU_PROJECT" }   # Read from the agent's environment

[[labels.paths]]
path = "~/code/monorepo/packages/billing"
"dosu.project" = "github.com/acme/billing"
```

```sh
seshi search "retry logic" --label team=platform
```

If a label is set in more than one place, Seshi uses the first of these:

1. `[[labels.paths]]`, with the longest matching folder first.
2. `[labels]` in this file.
3. `[labels]` in the repository's [`.seshi/config.toml`](#settings-for-one-repository-seshiconfigtoml).

If the variable that a label names isn't set, Seshi uses the next place.

- **Names** start with a lowercase letter or digit, and can contain lowercase letters, digits, `.`, `_`, and `-`, up to 64 characters.
- **Values** have 1 to 512 characters. The server redacts them like the rest of the session.
- **A session** has at most 32 labels.

Seshi skips a label that breaks these rules. `seshi config check --cli` and `seshi doctor` report it. Labels are set when Seshi first sees a session, and [don't change after that](uploads.md#labels).

## Settings for one repository (`.seshi/config.toml`)

Commit this file to a repository to set rules for everyone who works in it:

```toml
capture = false          # Never capture this repository
visibility = "owner"     # Sessions from here are private to the person who made them

[labels]
"dosu.project" = "github.com/acme/monorepo"
```

- **It can only make capture stricter.** `capture = true` and `visibility = "org"` have no effect.
- **It works only on branches that have the file.** On an older branch without it, your other rules apply.
- **`visibility` affects only sessions first uploaded after you add it.** Run `seshi unshare` on earlier ones.
- **Its labels must be plain text.** Seshi ignores `{ env = … }` here, so a repository you cloned can't read your variables.
- **If Seshi can't read the file,** or it is larger than 64 KiB, capture is off in that repository until someone fixes it.

## Where your credentials are kept

By default, your credentials are in `credentials.json`, beside `config.toml`. The file is plain text, and only your user can read it.

> [!WARNING]
> Keep `credentials.json` and `logins.json` private, and out of backups that others can read. `logins.json` holds the details of your sign-ins, which can include your identity provider's client secret.

### Use the system keychain

```toml
keychain = true
```

Seshi then saves new credentials in the macOS Keychain, Windows Credential Manager, or Linux Secret Service, under the name `seshi`. If the keychain can't store one, Seshi uses the file.

Credentials that are already in the file stay there. Sign in again to save new ones in the keychain. On macOS, you may have to allow access again after each upgrade.

### Turn the keychain off

`keychain = false`, or `SESHI_KEYCHAIN=false`, means Seshi never touches the keychain. Use it on servers and in CI. `seshi logout` then can't remove credentials that an older Seshi left in the keychain, and warns you. To remove them, run `SESHI_KEYCHAIN=true seshi logout` first.

<details>
<summary>Upgrading from a version that used the keychain</summary>

If you haven't set `keychain`, Seshi tries once to move each old credential from the keychain to the file. macOS may ask you to allow it. Seshi removes a credential from the keychain only after the file is safely written.

If a move fails, the original stays in the keychain, and Seshi warns you once. When the background uploader runs first, the warning is in its log. To fix it, do one of these:

- Sign in again with `seshi login`, `seshi init --serverless`, or `seshi review key set <provider>`.
- Unlock the keychain, delete `keychain-migration.json` beside `config.toml`, and run Seshi again. That file only records which moves Seshi has tried.

Keep `keychain-slots.json`. Seshi uses it to tell new keychain entries from old ones.

</details>

## Serverless mode

In [serverless mode](serverless.md), your machine writes to a shared bucket instead of a server. `seshi init --serverless` writes these sections:

```toml
[serverless]
url = "s3://acme-seshi/seshi"
region = "us-east-1"
owner = "alice"

[search]
enabled = true
scope = "visible"
```

Set `server` or `[serverless]`, not both.

| Key | Default | Description |
| --- | --- | --- |
| `serverless.url` | Required, unless `config` names a bucket | The bucket and prefix, as in [`store.url`](config-store.md) |
| `serverless.region`, `serverless.endpoint`, `serverless.account_id`, `serverless.account_name` | As for [`[store]`](config-store.md#every-store-key) | Where the bucket is |
| `serverless.owner` | `user`, then your system username | The folder your sessions go in. Seshi makes it lowercase. `seshi whoami` shows it |
| `serverless.config` | None | A server config on this machine, whose settings win over the ones in the bucket |
| `search.enabled` | The team's setting | Keep a search index on this machine |
| `search.scope` | `"visible"` | What to index. `"mine"` for your sessions, `"visible"` to add the ones shared with the organization, `"all"` for everything your key can read |

- **The bucket's keys** are kept with your [credentials](#where-your-credentials-are-kept). Without a saved key, Seshi looks in the same places as [a server does](config-store.md).
- **To search other people's private sessions,** set `scope = "all"` and add `--include-private` to the command. `seshi sessions ls` and `seshi sessions read` take the flag with any scope.
- **Changing `scope`** builds the index again.

<details>
<summary>Which server settings a laptop uses</summary>

Your machine does the server's work, so it uses the server's settings. It starts with the defaults, then applies `config/seshi.toml` from the bucket, the file in `serverless.config`, variables, and `--set`. Later ones win.

It ignores `[server]`, `[auth]`, `[secrets]`, `[worker]`, and `[[sources]]` everywhere. In the bucket's file, it also ignores `[store]`, `search.path`, `search.backend`, `[search.lance]`, `search.sql.members`, and `[search.sql.storage]`.

</details>

<details>
<summary>The old [local] section</summary>

`[local]` is the old name of `[serverless]`, and still works. `local.config` names a server config with the bucket and its keys, and `local.owner` is the owner. `seshi config check --cli` prints the new section to use instead, and `seshi init --serverless` replaces the old one.

</details>

## Settings from your organization

If your organization manages your machine, a file from your admin adds to yours. It decides the server and `capture.remotes`, and its exclude lists add to your own. You can override the rest. `seshi config show --cli --origin` shows which file each setting came from. For admins, [Roll out Seshi with MDM](fleet.md) explains how to set it up.
