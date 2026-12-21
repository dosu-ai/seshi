# Import Devin Cloud sessions

Seshi can import the sessions you run in Devin Cloud. A Seshi server signs in as you, checks every five minutes for sessions with new activity, and stores each one. Hooks can't capture these sessions, because Devin's agent doesn't run on the session's machine or write a transcript there.

For the Devin CLI on your own machine, use [capture](capture.md) instead.

## What it imports

- **What you and Devin wrote,** with Devin's thinking.
- **Every command, edit, and tool call,** with its result and whether it failed.
- **Child sessions.** When Devin starts a session for part of a task, Seshi stores it separately and links it to its parent.

There are limits:

- **Only your own sessions.** Seshi imports sessions that the token's owner started in one Devin organization. It never opens anyone else's.
- **Only sessions that have stopped running.** Reading a session doesn't wake it, and Devin doesn't count it as activity.
- **Only the first 1,000 characters of a command's output,** unless you turn on [full output](#store-full-command-output). For some edits, Devin sends no contents, so Seshi stores only which file changed.

## What you need

- A Seshi [server](server.md) with a worker. Serverless mode has no sources.
- A personal access token for each person whose sessions you want. They create it in Devin's settings, under **Devin API**. If they don't see personal access tokens there, a Devin admin has to turn them on.
- Your Devin organization's ID, which starts with `org-`. It is in the web app's settings, and in the answer from `GET https://api.devin.ai/v3/self` with the token.

> [!CAUTION]
> A personal access token can do anything its owner can do in Devin, in every organization they belong to. Give it a short expiry and replace it often. Keep it in an environment variable or a file that only the account running Seshi can read.

## Set it up

1. Add a source to `seshi.toml` for each person:

   ```toml
   [[sources]]
   id = "devin-alice"
   type = "devin-cloud"
   token = { env = "DEVIN_TOKEN_ALICE" }
   org_id = "org-…"
   ```

2. Check the config, and try one import from the machine that runs the server:

   ```sh
   seshi config check --config seshi.toml
   seshi sync run devin-alice --config seshi.toml
   ```

3. [Reload the server](config.md#reloading). From then on, its worker polls Devin.

By default, everyone in your organization can read the imported sessions. To keep them from other members, add `visibility = "owner"` to the source before the first import. Admins and service tokens with read access can still read them.

## Check that it works

```sh
seshi sync status devin-alice --config seshi.toml
```

`stored` counts imports, and `excluded` counts sessions that your exclude list kept out. An admin who is signed in to the server can run this from any machine, without `--config`.

Sessions are stored as `devin` sessions and belong to the source's service account, `svc:devin-alice`. They record the person's name and Devin user ID, and their email if Devin sends it.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `token` | Required | The person's access token |
| `org_id` | Required | The Devin organization to import from |
| `interval` | `"5m"` | How often to check |
| `lookback` | `"25h"` | How far back the first check goes |
| `max_sessions` | `20` | The most sessions to read in one check, up to 200 |
| `full_output` | `false` | Downloads full command output and edited files |
| `api_url` | `https://api.devin.ai` | Another address for the API. It must use `https`, except on `localhost` |

Every source also takes `enabled`, `visibility`, `filter`, and `labels`. See [Sources](config-sources.md).

### Store full command output

With `full_output = true`, Seshi downloads the rest of each command's output, and each edited file before and after the edit. It uses a call that Devin's web app makes and that isn't in Devin's published API. If Devin changes it, Seshi goes back to storing only the start of each output until you upgrade.

A download over 1,000,000 characters keeps its first and last 500,000. An edited file that large is stored by name only.

## Exclude a repository

Your organization's [exclude list](config-capture.md#keep-repositories-out-captureexclude) and [tool-call redaction list](config-capture.md#store-sessions-without-tool-calls-captureredact_tool_calls) apply to every repository Devin names for a session. That covers the ones it was started on, the ones in its settings, and any it names along the way. A child session also follows its parent's repositories, if the same person started both.

- **An excluded session stays out for good,** even if you take the repository off the list. Reading it later would bring back what was written while it was excluded.
- **A session on the redaction list** is stored with its tool calls' inputs and outputs removed.
- **Seshi can't match a repository that Devin doesn't name,** such as one that a setup script clones.

Devin often names a repository as `owner/name`, without a host. Seshi matches it against entries for GitHub, GitLab, and Bitbucket, and records it as GitHub's.

## Troubleshooting

To see which sessions Seshi couldn't read:

```sh
seshi sync failed devin-alice --config seshi.toml
```

| What you see | What to do |
| --- | --- |
| `read_failed` | Seshi tried five times and stopped, and its child sessions wait with it. It tries again when the session has new activity, or when you [import again](#import-again) |
| `Devin refused the token (401)` in the log | The token has expired or was revoked. Nothing is imported until you replace it |
| `the token is not a member's personal access token` | Create a personal access token. Seshi doesn't accept other Devin keys |
| An output ends with `… [Devin streamed only the start of this output; the rest was not downloaded]` | Turn on `full_output`. If it is on, the download failed, and Seshi tries again on the next few checks |

Devin calls the interface that Seshi reads unstable, so an update on their side can stop imports. [Upgrade Seshi](install.md) if sessions stop arriving.

### Import again

To read sessions that were active since a date:

```sh
seshi reprocess --source devin-alice --since 2026-11-01 --config seshi.toml
```

Without `--since`, the source starts again from `lookback`. Either way, excluded sessions stay out.
