# Import Claude Enterprise sessions

If your company has Claude Enterprise, Seshi can import the sessions your people run in Claude's cloud, through Anthropic's Compliance API. That covers Cowork, Claude Tag, and threads in Claude's projects. A Seshi server checks for new messages every five minutes, and nothing is installed on anyone's machine.

## What it imports

| Where the session runs | Imported here | Another way to capture it |
| --- | --- | --- |
| Cowork in the cloud | Yes | None |
| Claude Tag in Slack | Yes | [Hooks in a repository](claude-code-cloud.md#capture-for-one-repository) |
| Threads in Claude's projects | Yes | [Seshi's plugin](claude-code-cloud.md#threads-in-claudes-projects) |
| Claude Code on claude.ai/code | No | [Claude Code cloud sessions](claude-code-cloud.md) |
| Claude Code or Cowork on a laptop | No | [Capture](capture.md) for Claude Code |

You get prompts, replies, and tool calls with their results, up to about 1 MiB for each input or result. The API doesn't provide Claude's thinking, images, attached files, system prompts, or token usage. Where it says that something was left out, Seshi stores a note in its place.

> [!NOTE]
> If you capture a session in both ways, it is stored twice. To avoid that for project threads, see [Leave out project threads](#leave-out-project-threads).

Your organization's exclude list and tool-call redaction list don't apply here. They match repositories, and the API doesn't name one. To limit what is imported, use `product_surfaces`, `organization_ids`, and `user_ids`.

## What you need

- A Seshi [server](server.md) with a worker. Serverless mode has no sources.
- Claude Enterprise, with the Compliance API turned on.
- A **Compliance Access Key** with the `read:compliance_user_data` scope. A primary owner or organization owner creates it on claude.ai, under **Organization settings > API**. See Anthropic's [setup guide](https://platform.claude.com/docs/en/manage-claude/compliance-api-access).

> [!CAUTION]
> This key can read every chat, file, project, and session of every person in the organizations it covers, whatever you import. Keep it in a secrets manager, and don't give it the scope that deletes data.

## Set it up

1. Add the source to `seshi.toml`:

   ```toml
   [[sources]]
   id = "claude"
   type = "claude-compliance"
   api_key = { env = "ANTHROPIC_COMPLIANCE_ACCESS_KEY" }
   visibility = "owner"
   ```

   These sessions come from the whole company and can be about anything, so this example keeps them from other members. Admins and service tokens with read access can still read them. Without `visibility`, everyone in your organization can.

2. Check the config, and try one import from the machine that runs the server:

   ```sh
   seshi config check --config seshi.toml
   seshi sync run claude --config seshi.toml
   ```

   While your server still has an [org key](server-access.md#tokens), the check warns that `visibility = "owner"` isn't enforced. That applies to sessions people upload. Someone with the org key can't read this source's sessions.

3. [Reload the server](config.md#reloading). From then on, its worker polls the API. It starts with sessions created in the last 30 days.

Consider [model review](model-review.md) for this source. Cowork sessions often hold personal and business text that redaction rules can't recognize.

## Check that it works

```sh
seshi sync status claude --config seshi.toml
```

`stored` counts imports, and `filtered` counts sessions too short for your [session filter](config-server.md#which-sessions-are-too-short-to-store-filter). An admin who is signed in to the server can run this from any machine, without `--config`.

Sessions belong to the source's service account, `svc:claude`. Each one records the email and Claude account ID of the person who ran it. For Claude Tag, that is the person who started it. Seshi also adds these [labels](http-api-upload.md#labels) when the API provides them:

| Label | What it holds |
| --- | --- |
| `claude.surface` | `cowork_remote`, `claude_tag`, or `claude_projects` |
| `claude.project` | The project's ID |
| `claude.scheduled_task` | The scheduled task that started it |
| `claude.agent` | The agent's ID |

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `api_key` | Required | The Compliance Access Key |
| `interval` | `"5m"` | How often to check |
| `lookback` | `"30d"` | Imports sessions created this recently. Older ones get no more updates |
| `product_surfaces` | `[]` | Imports only these kinds, by the names under `claude.surface`. Empty means all of them |
| `organization_ids` | `[]` | Imports only these organizations, up to 500. Empty means all that the key covers |
| `user_ids` | `[]` | Imports only these people, up to 10. Empty means everyone |
| `max_sessions` | `50` | The most sessions to read in one check, up to 1,000 |
| `api_url` | `https://api.anthropic.com` | Another address for the API. It must use `https`, except on `localhost` |

Every source also takes `enabled`, `visibility`, `filter`, and `labels`. See [Sources](config-sources.md).

If people keep threads open for longer than 30 days, raise `lookback`. Seshi lists every session in that window at each check, so a longer one makes more requests.

### Leave out project threads

Seshi's plugin can also capture project threads. If it covers *every* project that has threads, stop importing them here:

```toml
product_surfaces = ["cowork_remote", "claude_tag"]
```

You can't leave out one project at a time. Until the plugin covers all of them, keep importing threads. Some are stored twice, but none are missed.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `401` or `403` in the log | Check that the key is a Compliance Access Key with `read:compliance_user_data`. Nothing is imported until you fix it |
| `429` in the log | Anthropic asked Seshi to slow down. It tries again later. If this keeps happening, raise `interval` |
| One session is missing or behind | Seshi couldn't read it, or refused it. It tries again after 5 minutes, then waits twice as long each time, up to a day. Look in the server's log and in `seshi sync failed claude` |
| New messages in an old thread don't arrive | The session was created before `lookback`. Raise it |

### Import again

To read every session in the `lookback` window again and replace what is stored:

```sh
seshi reprocess --source claude --since 2026-11-01 --config seshi.toml
```

This source ignores the date you give and always covers the whole window. Give `--since` anyway. Without it, Seshi forgets what it stored, and each session fails once with `offset_mismatch` before it is imported again.
