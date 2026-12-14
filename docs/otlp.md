# OTLP ingest

seshi takes OpenTelemetry over OTLP/HTTP at `POST /otlp/v1/traces` and `POST /otlp/v1/logs`
and turns each conversation's spans and events into a seshi session. It reads:

- The Claude Console's OpenTelemetry destinations, which send a trace of every Messages API
  request and Managed Agents session.
- Claude Code's own telemetry: its events (logs) and its beta traces
  ([Set up Claude Code](#set-up-claude-code)).
- Any producer that follows the OpenTelemetry GenAI conventions (`gen_ai.*`).

`POST /otlp/v1/metrics` answers `200` and stores nothing, so an exporter that sends every
signal to one endpoint (Claude Code does) neither retries nor reports failures. seshi keeps
sessions, and what Claude Code's counters count (tokens, cost, lines, commits) its events
report per request.

## Set up a Claude Console destination

1. Add a source for the destination to `seshi.toml`. Each destination is its own source, with
   its own service account (`svc:<id>`): separate destinations per workspace give separate
   service accounts.

   ```toml
   [[sources]]
   id = "console-prod"
   type = "otlp"
   # visibility = "owner"   # default: default_visibility (org)
   # quiet_period = "10m"   # publish a session once its spans have been quiet this long
   ```

2. Restart `seshi serve`, then mint a service token that writes for it (an admin token):

   ```sh
   curl -X POST https://seshi.example.com/v1/tokens \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
     -d '{"kind":"service","service":"console-prod","scopes":["sessions:write"],"label":"Claude Console"}'
   ```

   The answer holds the token once; it is stored only as a hash.

3. In the Claude Console, open the organization's OpenTelemetry settings and add a destination:

   | Field | Value |
   |---|---|
   | Provider | Custom |
   | OTLP endpoint URL | `https://seshi.example.com/otlp` (the Console adds `/v1/traces`) |
   | Request headers | `authorization`: `Bearer seshi_…` |
   | Content mode | **Full content** |
   | Workspaces | The workspaces to trace |

The Console sends to port 443 over HTTPS with a hostname, so seshi needs TLS in front of it,
usually a load balancer. The endpoint is outside seshi's own `/v1` on purpose: the `/v1` in
`/otlp/v1/traces` is OTLP's version, and a later seshi `/v2` will not move a URL pasted into a
destination.

Any other OTLP/HTTP exporter is set up the same way: endpoint `https://<seshi>/otlp` (or the
full `https://<seshi>/otlp/v1/traces` where the exporter wants the traces URL), header
`Authorization: Bearer <service token>`, protobuf or JSON, gzip or not.

### Batch size

A request body may be up to 64 MiB as sent (`limits.max_otlp_bytes`) and, when gzipped, up to
256 MiB once inflated (`limits.max_otlp_inflated_bytes`). A larger request is answered
`413` with a message naming the key it is over, and none of its spans are stored; inflating
stops at the cap, so a small body that would inflate to far more costs no more than the cap.
While the server takes in as many requests as `limits.max_concurrent_ingest` and
`limits.max_ingest_bytes` allow, a request is answered `429 ingest_busy` with `Retry-After`;
OpenTelemetry exporters retry a 429 on their own.

Keep batches small: a few hundred spans or a few MiB per request. A span with full content
carries the whole conversation so far, so a batch of a long session's spans grows quickly, and
the server decodes each request in memory. With the OpenTelemetry SDK's batch span processor,
lower `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` (512 by default) if requests come back `413`. Raise the
caps in `[limits]` only for a sender whose batches you cannot split.

## Set up Claude Code

Claude Code exports its own telemetry over OTLP: events (a prompt, a reply, a model request, a
tool result) as logs, and, in beta, a trace of each turn. seshi turns them into one session per
Claude Code session (`session.id`), the same whether they come from a laptop or a cloud session.

1. Add a source and mint a service token for it, as for a [Console
   destination](#set-up-a-claude-console-destination) (steps 1 and 2), say `id = "claude-code"`.

2. Set Claude Code's telemetry variables, in managed settings' `env` block for an organization
   or the shell for one person:

   ```sh
   export CLAUDE_CODE_ENABLE_TELEMETRY=1
   export OTEL_LOGS_EXPORTER=otlp
   export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf      # or http/json; not grpc
   export OTEL_EXPORTER_OTLP_ENDPOINT=https://seshi.example.com/otlp
   export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer seshi_…"
   # Content: without these, prompts and replies are <REDACTED> and seshi refuses the batch.
   export OTEL_LOG_USER_PROMPTS=1                        # prompts, and replies
   export OTEL_LOG_TOOL_DETAILS=1                        # tool arguments
   # Optional, for more of the session:
   export OTEL_LOG_RAW_API_BODIES=1                      # each reply with its tool calls
   export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1          # traces (beta) ...
   export OTEL_TRACES_EXPORTER=otlp
   export OTEL_LOG_TOOL_CONTENT=1                        # ... with each tool's output
   ```

   `OTEL_METRICS_EXPORTER=otlp` may stay on: seshi acknowledges metrics and drops them.

3. For cloud sessions (claude.ai/code, routines), set the same variables in server-managed
   settings and allow the server's host in the cloud environment's network access. A network
   secret does not reach Claude Code's telemetry export, so the token goes in
   `OTEL_EXPORTER_OTLP_HEADERS` in server-managed settings, not in the environment's variables
   (anyone who uses the environment can read those).

What each setting gives the session:

| Claude Code exports | The session holds |
|---|---|
| `claude_code.user_prompt` events (`OTEL_LOG_USER_PROMPTS`) | each `user` prompt, queued ones included |
| `claude_code.assistant_response` events (`OTEL_LOG_USER_PROMPTS` or `OTEL_LOG_ASSISTANT_RESPONSES`) | Claude's text replies (`assistant`) |
| `claude_code.api_response_body` events (`OTEL_LOG_RAW_API_BODIES=1`) | each reply with the tool calls the model wrote, arguments in full |
| `claude_code.tool_result` events (`OTEL_LOG_TOOL_DETAILS`) | each tool call with its arguments (cut at about 4 KB), duration and failure |
| `claude_code.tool` spans with `tool.output` (traces, `OTEL_LOG_TOOL_CONTENT`) | what Bash, Read, Edit, Write, web and MCP tools returned |
| `claude_code.api_request` events, `claude_code.llm_request` spans | an LLM call per request: model, tokens, cache reads and writes, cost, duration, stop reason, speed and effort |
| `organization.id`, `user.account_uuid`, `user.email` | claims, recorded and never used for ownership |

Each thing is kept once when several report it: the trace and the events of one request are
joined by its request id, and of one tool call by its `tool_use_id`, the fuller report winning
(the serialized input over the command alone, the reply with its tool calls over its text).
A subagent's replies and tools are kept in the order they ran, among the main session's.

Not kept: request bodies (`api_request_body`), which repeat the conversation and are cut at
Claude Code's content limit (60 KB by default), so the newest messages are the ones lost; the
system prompt; extended thinking, which Claude Code redacts. Without tool output (traces with
`OTEL_LOG_TOOL_CONTENT`), a tool's result is empty in the session, but its call, duration and
failure are there. [Hook capture](capture.md#claude-code-cloud-sessions) records the transcript itself, tool
output included, where it can run.

Batches are small (Claude Code exports every 5 s), and the prompt may arrive in one and the
model requests and tool results in the next: a Claude Code batch without content is stored
unless one of its records says its content was withheld (a `<REDACTED>` reply). A redacted
prompt alone does not refuse it, since replies or bodies may still come. If a Claude Code session has
still carried no content when it goes quiet (the source's `quiet_period`), as with Claude
Code's default settings, it is not published: its stored records are deleted, and the
source's health counts one `rejected` for the session (where a refused batch counts one per
batch). A session already published before is assembled as usual.

## Set up Devin CLI

Devin CLI exports its events (a prompt, a reply with the model's reasoning, a model request, a
tool result with its output, a rejected tool call) as OTLP logs, no traces. seshi turns them into
one session per Devin session (`session.id`), its subagents' events among the main agent's.

1. Add a source and mint a service token for it, as for a [Console
   destination](#set-up-a-claude-console-destination) (steps 1 and 2), say `id = "devin"`.

2. Turn the export on in Devin's config (`~/.config/devin/config.json`), or for a team in its
   `otel_export_configs`. The `OTEL_EXPORTER_OTLP_*` variables alone do not turn it on.

   ```json
   {
     "otel": {
       "enabled": true,
       "endpoint": "https://seshi.example.com/otlp",
       "headers": { "authorization": "Bearer seshi_…" }
     }
   }
   ```

Devin sends content by default. With `"disable_user_prompt_logging": true` and
`"disable_tool_logging": true` in the same block it leaves out prompts, replies, reasoning and
tools' input and output, and seshi refuses the session. With only one set, seshi stores whatever
content still arrives. Use this route or [hook capture](capture.md) for Devin's sessions, not both:
the two keep a session under different ids and owners, so each would be stored twice.

Devin's events give a model request and its reply no shared id, so a request is joined to the
reply its agent logs right after it. A request whose answer was only a tool call has no reply to
join and is not listed as a call.

## Metadata only is refused

seshi stores conversations. A batch in which no span carries prompt or response content, what
a destination in "Metadata only" mode sends, is answered with `partial_success` rejecting every
span, with a message saying to switch the destination to Full content (or, for Claude Code, to
set `OTEL_LOG_USER_PROMPTS=1`), and nothing is stored. The Console may not show that message to anyone, so the source's health counts each
such batch as `rejected`: `seshi sync status console-prod` and `seshi workers status` show it.
Spans without content in a batch that has some (tool timing, model requests) are kept. A
Claude Code session that has gone quiet with no content in any of its batches is not published
(see [Set up Claude Code](#set-up-claude-code)).

Organizations whose agreement with Anthropic restricts data handling (HIPAA, FERPA, K-12) get
metadata only from destinations whatever their content mode; seshi cannot store their sessions
this way.

## What happens to spans

1. **Grouped into sessions** by `anthropic.session.id`, else Claude Code's
   `session.id`, else `gen_ai.conversation.id`, else the trace id. A log record is read as a
   span with no duration, named by its event, so Claude Code's events take the same road. A Managed Agents session that spans several traces and threads is one
   seshi session; a Messages API request without a conversation id is one session per trace.
2. **Normalized and redacted on arrival**. Each span becomes its part of the session
   (the messages it carried as records, the tool call it ran, the model request it stands for)
   and the redaction rules run on it. Only that is kept, under the session's `spans/` in the
   bucket, never the span as received, and never readable through the API. A span sent twice
   (exporters retry) is kept once. A chat request repeats the conversation so far, so each
   message of a span's input is stored once per session (`spans/messages/`) and the span's
   record points at it: what a session keeps grows with its calls, not with their square.
   The request is answered as soon as its spans are stored.
   `seshi redact backfill` redacts kept span records and their stored messages again after the
   rules change, including those of sessions not published yet or refused by the filter or
   model review; a message the new rules change is stored again redacted and the old one
   deleted. Deleting a session deletes its span records and messages.
3. **Assembled and published** by the worker's `assembler` job (or, with no worker,
   `seshi sync assemble` from cron) once the session has had
   no new spans for the source's `quiet_period` (10 minutes by default), or about 15 seconds
   after a span that ends it (an archived or deleted Managed Agents session; the root span of a
   one-trace request). The assembler orders the spans, keeps each thing said once (a chat
   request repeats the conversation so far; the SDK and the API both report a request), and
   publishes the session through the pipeline: the session filter, model review if configured,
   and the write. Each LLM call keeps what its span was sent as `input` (runs of record
   indexes, [spec/layout.md](../spec/layout.md)), so what the model saw on a call can be rebuilt,
   even after the agent compacted or edited its history and the session holds the messages it
   dropped (resent reasoning the spans never reported is the one thing it cannot name). The session belongs to `svc:<source-id>` with `owner_basis: service`.
4. **Late spans** wake the session again: once quiet, it is published again, as a continuation
   when it grew at the end, or as a replacement when a span landed earlier on.

Sessions are filed under the format `otlp-genai`:
`GET /v1/sessions/otlp-genai/<session id>?owner=svc:console-prod`.

### What a session holds

| From | Becomes |
|---|---|
| `gen_ai.system_instructions` | a `system` record, when it changes |
| `gen_ai.input.messages` | `user` records, `tool` results, and the history a request repeats dropped |
| `gen_ai.output.messages` | `assistant` records (text and tool calls), `reasoning`, `tool` results |
| a tool span (`anthropic.tool_use bash`, `execute_tool …`) | its duration and failure on the matching result; its own call and result when no message holds them (a client-side tool) |
| a model request (`chat`, `anthropic.model_request`) | an LLM call: model, provider, times, token usage, stop reason, request id, parameters, error |
| `anthropic.session.outcome_evaluation` | an `observation` with the grader's explanation |
| `anthropic.content.truncated` (a span over the destination's size limit) | `truncated: true` on its LLM call: the call's messages may be missing their end |
| `anthropic.organization.id`, `anthropic.workspace.id`, `user.id` | claims (`account_ids`), recorded and never used for ownership |

Images and documents appear as their type (`[image]`), as the Console sends them.

### Counting tokens

Each request's usage is counted once: from the API's request span when there is one (its model
requests repeat it), from each model request of a Managed Agents turn otherwise. A compaction's
own usage inside a Messages API request is not counted separately yet.

## Troubleshooting

| What you see | Why |
|---|---|
| `401` | The token is unknown, revoked or expired |
| `403 … is not an otlp source in [[sources]]` | The token is not a service token for a configured `otlp` source, or it reads instead of writes |
| `403 … is disabled` | The source has `enabled = false` |
| `413 … limits.max_otlp_bytes` or `… limits.max_otlp_inflated_bytes` | The request is over the [batch size](#batch-size) caps: send smaller batches, or raise the key named |
| `404` from the Console | The endpoint ends in `/v1/traces`: give the Console `https://<seshi>/otlp`, it adds `/v1/traces` itself |
| The Console shows the destination disabled | The Console turns a destination off after a redirect (`3xx`, such as `http` to `https`), an endpoint on a non-public address, or a day of failed deliveries: fix the cause, then re-enable it from the destination's menu |
| `415` | The exporter sent a `Content-Type` other than `application/x-protobuf` or `application/json` |
| `partial_success` with "Full content" | The destination is in Metadata only mode, or Claude Code exports without `OTEL_LOG_USER_PROMPTS=1` |
| Claude Code sessions with empty tool results | Tool output comes only with traces and `OTEL_LOG_TOOL_CONTENT=1` |
| No Claude Code session at all | `OTEL_EXPORTER_OTLP_PROTOCOL=grpc`: seshi takes OTLP/HTTP only |
| Sessions appear after ten minutes | The quiet period; lower `quiet_period` for the source |
| No session, `filtered` in source health | The session filter judged it too short (`[filter]`, or the source's `filter`) |
| `seshi workers status` shows `pending_sessions` growing | No worker is running (run one, or cron `seshi sync assemble`), or the assembler fails: see its last error |
