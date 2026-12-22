# Capture rules for your organization

An admin can keep a repository out of Seshi for everyone, or store its sessions without their tool calls. You set the rule once on the server. Every laptop follows it, and so do the [Cursor Cloud](cursor-cloud.md) and [Devin Cloud](devin-cloud.md) sources.

> [!WARNING]
> These rules don't apply to sessions that arrive through OTLP, Datadog, an S3 bucket, or the Claude Compliance API. Those sessions don't name a repository, so Seshi has nothing to match.

```toml
[capture]
exclude = ["acme/payroll", "github.com/acme/hr-*", "~/clients/**"]
redact_tool_calls = ["acme/research"]
```

| You want to | Set |
| --- | --- |
| Never store sessions from a repository or folder | [`capture.exclude`](#keep-repositories-out-captureexclude) |
| Store the conversation, but no code or command output | [`capture.redact_tool_calls`](#store-sessions-without-tool-calls-captureredact_tool_calls) |
| Capture only your organization's repositories | `capture.remotes` in the [managed config](fleet.md#create-the-managed-config) on each laptop |
| Stop people from deleting sessions they uploaded | [`capture.allow_retract`](#let-people-take-sessions-back-captureallow_retract) |
| Rebuild stored sessions after an upgrade only when you start it | [`capture.rebuilds`](#rebuild-sessions-only-when-you-say-so-capturerebuilds) |

People can also set rules for their own laptop. [Choose what to capture](capture-rules.md) explains how all the rules combine.

## Keep repositories out (`capture.exclude`)

1. Add the repository to `exclude` in the server's config.
2. Check the file, and [reload](config.md#reloading) the server:

   ```sh
   seshi config check --config /etc/seshi/seshi.toml
   kill -HUP <pid>
   ```

3. On a laptop, run `seshi capture status` in the repository a few minutes later. It shows that capture is off, and that the rule came from the server.

From then on:

- **Laptops** don't upload sessions from that repository or folder. They ask the server for the list about every 5 minutes, and hold every upload until they have it once. People can add entries of their own, but can't remove yours.
- **The server** skips the repository when it reads Cursor Cloud and Devin Cloud. It also refuses any upload that names the repository, with `403 excluded`, which stops most uploads from a laptop with an old version or an old list. An upload names one remote, `origin` or else the first. If someone works in a fork and `origin` isn't on your list, a laptop like that can still get a session through. The server doesn't know a session's folder, so only laptops apply folder entries.

> [!IMPORTANT]
> A new entry doesn't delete sessions that are already stored. Remove those with `seshi sessions rm`.

If you remove an entry later, sessions that it kept out are not uploaded by themselves. See [Sessions that move between folders](capture-rules.md#sessions-that-move-between-folders).

## Store sessions without tool calls (`capture.redact_tool_calls`)

Seshi keeps prompts, replies, the names of tools, and whether each call worked. It replaces the text that went into a tool call and came out of it with `[redacted:tool-call]`, which removes file contents and command output.

Laptops do this before they upload. The server does it for Cursor Cloud and Devin Cloud. It also does it for laptops with an older Seshi, going by the one remote that an upload names. If a place is on both lists, `exclude` wins and nothing is stored.

A new entry applies to uploads from then on. It doesn't remove tool calls from sessions that are already stored, and neither does `seshi redact backfill`.

If you remove an entry later, Seshi can upload one of its sessions again with the tool calls in full, for example after an upgrade. If they must stay out, delete the sessions first.

An agent can still quote a file in its reply, and that text is stored. For some agents, Seshi can't remove tool calls, so it uploads nothing. [Store sessions without their tool calls](capture-rules.md#store-sessions-without-their-tool-calls) lists what is kept for each agent.

## Write an entry

Both lists take the same entries, and so do `capture.exclude` and `capture.redact_tool_calls` in the [CLI config](config-cli.md). Seshi ignores upper and lower case in repository names.

| Entry | What it matches |
| --- | --- |
| `acme/payroll` | That repository on any host. Not `acme/payroll-ui` |
| `payroll` | Any repository named `payroll`. Not an owner with that name |
| `github.com/acme/payroll` | The repository on that host only |
| `github.com/acme` | Every repository under `acme` on GitHub |
| `github.com/acme/hr-*` | `*` stands for any text within one part of the name |
| `gitlab.acme.com/**/secrets` | `**` stands for any number of parts, including none |
| `~/clients` | That folder and everything in it. Not `~/clients-old` |
| `~/work/**/private` | `~/work/private`, `~/work/a/private`, and so on |

- **An entry is a folder** if it starts with `/`, `~`, a drive such as `C:\`, or `\\server`. Anything else is a repository.
- **A repository matches by its git remotes.** One match is enough. You can also paste a remote's URL.
- **Empty entries,** and entries that start with `#`, are skipped.
- **An entry that could never match is an error.** Seshi refuses a URL with a password in it, a repository name with a space, and control characters. The message hides the password. On reload, the list you had stays in effect. The exception is `capture.redact_tool_calls` in the CLI config, which Seshi doesn't check.
- **Don't put a password or token in an entry.** Two kinds load even though they may hold one: a URL whose password contains a `/`, and a repository with only a user in front, such as `name@github.com/acme/app`. `seshi config check` warns about both in the server's lists. Every signed-in member's laptop can read those lists, so the server masks a credential before a host before it sends an entry; credentials in URL query parameters (such as `?token=…`) are not masked and remain as written.

<details>
<summary>How Seshi matches remotes, links, and worktrees</summary>

- Seshi compares remotes as `host/path`, without the scheme, user, port, or `.git`. It applies `insteadOf` rewrites from the repository's git config and from your own, but doesn't read files they include, or the system git config.
- Seshi follows symbolic links in a folder entry, up to the first wildcard.
- A git worktree or submodule outside its main checkout follows the entries for the checkout's folder too. The exception is a repository made with `git init --separate-git-dir`, whose worktrees match only by their own path.

</details>

## Let people take sessions back (`capture.allow_retract`)

When someone turns capture off for a session, their laptop [deletes the stored copy](capture-rules.md#take-a-session-back). To stop that, set `allow_retract = false`. The server then answers `403 retract_disabled`, and only an admin, or the owner after a new sign-in, can delete a session.

## Rebuild sessions only when you say so (`capture.rebuilds`)

When a new version of Seshi reads a format better, laptops [send their sessions in that format again](uploads.md#sessions-are-rebuilt-after-an-upgrade), and the server converts, redacts, and reviews each one from the start. With model review, or a tool that reads every stored session, that can cost a lot at once. To choose when it happens:

```toml
[capture]
rebuilds = "manual"
```

[Reload](config.md#reloading) the server. From then on, it tells laptops that no session needs a rebuild. When you want one, sign in as an admin and start it:

```sh
seshi admin rebuilds                       # each format, its version, and whether it rebuilds
seshi admin rebuilds start claude-code     # or: seshi admin rebuilds start --all
```

- **A rebuild covers the version that is current when you start it.** Laptops send that format's older sessions again after their next hourly check, spread over a day. When a later release changes the format again, its sessions wait until you start another rebuild.
- **Laptops need no update.** They only rebuild what the server lists.
- **People can still rebuild their own sessions** with `seshi capture resend`, and rebuilds that a laptop had queued before you changed the setting still go through.
- **Programs** can do the same with `GET` and `POST /v1/admin/rebuilds` and an admin token. See [Manage the server](http-api.md#manage-the-server).
- **In serverless mode,** laptops rebuild their own sessions whatever this says.

## Every `[capture]` key

These are the server's settings, and they take effect on reload.

| Key | Default | Description |
| --- | --- | --- |
| `exclude` | `[]` | Repositories and folders that are never stored |
| `redact_tool_calls` | `[]` | Repositories and folders stored without tool calls |
| `allow_retract` | `true` | Let a laptop delete the sessions it uploaded |
| `rebuilds` | `"automatic"` | `"manual"` rebuilds sessions after an upgrade only once an admin [starts it](#rebuild-sessions-only-when-you-say-so-capturerebuilds) |

Entries add up across the config file, [drop-in files](config-shared.md#add-settings-with-drop-in-files), and [the bucket](config-shared.md). An environment variable doesn't add to them.

> [!WARNING]
> `SESHI_CAPTURE__EXCLUDE` and `SESHI_CAPTURE__REDACT_TOOL_CALLS` replace the whole list. If you set one, repositories that only your files name are stored again.
