# Import Cursor Cloud Agents

Seshi can import the work your Cursor Cloud Agents do. A Seshi server asks Cursor's API every five minutes for runs that have ended, and stores each agent as one session. Hooks can't capture these agents, because Cursor's cloud machines don't write a transcript.

> [!WARNING]
> Cursor keeps the events of a run for 24 hours. If your Seshi server is down for longer, the runs that ended in that time are lost.

## What it imports

- **Each prompt, reply, and tool call,** with the agent's thinking and the result of each call. After an edit, that includes the whole file.
- **Tokens and cost,** as one total for each run. The cost is Cursor's own figure before any usage your plan includes, so it can be more than your bill. Cursor doesn't say which model a run used.
- **The repository and branch.** Cursor doesn't report a commit.

A follow-up prompt adds to the same session, even days later. Steps from subagents are part of the main run.

Cursor's API leaves some things out:

- **Files the agent read.** You get the path, the size, and the number of lines, not the contents.
- **The start of long shell output.** Cursor keeps about the last 5,000 characters.
- **Runs that are still going.** Seshi imports a run when it ends, and holds back the agent's later runs until then.

## What you need

- A Seshi [server](server.md) with a worker. Serverless mode has no sources.
- A Cursor API key, from the **API Keys** page of the dashboard. It can be a person's key or a [service account's](https://docs.grok.com/build/agents-window/account/enterprise/service-accounts).

[Cursor's API reference](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints) says a key lists the agents of the account it belongs to. So a person's key imports that person's agents, and not their team's. A service account's key imports only the agents that account started. Team Admin keys don't work with this API. To import a team, add one source for each person. We haven't confirmed this with every kind of key. If two keys can see the same agent, it is stored twice, once under each source.

## Set it up

1. Add the source to `seshi.toml`:

   ```toml
   [[sources]]
   id = "cursor-alice"
   type = "cursor-cloud"
   api_key = { env = "CURSOR_API_KEY_ALICE" }
   ```

2. Check the config, and try one import from the machine that runs the server:

   ```sh
   seshi config check --config seshi.toml
   seshi sync run cursor-alice --config seshi.toml
   ```

3. [Reload the server](config.md#reloading). From then on, its worker polls Cursor.

By default, everyone in your organization can read the imported sessions. To keep them from other members, add `visibility = "owner"` to the source before the first import. Admins and service tokens with read access can still read them.

## Check that it works

```sh
seshi sync status cursor-alice --config seshi.toml
```

`stored` counts imported runs, and `excluded` counts agents that your exclude list kept out. An admin who is signed in to the server can run this from any machine, without `--config`.

Sessions belong to the source's service account, `svc:cursor-alice`. With a person's key, the session also records that person's name, email, and Cursor ID. With a service account's key, it names no person.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `api_key` | Required | The Cursor API key |
| `interval` | `"5m"` | How often to check. Keep it well under 24 hours |
| `lookback` | `"25h"` | How old an agent's last activity can be on the first check |
| `max_streams` | `20` | The most runs to read in one check, up to 60 |
| `usage` | `true` | Also reads tokens and cost, with one more request for each run |
| `api_url` | `https://api.cursor.com` | Another address for the API. It must use `https`, except on `localhost` |

Every source also takes `enabled`, `visibility`, `filter`, and `labels`. See [Sources](config-sources.md).

Seshi opens at most 20 runs a minute and 600 an hour for each source, to stay inside Cursor's limits. A large backlog takes several checks. Raising `max_streams` makes each check longer, not faster.

Those limits apply to a Cursor account across all of its keys. If another tool reads the same account's runs, give Seshi a smaller `max_streams`.

## The org's exclude list

If an agent works in a repository on your organization's [exclude list](config-capture.md#keep-repositories-out-captureexclude), Seshi doesn't read its runs. An agent with several repositories is excluded if any one of them is listed. An agent with no repository is never excluded, and entries for folders on a laptop don't match cloud agents.

- **Adding a repository** stops new runs from the next check on. Sessions you already have stay until you delete them.
- **Removing a repository** brings back only the runs created after Seshi last saw it excluded. Runs from while it was excluded stay out, unless you run `seshi reprocess` without `--since`. That forgets the exclusion and can import them.

## The org's tool-call redaction list

If an agent works in a repository on the [tool-call redaction list](config-capture.md#store-sessions-without-tool-calls-captureredact_tool_calls), Seshi stores its session with every tool call's input and output replaced by `[redacted:tool-call]`. It keeps the prompts, replies, and thinking, the names and order of the tools, whether each call failed, and numbers in the input, such as a timeout.

A change to the list applies to runs imported after it. Runs you already have stay as they are. If a repository is on both lists, it is excluded.

## Troubleshooting

If one agent can't be read, Seshi logs the error, carries on with the others, and tries that agent again at the next check. To see what it gave up on:

```sh
seshi sync failed cursor-alice --config seshi.toml
```

| What you see | What to do |
| --- | --- |
| `stream_expired` | Cursor no longer had the run's events. The run can't be recovered. Check that the worker runs all the time |
| `session_conflict` | The stored session isn't the length Seshi expected, for example after you restored a backup. See [Restart a paused agent](#restart-a-paused-agent) |
| `401` or `403` in the log | Cursor refused the key. Nothing is imported until you replace it |
| Many runs are `filtered` | They were too short for your [session filter](config-server.md#which-sessions-are-too-short-to-store-filter). If the agent runs again within `lookback`, Seshi tries them again with the new run |
| A prompt reads `[this run's prompt is not in Cursor's stream]` | Cursor sent the run without its prompt. The rest is stored |

It isn't clear whether Cursor counts the 24 hours from the start of a run or from its end. A run that lasts most of a day could expire before Seshi can read it.

### Restart a paused agent

After a `session_conflict`, Seshi stops adding to that agent's session so that it doesn't store runs out of order. Make sure no other source writes to the session, then run:

```sh
seshi reprocess --source cursor-alice --since 2026-11-01 --config seshi.toml
```

Any past date works. Seshi carries on from the end of what is stored.

> [!CAUTION]
> Always give `--since` with this source. Without it, Seshi forgets where every session ended, and each agent that ran in the last day pauses with `session_conflict`. If that happens, run the command again with `--since`.
