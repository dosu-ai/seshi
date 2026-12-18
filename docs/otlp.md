# OTLP ingest

Seshi ingests OpenTelemetry data over OTLP/HTTP at `POST /otlp/v1/traces` and `POST /otlp/v1/logs`, converting each conversation's spans and events into a Seshi session. Supported producers include:

- **Claude Console OpenTelemetry destinations**, which trace every Messages API request and Managed Agents session.
- **Claude Code telemetry**, including log events and beta traces ([Set up Claude Code](#set-up-claude-code)).
- **Devin CLI telemetry**, exported as log events from local sessions ([Set up Devin CLI](#set-up-devin-cli)).
- **OpenTelemetry GenAI producers** that follow the `gen_ai.*` semantic conventions.

`POST /otlp/v1/metrics` returns `200` and discards the payload. This prevents exporters that send all signals to a single endpoint (such as Claude Code) from retrying or logging delivery errors. Seshi stores conversation sessions, and the counters that Claude Code tracks via metrics (tokens, cost, lines, commits) are already reported per request in its log events.

## Set up a Claude Console destination

1. **Add an `otlp` source to `seshi.toml`.** Each destination requires its own source and receives its own service account (`svc:<id>`). Configure separate destinations per workspace if you want separate service accounts.

   ```toml
   [[sources]]
   id = "console-prod"
   type = "otlp"
   # visibility = "owner"   # default: default_visibility (org)
   # quiet_period = "10m"   # publish a session after this much span inactivity
   ```

2. **Restart `seshi serve` and mint a service token.** Use an admin token to create a write-scoped service token for the source:

   ```sh
   curl -X POST https://seshi.example.com/v1/tokens \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"kind":"service","service":"console-prod","scopes":["sessions:write"],"label":"Claude Console"}'
   ```

   The response displays the token once; Seshi stores only its hash.

3. **Create the destination in the Claude Console.** Open your organization's OpenTelemetry settings and configure a new destination:

   | Field | Value |
   |---|---|
   | Provider | Custom |
   | OTLP endpoint URL | `https://seshi.example.com/otlp` (the Console appends `/v1/traces` automatically) |
   | Request headers | `authorization`: `Bearer seshi_…` |
   | Content mode | **Full content** |
   | Workspaces | Select the workspaces to trace |

> [!NOTE]
> The Claude Console delivers over HTTPS on port 443 using a hostname, so Seshi must sit behind TLS termination (such as a load balancer). The `/otlp` endpoint sits outside Seshi's `/v1` API prefix intentionally: the `/v1` segment in `/otlp/v1/traces` is the OTLP protocol version, ensuring a future Seshi `/v2` API will not break configured destination URLs.

Configure any other OTLP/HTTP exporter the same way: point it to `https://<seshi>/otlp` (or the full `https://<seshi>/otlp/v1/traces` URL if your exporter requires a signal-specific path), set `Authorization: Bearer <service token>`, and send protobuf or JSON, with or without gzip compression.

### Batch size

Seshi enforces two body-size limits on OTLP requests:

- **Compressed or raw body:** Up to 64 MiB (`limits.max_otlp_bytes`).
- **Decompressed gzip body:** Up to 256 MiB (`limits.max_otlp_inflated_bytes`).

Requests exceeding either limit return `413` with an error message naming the exceeded limit key, and no spans are stored. Gzip decompression stops at the cap, preventing small compressed payloads from exhausting memory.

When ingest concurrency or memory reaches `limits.max_concurrent_ingest` or `limits.max_ingest_bytes`, Seshi returns `429 ingest_busy` with a `Retry-After` header. Standard OpenTelemetry exporters retry `429` responses automatically.

> [!TIP]
> Keep batches small (a few hundred spans or a few MiB per request). Full-content spans include the entire conversation history up to that point, so long sessions grow batch payloads rapidly, and the server decodes each request in memory. If you use the OpenTelemetry SDK batch span processor and encounter `413` errors, lower `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` (default `512`). Raise the caps under `[limits]` only for senders whose batches you cannot split.

## Set up Claude Code

Claude Code exports telemetry over OTLP as log events (prompts, replies, model requests, tool results) and, in beta, per-turn traces. Seshi groups them into one session per Claude Code `session.id`, whether they originate from a local laptop or a cloud session.

1. **Create a source and mint a service token.** Follow steps 1 and 2 of [Set up a Claude Console destination](#set-up-a-claude-console-destination), using an ID such as `id = "claude-code"`.

2. **Configure Claude Code telemetry variables.** Add these environment variables to your organization's managed settings `env` block, or export them in your shell for individual use:

   ```sh
   export CLAUDE_CODE_ENABLE_TELEMETRY=1
   export OTEL_LOGS_EXPORTER=otlp
   export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf      # or http/json; gRPC is not supported
   export OTEL_EXPORTER_OTLP_ENDPOINT=https://seshi.example.com/otlp
   export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer seshi_…"

   # Required for content: without these, prompts and replies are <REDACTED> and Seshi rejects the batch
   export OTEL_LOG_USER_PROMPTS=1                        # prompts and replies
   export OTEL_LOG_TOOL_DETAILS=1                        # tool arguments

   # Optional: capture fuller session details
   export OTEL_LOG_RAW_API_BODIES=1                      # replies with full tool calls
   export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1          # enable beta traces
   export OTEL_TRACES_EXPORTER=otlp
   export OTEL_LOG_TOOL_CONTENT=1                        # include tool output in traces
   ```

   You can leave `OTEL_METRICS_EXPORTER=otlp` enabled; Seshi acknowledges and discards metrics requests.

3. **Configure cloud sessions (optional).** For `claude.ai/code` and routines, configure the same variables in server-managed settings and allow your Seshi server's hostname in the cloud environment's network access policy.

> [!IMPORTANT]
> Network secrets are not available to Claude Code's telemetry exporter. Place your service token in `OTEL_EXPORTER_OTLP_HEADERS` inside server-managed settings, never in standard environment variables, which any user of the cloud environment can read.

### Captured Claude Code telemetry

| Claude Code export | Stored in Seshi session |
|---|---|
| `claude_code.user_prompt` events (`OTEL_LOG_USER_PROMPTS`) | Each `user` prompt, including queued prompts |
| `claude_code.assistant_response` events (`OTEL_LOG_USER_PROMPTS` or `OTEL_LOG_ASSISTANT_RESPONSES`) | Claude's text replies (`assistant`) |
| `claude_code.api_response_body` events (`OTEL_LOG_RAW_API_BODIES=1`) | Each reply with the model's tool calls and full arguments |
| `claude_code.tool_result` events (`OTEL_LOG_TOOL_DETAILS`) | Each tool call with arguments (truncated at ~4 KB), duration, and failure status |
| `claude_code.tool` spans with `tool.output` (traces, `OTEL_LOG_TOOL_CONTENT`) | Output returned by Bash, Read, Edit, Write, web, and MCP tools |
| `claude_code.api_request` events and `claude_code.llm_request` spans | One LLM call per request: model, tokens, cache reads/writes, cost, duration, stop reason, speed, and effort |
| `organization.id`, `user.account_uuid`, `user.email` | Metadata claims (never used for ownership) |

When multiple signals report the same event, Seshi deduplicates them: traces and log events for a single request merge by request ID, and tool calls merge by `tool_use_id`, keeping the more detailed record (serialized tool input over command string alone; full reply with tool calls over text alone). Subagent replies and tool calls are interleaved in execution order with the main session.

**Excluded data:**
- **Request bodies (`api_request_body`):** Omitted because they repeat conversation history and truncate at Claude Code's content limit (60 KB by default), dropping the newest messages.
- **System prompts and extended thinking:** Omitted (Claude Code redacts extended thinking before export).
- **Tool output without traces:** If traces and `OTEL_LOG_TOOL_CONTENT` are not enabled, tool results appear empty, though each call, duration, and failure status is still recorded. Use [hook capture](capture.md#claude-code-cloud-sessions) where available to record full transcripts including tool output.

**Batching and empty sessions:**
Claude Code exports small batches every 5 seconds, so prompts often arrive in one batch while model requests and tool results arrive in the next. Seshi stores a contentless Claude Code batch unless a record explicitly indicates withheld content (such as a `<REDACTED>` reply). A redacted prompt alone does not reject the batch because replies or raw bodies may still follow.

If a Claude Code session still has no content when its `quiet_period` expires (for example, under Claude Code's default settings), Seshi does not publish it: its stored records are deleted, and source health counts one `rejected` entry for the session (whereas an explicitly rejected batch counts one `rejected` entry per batch). Sessions that were already published continue to assemble normally.

## Set up Devin CLI

Devin CLI exports its events as OTLP logs: prompts, replies with the model's reasoning, model requests, and tool calls with their output. Seshi stores one session per Devin session, including its subagents. Devin names a session uniquely on one install only, and the export does not say which install sent it, so one member's sessions of the same name on two machines are stored as one. Only local sessions are exported: a `devin --cloud` session sends nothing this way, and whether a team's `otel_export_configs` reaches Devin's cloud machines is untested.

1. **Choose who can read the sessions.** A service token with `sessions:write` can also list and read sessions owned by that service, including owner-only sessions. Separate tokens for the same service share that access. For a team, keep the token on a trusted collector that forwards logs to Seshi. Configure clients to authenticate to the collector individually. Never distribute the Seshi service token through the team's `otel_export_configs`.

   For direct export from a single trusted client, follow steps 1 and 2 of [Set up a Claude Console destination](#set-up-a-claude-console-destination). Give each user a separate source and service identity.

2. **Turn on the export in Devin's config.** For direct export, add an `otel` block to `~/.config/devin/config.json`. The `OTEL_EXPORTER_OTLP_*` variables alone do not turn it on.

   ```json
   {
     "otel": {
       "enabled": true,
       "endpoint": "https://seshi.example.com/otlp",
       "headers": { "authorization": "Bearer seshi_…" }
     }
   }
   ```

Devin sends content by default. In the same block, `"disable_user_prompt_logging": true` omits prompts, replies, and reasoning, and `"disable_tool_logging": true` omits tool input and output. With both set, Seshi takes each batch, then drops the session once its `quiet_period` passes with no content, counting it under `rejected`. Use either this route or [hook capture](capture.md), not both, or each session is stored twice.

Devin's model request and its reply share no ID, so Seshi pairs each reply, and each tool call, with the last request its agent logged before it in the same turn. With `disable_tool_logging`, a request answered only by a tool call is not listed as an LLM call.

## Metadata-only batches are rejected

Seshi stores conversation content. If a batch contains no prompt or response content (such as output from a Claude Console destination set to **Metadata only**), Seshi returns `partial_success` rejecting every span, along with a message instructing you to enable **Full content** (or set `OTEL_LOG_USER_PROMPTS=1` for Claude Code). Nothing from the batch is stored.

Because the Claude Console may not surface these rejection messages, source health tracks every rejected batch under `rejected`. Inspect these counts with `seshi sync status console-prod` and `seshi workers status`. Contentless spans (such as tool timings or model requests) that arrive in a batch alongside content spans are stored normally. For Claude Code sessions that never receive content before `quiet_period` expires, see [Set up Claude Code](#set-up-claude-code).

> [!WARNING]
> Organizations whose Anthropic agreements restrict data handling (such as HIPAA, FERPA, or K-12) receive metadata-only exports from Console destinations regardless of content mode. Seshi cannot ingest their sessions through OTLP destinations.

## What happens to spans

1. **Session grouping.** Seshi groups incoming spans by `anthropic.session.id`, falling back to Claude Code's `session.id`, then `gen_ai.conversation.id`, and finally the trace ID. Log records are treated as zero-duration spans named after their event, so Claude Code logs flow through the same pipeline. A Managed Agents session spanning multiple traces and threads becomes one Seshi session; a Messages API request without a conversation ID becomes one session per trace.

2. **Normalization and redaction on arrival.** Each span is normalized into session fragments (messages, tool calls, model requests) and processed through redaction rules immediately. Only normalized, redacted data is persisted under the session's `spans/` prefix in the bucket; raw spans are never stored and cannot be read through the API.
   - Duplicate spans from exporter retries are stored once.
   - Repeated chat history messages are stored once per session under `spans/messages/` and referenced by span records, so storage scales linearly with call count rather than quadratically.
   - The HTTP request returns as soon as spans are persisted.
   - Running `seshi redact backfill` re-applies updated redaction rules to stored span records and messages, including unpublished sessions and sessions rejected by the session filter or model review; messages altered by new rules are rewritten redacted and old copies are deleted. Deleting a session removes all of its span records and stored messages.

3. **Assembly and publication.** The worker's `assembler` job (or `seshi sync assemble` via cron when running without a worker) publishes a session after no new spans arrive for the source's `quiet_period` (10 minutes by default), or about 15 seconds after a terminal span (an archived or deleted Managed Agents session, or the root span of a single-trace request).
   - The assembler orders spans, deduplicates repeated history and overlapping SDK/API reports, and runs the session through the standard pipeline (session filter, optional model review, and write).
   - Each LLM call records its `input` as runs of record indexes ([spec/layout.md](../spec/layout.md)), allowing the exact model context to be reconstructed even after compaction or history edits (except resent reasoning that spans never reported).
   - Published sessions are owned by `svc:<source-id>` with `owner_basis: service`.

4. **Late spans.** New spans arriving after publication wake the session. Once quiet again, Seshi republishes it as a continuation if spans append to the end, or as a replacement if spans fall earlier in the timeline.

OTLP sessions are stored under the `otlp-genai` format:

```text
GET /v1/sessions/otlp-genai/<session id>?owner=svc:console-prod
```

### Session contents

| Source attribute or span | Session data |
|---|---|
| `gen_ai.system_instructions` | A `system` record (written whenever it changes) |
| `gen_ai.input.messages` | `user` records and `tool` results (repeated history is dropped) |
| `gen_ai.output.messages` | `assistant` records (text and tool calls), `reasoning`, and `tool` results |
| Tool span (`anthropic.tool_use bash`, `execute_tool …`) | Duration and failure status attached to the matching result; creates a tool call and result if absent from messages (client-side tools) |
| Model request (`chat`, `anthropic.model_request`) | An LLM call: model, provider, timestamps, token usage, stop reason, request ID, parameters, and error |
| `anthropic.session.outcome_evaluation` | An `observation` containing the grader's explanation |
| `anthropic.content.truncated` (span exceeded destination size limit) | `truncated: true` on the LLM call (messages may be missing their end) |
| `anthropic.organization.id`, `anthropic.workspace.id`, `user.id` | Metadata claims (`account_ids`), never used for ownership |

Images and documents are stored as type placeholders (such as `[image]`), matching what the Console exports.

### Token counting

Seshi counts each request's token usage once: from the API request span when present (because child model request spans repeat the same usage), or from each model request in a Managed Agents turn otherwise. Compaction usage inside a Messages API request is not counted separately yet.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `401` | The token is unknown, revoked, or expired. |
| `403 … is not an otlp source in [[sources]]` | The token is not a write-scoped service token for a configured `otlp` source. |
| `403 … is disabled` | The source has `enabled = false` in `seshi.toml`. |
| `413 … limits.max_otlp_bytes` or `… limits.max_otlp_inflated_bytes` | The request exceeds the [batch size](#batch-size) limits. Send smaller batches or raise the named limit key. |
| `404` from the Claude Console | The configured endpoint ends in `/v1/traces`. Set it to `https://<seshi>/otlp`; the Console appends `/v1/traces` automatically. |
| Destination disabled in Claude Console | The Console disables destinations after a redirect (`3xx`, such as `http` to `https`), a non-public endpoint address, or 24 hours of delivery failures. Resolve the root cause and re-enable the destination from its menu. |
| `415` | The exporter sent a `Content-Type` other than `application/x-protobuf` or `application/json`. |
| `partial_success` mentioning "Full content" | The Console destination is in Metadata only mode, or Claude Code is exporting without `OTEL_LOG_USER_PROMPTS=1`. |
| Claude Code sessions have empty tool results | Tool output requires beta traces with `OTEL_LOG_TOOL_CONTENT=1`. |
| No Claude Code sessions appear | `OTEL_EXPORTER_OTLP_PROTOCOL` is set to `grpc`. Seshi accepts OTLP/HTTP only (`http/protobuf` or `http/json`). |
| Sessions appear after a 10-minute delay | This is the default `quiet_period`. Lower `quiet_period` on the source to publish faster. |
| Missing session with `filtered` in source health | The session filter dropped the session as too short (check `[filter]` or the source's `filter`). |
| `pending_sessions` grows in `seshi workers status` | No worker is running (start a worker or run `seshi sync assemble` from cron), or the assembler is failing (check its last error). |
