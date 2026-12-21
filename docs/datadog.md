# Import from Datadog

If your team already sends coding sessions to Datadog with [Datadog Trajectory](https://github.com/datadog-labs/trajectory), Seshi can import them from there. A Seshi server reads them from Datadog LLM Observability every five minutes, so you install nothing on laptops.

> [!WARNING]
> Datadog marks the Export API that Seshi reads as a preview, so it can change. If it does, imports stop with the error `the Datadog Export API answer changed shape` until you [upgrade Seshi](install.md).

## What it imports

- **Trajectory sessions,** with prompts, replies, tool calls, and the model, tokens, and duration of each request.
- **Sessions from other apps** in LLM Observability, if their spans have a `session_id` tag.

What you get depends on Trajectory's capture level. At `minimal`, it sends Datadog no conversation text, so there is nothing for Seshi to store. Use `standard` or `full`.

Your organization's exclude list and tool-call redaction list don't apply here. They match repositories, and Datadog's sessions don't name one. To leave sessions out, use `ml_app` and `tags`.

## What you need

- A Seshi [server](server.md) with a worker. Serverless mode has no sources.
- A Datadog API key.
- A Datadog application key that can read LLM Observability. If your organization has scoped keys, `llm_observability_read` is the only permission it needs.

## Set it up

1. Add the source to `seshi.toml`:

   ```toml
   [[sources]]
   id = "datadog-prod"
   type = "datadog"
   site = "datadoghq.com"
   api_key = { env = "DD_API_KEY" }
   app_key = { env = "DD_APP_KEY" }
   ml_app = "coding-agents"
   ```

   Set `site` to your Datadog site, such as `datadoghq.eu` or `us5.datadoghq.com`. `coding-agents` is the `ml_app` that Trajectory uses unless you change it.

2. Check the config, and try one import from the machine that runs the server:

   ```sh
   seshi config check --config seshi.toml
   seshi sync run datadog-prod --config seshi.toml
   ```

3. [Reload the server](config.md#reloading). From then on, its worker polls Datadog. The first run goes back seven days.

By default, everyone in your organization can read the imported sessions. To keep them from other members, add `visibility = "owner"` to the source before the first import. Admins and service tokens with read access can still read them.

## Check that it works

```sh
seshi sync status datadog-prod --config seshi.toml
```

`stored` counts imported sessions. An admin who is signed in to the server can run this from any machine, without `--config`.

With the default settings, a turn can take about 17 minutes to appear. Seshi checks every 5 minutes, leaves out the last 2 minutes, and waits until a session has been quiet for 10.

Sessions belong to the source's service account. The person's email and username are recorded with the session, but they don't make that person its owner. Read a session with:

```http
GET /v1/sessions/datadog-llmobs/<session id>?owner=svc:datadog-prod
```

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `api_key`, `app_key` | Required | Your Datadog keys |
| `site` | `"datadoghq.com"` | Your Datadog site |
| `api_url` | `https://api.<site>` | Another address for the API, such as a proxy. It must use `https`, except on `localhost` |
| `ml_app` | Every app | Imports one LLM Observability app only |
| `tags` | `[]` | Imports only spans with all of these tags, such as `["env:prod"]` |
| `interval` | `"5m"` | How often to check |
| `backfill` | `"7d"` | How far back the first run goes |
| `quiet_period` | `"10m"` | How long a session must be quiet before Seshi publishes it |
| `lag` | `"2m"` | How close to now each run reads |
| `overlap` | `"10m"` | How much each run reads again, to catch spans that Datadog indexed late |
| `page_size` | `500` | Spans in one request, up to 5,000 |

Every source also takes `enabled`, `visibility`, `filter`, and `labels`. See [Sources](config-sources.md).

## What is stored

Seshi runs your [redaction rules](redaction.md) on each span as it arrives, and stores the result in the bucket. It never stores the original. When a session is quiet, Seshi builds it from its spans, runs the [session filter](config-server.md#which-sessions-are-too-short-to-store-filter) and [model review](model-review.md), and publishes it.

> [!IMPORTANT]
> The stored spans stay in the bucket even if the filter or model review drops the session or removes text from it. The API doesn't serve them, but anyone who can read the bucket can. Deleting the session deletes them. That also works on a session that model review dropped. If the filter kept a session out, `seshi sessions rm` can't find it, so delete its `spans/` folder from the bucket yourself.

<details>
<summary>What Seshi keeps from a Trajectory session</summary>

| In Datadog | In the session |
| --- | --- |
| The input of a turn | A prompt |
| An agent message | A reply, with its reasoning |
| The output of a turn | A reply, if no agent message holds it |
| A tool span | A tool call and its result, with duration and whether it failed |
| A compaction span | A note that the history was compacted |
| LLM spans | Model, provider, times, tokens, stop reason, parameters, and error |
| `trajectory.user_email`, `git.email`, `trajectory.user`, `github.username` | Who ran it |
| `project_dir` | The project |

Seshi leaves out Trajectory's automated oversight traces, and spans that belong to no session.

</details>

## Import again

Seshi can read from a date again, as long as Datadog still has the data:

```sh
seshi reprocess --source datadog-prod --since 2026-11-01 --config seshi.toml
```

The worker does this on its next run. Without `--since`, the source starts again from `backfill`.

## Troubleshooting

If a run fails, Seshi tries again later from the last page it saved.

| What you see | What to do |
| --- | --- |
| `Datadog answered 403 … (check api_key and app_key…)` | Check that both keys belong to this `site`, and that the application key can read LLM Observability |
| `Datadog answered 30x (a redirect, not followed…)` | `site` or `api_url` points to an address that redirects. Use the API's own address |
| `Datadog rate-limited the search for …s` | Datadog asked for a wait of over 5 minutes. Seshi tries again later |
| `the Datadog Export API answer changed shape` | Datadog changed its preview API. [Upgrade Seshi](install.md) |
| Many sessions are `filtered` | Trajectory's capture level is `minimal`, or the sessions are shorter than your session filter allows |
| `unreadable_spans` in `seshi sync failed` | Datadog returned items that weren't valid spans. Seshi skipped those and stored the rest |
| Sessions are missing, and the log says `without a session tag, skipped` | That app doesn't set a session ID, so Seshi can't group its spans |
| A session also appears as `datadog-trajectory` | Someone also uploaded it from the laptop. Both copies are kept |
| Nothing is published, but the status shows no errors | No worker is running. Start one, or run `seshi sync run` and `seshi sync assemble` from cron |
