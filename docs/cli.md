# CLI reference

This page lists the `seshi` commands you run on your own machine, with every option and exit code. Commands that run or manage a server are in the [Admin command reference](cli-admin.md).

`seshi --help` lists every command, and `seshi <command> --help` shows one command's options. `hook` and `statusline` have no help of their own, because your tools run them.

## Commands

### Set up and sign in

| Command | What it does |
| --- | --- |
| [`seshi setup --local`](#seshi-setup) | Captures your sessions into a folder on this machine |
| [`seshi login`](sign-in.md), `logout`, `whoami` | Signs in to a server, signs out, and shows who you are |
| [`seshi join <link>`](sign-in.md#join-with-an-invite) | Joins a team with an invite |
| [`seshi init --serverless`](#seshi-init) | Sets this machine up to write to a shared bucket |
| [`seshi local`](local-sandbox.md) | Runs a private sandbox |

### Capture and upload

| Command | What it does |
| --- | --- |
| [`seshi capture`](#seshi-capture) | Installs hooks in your agents, shows their status, pauses capture, and sets rules |
| [`seshi upload`](#seshi-upload) | Sends past sessions, or transcript files |
| [`seshi doctor`](#seshi-doctor) | Checks that your sessions were captured and stored |
| [`seshi explore`](#seshi-explore) | Opens a page on your machine to look at sessions and costs |

### Read and share sessions

| Command | What it does |
| --- | --- |
| [`seshi search`](#seshi-search) | Searches the sessions you can read |
| [`seshi sessions`](#seshi-sessions) | Lists, reads, exports, and deletes sessions |
| [`seshi share`, `seshi unshare`](#seshi-share-and-unshare) | Shares a session with your team, or makes it private |
| [`seshi sql`](#seshi-sql) | Runs one read-only query |
| [`seshi mcp`](#seshi-mcp) | Lets your coding agent search and read sessions |
| [`seshi normalize`](#seshi-normalize) | Prints a transcript as Seshi would store it |

### Run by your agents

You rarely run these yourself: [`seshi hook`, `seshi daemon`, and `seshi statusline`](#hook-daemon-and-statusline).

## Options that work everywhere

| Option | What it does |
| --- | --- |
| `--json` | Prints one JSON document. Every command takes it except `serve`, `hook`, `explore`, `mcp`, `local exec`, and `local logs` |
| `--no-color` | Turns color off |
| `--help` | Shows the command's usage |

`seshi --version` prints the installed version.

**Output.** Results go to standard output. Warnings, prompts, and progress go to standard error, so you can pipe the results. With `--json`, a failure prints `{"error": {"code", "message"}}` to standard error.

**Color.** Seshi leaves color out when the output isn't a terminal, and when `NO_COLOR` is set. It picks a light or dark theme from your terminal. To choose one, set `theme` in the [CLI config](config-cli.md) or `SESHI_THEME` to `light` or `dark`.

**Control characters.** In text from a session, Seshi prints control characters as `�`, so a transcript can't send commands to your terminal. `--json` escapes them instead.

## Exit codes

These don't change between versions, so scripts can rely on them.

| Code | Name | Meaning |
| --- | --- | --- |
| `0` | `ok` | It worked |
| `1` | `failure` | Something failed that has no code of its own |
| `2` | `usage` | A wrong command, option, or argument |
| `3` | `config` | The configuration is invalid, or doesn't allow this command |
| `4` | `notFound` | The session, file, or source doesn't exist |
| `5` | `auth` | You aren't signed in, or your credential doesn't allow this |
| `6` | `conflict` | Something else changed or already exists |
| `7` | `unavailable` | Seshi can't reach the server or bucket, or it is too busy |
| `8` | `attention` | The command ran and found a problem for you to look at |
| `9` | `notImplemented` | This version, or this server, doesn't have that feature |
| `130` | | You pressed `Ctrl-C` during `seshi upload` |

## `seshi setup`

```text
seshi setup --local [--yes] [--backfill <30d|all> | --no-backfill] [--json]
```

This shows which files it would change and where your sessions would go. It changes nothing until you add `--yes`. Then it creates `~/.local/share/seshi/store` and installs hooks in every agent it finds. If you already use [serverless mode](serverless.md), it keeps your bucket.

`--backfill` and `--no-backfill` answer the question about [past sessions](backfill.md#upload-during-setup) in advance.

With `--yes`, it exits with `4` if it finds no agents, `6` if you already use a server, and `3` if it can't use the store. `seshi local capture` is an old name for this command.

## `seshi init`

```text
seshi init --serverless --url <url> [--owner <id>] [--key-from-env] [--admin]
           [--region <r>] [--endpoint <url>] [--account-id <id>] [--account-name <name>] [--json]
```

| Option | What it does |
| --- | --- |
| `--url <url>` | The bucket and an optional prefix, starting with `s3://`, `r2://`, `az://`, `gs://`, or `file://` |
| `--owner <id>` | The name to store your sessions under. By default, `user` from your CLI config, then your system username |
| `--key-from-env` | Saves the bucket key it finds in environment variables, without asking |
| `--admin` | Also writes the bucket's first [shared settings](serverless-admin.md#change-shared-settings), if there are none |
| `--region`, `--endpoint` | For `s3://` |
| `--account-id` | For `r2://` |
| `--account-name` | For `az://` |

Before it saves anything, Seshi tests that the bucket supports the conditional writes it needs. It exits with `3` if not. If your CLI config names a server, this replaces it, with a warning. See [Serverless mode](serverless.md).

## `seshi capture`

```text
seshi capture install [<agent>…] [--service] [--command <program>] [--dry-run]
seshi capture uninstall [<agent>…] [--service] [--command <program>] [--keep-command <program>…]
seshi capture install claude-code --cloud [--server <url>] [--repo <folder>] [--dry-run]
seshi capture uninstall claude-code --cloud [--repo <folder>]
seshi capture status [--session [<id>]] [--agent <agent>]
seshi capture pause [<duration>]
seshi capture resume
seshi capture off|on [--session [<id>]] [--agent <agent>]
seshi capture off|on --path <folder>
seshi capture resend --all | --session [<id>] [--agent <agent>] [--release]
```

| Subcommand | What it does |
| --- | --- |
| `install`, `uninstall` | Adds or removes Seshi's hooks. Without agent names, that is [every agent it finds](capture-agents.md) |
| `status` | Shows whether capture is on here, what is waiting to upload, and any problem |
| `pause`, `resume` | [Pauses capture](capture-rules.md#pause-capture), for a time such as `2h` or until you resume |
| `off`, `on` | Turns capture off or on for a session, a folder, or this whole machine |
| `resend` | [Uploads stored sessions again](backfill.md#send-a-session-again), from the start |

| Option | What it does |
| --- | --- |
| `--dry-run` | Lists the files `install` would change, and changes nothing |
| `--service` | Adds or removes a system service that [keeps the uploader running](capture-agents.md#keep-the-uploader-running) |
| `--command`, `--keep-command` | For running Seshi [through a wrapper](capture-agents.md#run-seshi-through-a-wrapper) |
| `--cloud` | Commits hooks to a repository for [Claude Code cloud sessions](claude-code-cloud.md) |
| `--session [<id>]` | One session. Without an ID, the one you are in |
| `--release` | Sends a [held session](capture-rules.md#held-sessions) from where its folder is now |

> [!CAUTION]
> `seshi capture off --session` also deletes what the session has already uploaded. So does `seshi capture off --agent <agent>`, which acts on that agent's current session and doesn't turn the agent off.
>
> To stop uploading and keep what is stored, use `pause`. It stops every session Seshi has seen on this machine, and those stay stopped after you resume.

`status` exits with `8` when there is a problem with your sign-in, uploads, or config. It exits with `0` when a session is held or a server refused to delete one, so read its output for those. `install` exits with `4` if it finds no agents. `resend` exits with `6` if a session can't be sent again.

## `seshi upload`

```text
seshi upload <path>… [--agent <agent>] [--in <folder>] [--private] [--json]
seshi upload (--since <age|time> | --all) [--agent <agent>] [--in <folder>] [--limit <n>]
             [--private] [--dry-run] [--json]
```

| Option | What it does |
| --- | --- |
| `--since <age\|time>` | Sessions from an age, such as `7d`, or a time, such as `2026-11-01T10:00:00Z`, until now |
| `--all` | Every past session of your installed agents |
| `--agent <agent>` | Only this agent's sessions |
| `--in <folder>` | Only sessions that worked in this folder and nowhere else |
| `--limit <n>` | Only the `n` most recently active sessions that aren't stored yet |
| `--private` | Stores them as [private](capture-rules.md#keep-sessions-private) |
| `--dry-run` | Counts them and sends nothing |

It exits with `1` if a session was refused, `3` if your configuration stops uploads, `5` if you need to sign in, and `7` if Seshi can't reach the server. [Upload past sessions](backfill.md) has examples.

<details>
<summary>How <code>--in</code> decides</summary>

Every folder that a session recorded has to be inside the one you name, and so do its parent session's. Seshi follows symbolic links first. For Claude Code, it uses the folder where the session started.

A session that recorded no absolute folder is left out, and so is one whose path has `..` after a folder name or goes through a broken link. If the session is still waiting to upload when the command ends, the limit stays with it until it is sent or you take another turn in it. `seshi capture status` shows `held by upload --in` if it turns out to be outside.

</details>

## `seshi doctor`

```text
seshi doctor [--session [<id>]] [--agent <agent>] [--since <duration>] [--deep] [--server <url>] [--json]
seshi doctor --config <file> [--set path=value]… [--server <url>] [--json]
```

The first form checks your sessions from the last day. `--since` changes that, `--session` checks one, and `--deep` also checks that they can be found by search. The second form checks a server's own setup.

It exits with `8` if a check fails, `5` if you need to sign in, and `7` if Seshi can't reach the server. If it finds no sessions, it says so and exits with `0`. See [Check a session](doctor.md).

## `seshi explore`

```text
seshi explore [--port <n>] [--no-open] [--server <url>] [--since <duration>] [--include-private]
```

This serves a read-only page on `127.0.0.1` until you press `Ctrl-C`, and opens it in your browser. `--no-open` only prints the address. The page shows the last 7 days unless you pass `--since`. See [Explore sessions in your browser](doctor.md#explore-sessions-in-your-browser).

## `seshi search`

```text
seshi search <words…> [--owner <id>] [--agent <a>] [--repo <r>] [--branch <b>] [--source <id>]
             [--harness <h>] [--harness-version <v>] [--model <m>] [--role <r,…>] [--label key=value]…
             [--since <time|7d>] [--until <time|7d>] [--sort relevance|recent]
             [--limit <n>] [--matches <n>] [--cursor <c>] [--include-private]
             [--server <url>] [--token <t> [--user <name>]] [--config <file>] [--set path=value]… [--json]
seshi search --status | --rebuild [--wait] | --scrub [--config <file>] [--set path=value]… [--json]
seshi search --status --server <url> [--token <t>] [--json]
```

[Search and SQL](search.md) explains the query and each filter. `--status`, `--rebuild`, and `--scrub` manage the [search index](search-index.md).

It exits with `3` if search is turned off or not set up.

## `seshi sessions`

```text
seshi sessions ls [--owner <id>] [--limit N] [--after <cursor>] [--all] [--subagents]
seshi sessions recent [--owner <id>] [--agent <a>] [--repo <r>] [--branch <b>] [--harness <h>] [--model <m>]
                      [--label key=value]… [--source <id>] [--since <time|7d>] [--until <time|7d>]
                      [--limit N] [--after <cursor>]
seshi sessions read <session> [--from N] [--to N] | [--around N [--context N]] | [--event N [--offset N]]
                    [--full] [--roles user,assistant,…] [--max-chars N] [--head <hash>]
seshi sessions show <format> <id> [--owner <id>] [--trace]
seshi sessions export <format> <id> [--format seshi|letta|otlp|atif] [--hash <hash>] [-o <file|folder>] [--owner <id>]
seshi sessions visibility <format> <id> org|owner [--owner <id>]
seshi sessions rm <format> <id> [--owner <id>] [--purge] [--yes]
```

Each one also takes `--server` and `--json`. You can write `<format> <id>` as `format/id`, the way Seshi prints it.

| Subcommand | What it does |
| --- | --- |
| `recent` | Lists the newest sessions you can read, [from the search index](search.md#listing-and-reading-sessions) |
| `ls` | Lists one person's sessions from storage. By default, yours |
| `read` | Prints a session's [numbered events](search.md#read-part-of-a-session) |
| `show` | Prints a session's details and review decisions. `--trace` adds the stored records |
| `export` | Writes a session's [whole trace](formats.md#save-a-session-in-another-format), or an older one with `--hash` |
| `visibility` | Makes a session readable by your team (`org`) or [private](capture-rules.md#keep-sessions-private) (`owner`) |
| `rm` | Deletes a session's text for good |

- **`ls` pages through storage, not by date.** Each page is sorted, but the newest session can be on a later one. `--limit` counts stored files, so a page can hold fewer sessions than you asked for. Use `recent` for the newest, or `ls --all` for everything.
- **`ls --subagents`** lists subagent sessions under their parent. Without it, you see how many there are.
- **`read` exits with `6`** if you pass `--head` and the session was rewritten since.

> [!CAUTION]
> `seshi sessions rm` can't be undone. It asks first in a terminal, and needs `--yes` anywhere else. A bucket that keeps old versions still has the text until those expire. In serverless mode on `s3://`, an admin can delete them too with [`--purge`](serverless-admin.md#delete-sessions-from-a-versioned-bucket).

## `seshi share` and `unshare`

```text
seshi share [--session [<id>]] [--agent <agent>]
seshi share <format> <id> [--owner <id>]
```

`unshare` takes the same options, and both take `--server` and `--json`. Without a session, they use the one your agent is running, or the only one seen in this folder in the past day. If there were several, pick one with `--session`. Both also change the session's subagents, unless you name the session as `<format> <id>`. Then only that session changes. See [Share a session](capture-rules.md#share-a-session).

They exit with `4` if the session isn't uploaded yet, `1` if capture is off for it, and `8` if a subagent's session couldn't be changed.

## `seshi sql`

```text
seshi sql "<statement>" [--since <time|30d>] [--until <time|age>] [--max-rows <n>] [--include-private]
          [--server <url>] [--token <t> [--user <name>]] [--config <file>] [--set path=value]… [--json]
seshi sql --schema [--since …] [--until …]
```

`--schema` prints the tables and columns. Pass `-` to read the statement from standard input. On a server, you need the `sql` permission, which admins have. See [Query sessions with SQL](sql.md).

It exits with `2` if the statement isn't allowed, `7` if the server is busy, and `9` if the server doesn't offer SQL.

## `seshi mcp`

```text
seshi mcp [--server <url>] [--token <token> [--user <name>]] [--tools list_sessions,read_session,search,sql]
          [--include-private]
```

Your agent starts this for you. To add it, see [MCP server](agents.md).

## `seshi normalize`

```text
seshi normalize [--agent <format>] [--json] [<file> | -]
```

This prints a transcript as Seshi's own redacted records, one JSON object on each line, and sends nothing. Seshi works out the [format](formats.md) unless you name it. `--json` prints one document, which also lists the model calls.

## Hook, daemon, and statusline

| Command | What it does |
| --- | --- |
| `seshi hook <agent> <event>` | Your agents run this at the end of a turn. It always exits with `0`, so it can't stop your agent. It can print a reply for the agent to read |
| `seshi daemon` | The background uploader. Hooks start it when there is something to send |
| `seshi statusline` | Prints the [status line](uploads.md#read-the-status-line). It reads local files only |

| Option | What it does |
| --- | --- |
| `daemon --once` | Sends what is waiting, then exits. Exits with `5` if you need to sign in |
| `daemon --keep-alive` | Stays running. The system service uses this |
| `daemon --idle <duration>` | How long to wait for more work before it exits |
| `statusline --agent <agent>` | Which agent is asking. The default is `claude-code` |
| `statusline --chain <file>` | Also shows the status line you had before Seshi |
| `statusline --folder <path>… --json` | Capture state for these folders, for editor extensions. Also takes `--session <id>` and `--selected <a,b>` |

## Server mode and serverless mode

Your [CLI config](config-cli.md) decides where commands go. With `server`, they talk to your team's server. With `[serverless]`, they read and write the bucket themselves. Most commands take `--server <url>` to use a server for one run.

These work differently in serverless mode:

- **You don't sign in.** `seshi login`, `join`, `invite`, and `tokens` exit with `3`.
- **Your bucket key decides what you can change.** Changing someone else's session exits with `5` if your key can't write to their folder.
- **Other people's private sessions** are left out unless you add [`--include-private`](serverless-laptops.md#include-private-sessions) to `sessions`, `search`, `sql`, `explore`, or `mcp`. This hides them from you. It doesn't protect them from anyone who can read the bucket.
- **A bucket can require a newer Seshi.** Writes then exit with `3` until you [upgrade](install.md#upgrade), and reads print a warning.

The program reads only its own config files and `SESHI_*` variables. It never loads `.env` or `bunfig.toml` from the folder you run it in, so a repository can't change how it behaves that way.
