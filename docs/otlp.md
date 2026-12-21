# Import OpenTelemetry traces

Seshi can receive conversations as OpenTelemetry data and store each one as a session. Use this for Claude Console, for Claude Code or Devin CLI on machines where you can't install Seshi, and for any app that records its model calls with OpenTelemetry.

## What it imports

| Sender | What you get |
| --- | --- |
| [Claude Console](#set-up-claude-console) | Messages API requests and Managed Agents sessions |
| [Claude Code](#set-up-claude-code) | Prompts, replies, tool calls, and usage. Tool output needs beta traces |
| [Devin CLI](#set-up-devin-cli) | Prompts, replies, reasoning, tool calls, and their output, for local sessions |
| [Other apps](#set-up-another-app) | Conversations recorded with OpenTelemetry's `gen_ai.*` conventions |

- **It needs the conversation's text.** Seshi refuses a batch that holds only metadata, such as timings and token counts.
- **It doesn't store images or documents.** A placeholder such as `[image]` marks where one was.
- **It ignores metrics.** Seshi accepts them so that senders don't report errors, and discards them.
- **Your organization's exclude list and tool-call redaction list don't apply.** They match repositories, and these sessions don't name one. Turn the export off where you don't want it.

For Claude Code and Devin CLI, [hook capture](capture.md) records more. Use one or the other. With both, each session is stored twice.

## What you need

- A Seshi [server](server.md) with a worker. Serverless mode has no sources.
- An HTTPS address for the server that the sender can reach. Claude Console sends only to a public host name on port 443.
- Admin access to Seshi, to create a token.

## Set up the source

Do this once for each sender you want to keep apart.

1. Add an `otlp` source to `seshi.toml`, with an `id` you choose:

   ```toml
   [[sources]]
   id = "console-prod"
   type = "otlp"
   ```

2. [Reload the server](config.md#reloading).

3. Create a token that can only write to this source:

   ```sh
   seshi tokens create service --service console-prod --scope sessions:write --label "Claude Console"
   ```

   Seshi shows the token once.

4. Set up the sender, as described below for each one.

> [!CAUTION]
> Always include `--scope sessions:write`. Without it, the token can read every session in your organization. Even with it, whoever holds the token can read every session of this source, private ones included.

By default, everyone in your organization can read the imported sessions. To keep them from other members, add `visibility = "owner"` to the source before the first import. Admins and service tokens with read access can still read them.

## Set up Claude Console

In the Claude Console, open your organization's OpenTelemetry settings and add a destination:

| Field | Value |
| --- | --- |
| Provider | Custom |
| OTLP endpoint URL | `https://seshi.example.com/otlp`. The Console adds `/v1/traces` |
| Request headers | `authorization` with the value `Bearer seshi_…` |
| Content mode | **Full content** |
| Workspaces | The workspaces to import |

> [!NOTE]
> If your agreement with Anthropic restricts how data is handled, as HIPAA, FERPA, and K-12 agreements do, the Console sends only metadata whatever the content mode. Seshi can't import those sessions.

## Set up Claude Code

Put these in the `env` block of your organization's managed settings. To try it on one machine, export them in your shell:

```sh
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_LOGS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=https://seshi.example.com/otlp
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer seshi_…"
export OTEL_LOG_USER_PROMPTS=1
export OTEL_LOG_TOOL_DETAILS=1
```

`OTEL_LOG_USER_PROMPTS` is required. Without it, Claude Code hides prompts and replies. `OTEL_LOG_TOOL_DETAILS` adds each tool call's input.

Seshi doesn't publish a session without prompts, but leaving out `OTEL_LOG_USER_PROMPTS` doesn't keep the rest of it out of your bucket. The session's `spans/` folder still holds tool inputs if `OTEL_LOG_TOOL_DETAILS` is set, and replies if `OTEL_LOG_RAW_API_BODIES` is.

To store what tools returned, and each reply with its complete tool calls, add these:

```sh
export OTEL_LOG_RAW_API_BODIES=1
export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1
export OTEL_TRACES_EXPORTER=otlp
export OTEL_LOG_TOOL_CONTENT=1
```

**For cloud sessions,** put the variables in server-managed settings, and allow your server's host in the cloud environment's network settings. A network secret doesn't work here, because Claude Code's exporter can't use it. Don't put the token in the environment's own variables, where everyone who uses the environment can read it.

<details>
<summary>What Seshi keeps from Claude Code</summary>

| Claude Code sends | Seshi stores |
| --- | --- |
| `claude_code.user_prompt` | Each prompt |
| `claude_code.assistant_response` | Each reply's text |
| `claude_code.api_response_body` | Each reply with its complete tool calls |
| `claude_code.tool_result` | Each tool call, with input cut at about 4 KB, duration, and whether it failed |
| `claude_code.tool` spans | What the tool returned |
| `claude_code.api_request`, `claude_code.llm_request` | Model, tokens, cost, duration, and stop reason of each request |
| `organization.id`, `user.account_uuid`, `user.email` | Who ran the session. It doesn't change who owns it in Seshi |

If two of these describe the same event, Seshi stores it once and keeps the fuller one. Replies and tool calls from subagents are part of the main session.

Seshi doesn't keep request bodies (`api_request_body`), system prompts, or extended thinking.

</details>

## Set up Devin CLI

Add this to `~/.config/devin/config.json`, or to your team's `otel_export_configs`:

```json
{
  "otel": {
    "enabled": true,
    "endpoint": "https://seshi.example.com/otlp",
    "headers": { "authorization": "Bearer seshi_…" }
  }
}
```

The `OTEL_EXPORTER_OTLP_*` variables alone don't turn it on. Devin sends content unless you set `disable_user_prompt_logging` or `disable_tool_logging` in the same block. If you set both, there is nothing to store.

- **`devin --cloud` sessions aren't sent this way.** Import them [from Devin Cloud](devin-cloud.md).
- **Sessions can merge.** Devin's session names are unique on one machine only. If one person has a session with the same name on two machines, Seshi stores them as one.
- **Turning off part of the content lowers the totals.** A request whose reply isn't sent is left out of the session's token and cost counts.

## Set up another app

Point any OTLP exporter that uses HTTP at `https://seshi.example.com/otlp`, or at `https://seshi.example.com/otlp/v1/traces` if it wants the full path. Send the header `Authorization: Bearer <token>`. Seshi accepts protobuf and JSON, with or without gzip. It doesn't accept gRPC.

## Check that it works

Run a short conversation through the sender. Then look at the source:

```sh
seshi sync status console-prod --config seshi.toml
```

`stored` counts published sessions, `filtered` counts sessions that were too short, and `rejected` counts batches without any conversation text. An admin who is signed in to the server can run this from any machine, without `--config`.

A session appears once nothing new has arrived for 10 minutes, or about 15 seconds after the sender says it has ended. Read it with:

```http
GET /v1/sessions/otlp-genai/<session id>?owner=svc:console-prod
```

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `quiet_period` | `"10m"` | How long a session must be quiet before Seshi publishes it |

Every source also takes `enabled`, `visibility`, `filter`, and `labels`. See [Sources](config-sources.md).

### Batch size

| Limit | Default | Applies to |
| --- | --- | --- |
| `limits.max_otlp_bytes` | 64 MiB | One request as sent |
| `limits.max_otlp_inflated_bytes` | 256 MiB | One gzip request after it is unpacked |

A request over a limit gets `413`, and nothing in it is stored. Send smaller batches. With an OpenTelemetry SDK, lower `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` from its default of 512. Each span can carry the whole conversation so far, so batches from long sessions grow quickly.

When the server is busy it answers `429` with a `Retry-After` header, and standard exporters try again.

## What happens to spans

1. Seshi groups the spans and log events of one conversation. It uses the session or conversation ID the sender gives, or the trace ID if there is none.
2. It runs your [redaction rules](redaction.md) on each one, and stores the result in the bucket under the session's `spans/` folder. It never stores the original.
3. When the session is quiet, the worker puts it in order, removes repeated history, and runs the [session filter](config-server.md#which-sessions-are-too-short-to-store-filter) and [model review](model-review.md). If it passes, Seshi publishes it.
4. If more arrives later, Seshi publishes the session again with the new part.

> [!IMPORTANT]
> The spans from step 2 stay in the bucket, even if the filter or model review then drops the session or removes text from it. The API doesn't serve them, but anyone who can read the bucket can. Deleting the session deletes them. That also works on a session that model review dropped. If the filter kept a session out, `seshi sessions rm` can't find it, so delete its `spans/` folder from the bucket yourself. `seshi redact backfill` applies new redaction rules to them.

The exception is a Claude Code or Devin session that never sends any text. Seshi deletes its spans once the session is quiet.

<details>
<summary>What Seshi keeps from other senders</summary>

| In the span | In the session |
| --- | --- |
| `gen_ai.system_instructions` | A system message, each time it changes |
| `gen_ai.input.messages` | Prompts and tool results |
| `gen_ai.output.messages` | Replies, reasoning, tool calls, and tool results |
| Tool spans | The duration of the call, and whether it failed |
| Model request spans | Model, provider, times, tokens, stop reason, parameters, and error |
| `anthropic.session.outcome_evaluation` | The grader's explanation |
| `anthropic.content.truncated` | A mark that the messages can be missing their end |
| `anthropic.organization.id`, `anthropic.workspace.id`, `user.id` | Who ran it |

Seshi counts each request's tokens once. It doesn't count the tokens that compaction uses inside a Messages API request.

</details>

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `401` | The token is unknown, revoked, or expired. Create a new one |
| `403 … is not an otlp source in [[sources]]` | The token's `--service` name must match the `id` of an `otlp` source |
| `403 … is disabled` | The source has `enabled = false` |
| `404` in Claude Console | The endpoint ends in `/v1/traces`. Use `https://seshi.example.com/otlp` |
| `413` | See [Batch size](#batch-size) |
| `415` | The sender must use `application/x-protobuf` or `application/json` |
| `rejected` grows in the status | The sender leaves out the text. Set **Full content** in Claude Console, or `OTEL_LOG_USER_PROMPTS=1` for Claude Code |
| Claude Console turned the destination off | It does this after a redirect, a private address, or a day of failed deliveries. Fix the cause, then turn it on again from the destination's menu |
| No Claude Code sessions | Check that `OTEL_EXPORTER_OTLP_PROTOCOL` isn't `grpc` |
| Claude Code's tool results are empty | Turn on traces and `OTEL_LOG_TOOL_CONTENT=1` |
| `pending_sessions` grows in `seshi workers status` | No worker is running, or it is failing. Without a worker, run `seshi sync assemble` from cron |
