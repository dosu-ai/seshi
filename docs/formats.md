# Trace formats

Seshi normalizes every supported input into a single canonical trace format (`seshi/trace/1`) for storage, and renders export formats on read.

## Supported input formats

When uploading a transcript to `POST /v1/sessions` ([server.md](http-api-upload.md#upload-a-session)), specify its `format` (both `seshi upload` and the capture uploader detect it automatically). Seshi normalizes each transcript to [Letta trajectory-v1](https://github.com/letta-ai/trajectory) records using `@letta-ai/trajectory` adapters (plus Seshi fixups) or Seshi's native adapters.

| `format` | Description | Chunked uploads |
|---|---|---|
| `claude-code` | Claude Code session log (`~/.claude/projects/…/<session>.jsonl`) | Yes |
| `codex` | Codex rollout log (`~/.codex/sessions/…`) | Yes |
| `copilot-cli` | Copilot CLI session log (`~/.copilot/session-state/<id>/events.jsonl`), including the GitHub Copilot app | Yes |
| `antigravity` | Antigravity step log (`~/.gemini/<surface>/brain/<id>/.system_generated/logs/transcript.jsonl`) from CLI, app, or IDE | Yes |
| `cursor` | Grok Build's agent transcript (IDE and CLI, formerly Cursor and Cursor CLI) | Yes |
| `droid` | Factory Droid session log (`~/.factory/sessions/<folder>/<id>.jsonl`); each subagent writes its own file | Yes |
| `grok` | Session log of the grok CLI, xAI's `grok` command, not Grok Build's CLI (`~/.grok/sessions/<folder, URL-encoded>/<id>/updates.jsonl`); each subagent is a session of its own | Yes |
| `cursor-cloud-api` | Cursor Cloud agent runs streamed from the Cloud Agents API, one JSONL line per run (written by the [Cursor Cloud poller](cursor-cloud.md)) | Yes, at run boundaries |
| `opencode` | OpenCode session export (`format: "json"`) | No (whole documents only) |
| `pi` | pi session log (including forks OMP and OpenClaw) | Yes |
| `omp` | Oh My Pi session log (`~/.omp/agent/sessions/…`): pi's format with a leading title line; parsed identically to `pi`, never auto-detected | Yes |
| `gemini-cli` | Gemini CLI session log (JSONL since v0.39, or legacy JSON document) | No (whole logs only) |
| `datadog-trajectory` | [Datadog Trajectory](#datadog-trajectorys-format) session file | Yes |
| `atif` | [ATIF](#atif-documents) document (`format: "json"`) | No (whole documents only) |
| `devin` | Devin CLI session rebuilt from Devin's database as an ATIF document with embedded subagents (`format: "json"`); parsed identically to `atif`, never auto-detected | No (whole documents only) |
| `trajectory` | [Pre-formatted trajectory-v1 records](#trajectory-v1-records) | Yes |

Two additional ingest paths create sessions directly from spans without a transcript file: OTLP spans ([otlp.md](otlp.md), stored as `otlp-genai`) and Datadog LLM Observability ([datadog.md](datadog.md), stored as `datadog-llmobs`). An S3 source can sync any transcript format listed above from object storage ([s3-sync.md](s3-sync.md)).

## Datadog Trajectory's format

[Trajectory](https://github.com/datadog-labs/trajectory) is Datadog's capture daemon for coding agents (Claude Code, Codex, Grok Build, pi, and other supported clients). It writes one canonical event per line to `~/.trajectory/trajectories/sessions/<date>/session-<id>.jsonl`.

Seshi parses this format directly with a built-in adapter (`@letta-ai/trajectory` does not include one), requiring no Trajectory daemon, CLI, or dedicated endpoint. Upload Trajectory files to `POST /v1/sessions` with `agent: "datadog-trajectory"` and the file contents in `transcript`, either whole or [in chunks](http-api-upload.md#send-only-what-is-new) as the daemon appends. Files without a `session_end` event represent active sessions: Seshi normalizes all available events and appends subsequent chunks as continuations.

### Filing and event mapping

- **Filing and provenance:** Stored under `agent: datadog-trajectory` with trace `source` set to `datadog-trajectory:<client>` (for example, `datadog-trajectory:claude-code`). If the same session is uploaded both natively and via Trajectory, Seshi keeps two distinct archives identifying how each was normalized. `session_id`, `git_branch`, and `parent_session_id` are read from `session_start`.
- **Retained events:**
  - `user_prompt` and `input_prompt` -> `user` records (or `observation` records when attributed to a non-human source).
  - `tool_use` (`phase: pre`) -> tool calls under the client's original tool name.
  - `tool_use` (`phase: post`) -> tool results with `ok` derived from `success`.
  - `agent_message` -> `reasoning` and `assistant` records.
- **Dropped events:** Accounting and lifecycle events (`llm_call`, `turn_end`, `inventory.snapshot`, permissions, and subagent start/stop) are omitted. A subagent's response appears as the `Agent` tool's result, while its own session is recorded in its own file.
- **Missing start event:** Files without a `session_start` event return `422 normalize_missing_session_start`.

> [!NOTE]
> Sessions imported from client history via `trajectory session import` contain no agent prose and include only tool results without calls. Seshi parses them, though most are dropped as `filtered` because they lack conversational content.

## ATIF documents

[ATIF](https://github.com/harbor-framework/harbor/blob/main/rfcs/0001-trajectory-format.md) is Harbor's Agent Trajectory Interchange Format: a single JSON document per session exported by evaluation harnesses (such as [Decant](https://github.com/dosu-ai/decant)). Upload ATIF documents with `agent: "atif"` and `format: "json"`. Seshi normalizes them using `@letta-ai/trajectory`'s `atif` adapter with the following server rules:

- **Whole documents only:** Chunked uploads (`offset > 0`) return `422 bad_chunk` regardless of `format`. Resend a grown document in full to append new steps as a continuation; resend a rewritten document with `replace` as the original writer.
- **Supported versions (`ATIF-v1.0` through `ATIF-v1.8`):** Newer versions fail with `422 normalize_invalid_input` (reporting the unsupported version). The underlying adapter reads up to v1.7; Seshi downgrades v1.8 documents to v1.7 by converting `audio` content parts (the single v1.8 addition) to `[audio]`, matching how the adapter converts images to `[image]`.
- **Harness identification (`agent.name`):** Sessions are filed under `format: atif` (which determines the archive ID), while trace `source` is set to `agent.name` (such as `claude-code`, `codex`, or `copilot-cli`), falling back to `atif` if blank or containing control characters. The trace's `format` field records `atif`.
- **Tool errors (`extra.is_error`):** ATIF has no standard tool success field. If a tool result's `extra.is_error` is a boolean, Seshi derives `ok` from it; otherwise `ok` is omitted.
- **Step metrics as LLM calls:** Each agent step's `metrics` object creates an LLM call linked to that step's records:
  - `prompt_tokens` (which includes cached tokens) -> `input_tokens`
  - `completion_tokens` -> `output_tokens`
  - `cached_tokens` -> `cache_read_input_tokens`
  - `model_name` (falling back to `agent.model_name`)
  - `cost_usd` -> recorded as the call's cost and reported instead of Seshi's own pricing catalog ([cost.md](cost.md))
  - Steps match records by timestamp; two agent steps with identical timestamps do not retain an LLM call. Token IDs and logprobs are dropped.
- **Embedded subagents (`subagent_trajectories`):** Embedded subagents (including nested ones) are extracted prior to normalization and stored as independent `atif` sessions with `parent_session_id` pointing to the embedding session:
  - Each subagent is filed under its own `session_id`, falling back to `<parent>/<trajectory_id>` when missing or already used (or `<parent>/subagent-<n>` if neither exists). Parent `subagent_trajectory_ref` entries matching `trajectory_id` are updated with the assigned `session_id`.
  - Subagents without `schema_version` or `agent` inherit them from their parent. The parent retains each subagent's tool result (`subagent_trajectory_ref`) as JSON text.
  - Parent sessions are written before their subagents; the HTTP response reflects the parent session, and resends return the original response (including subagent writes). If a parent is not stored (filtered or dropped by model review), its subagents are skipped.
  - Subagent rejections (unparseable input, or a key collision with an existing session that has a different parent or no parent) are recorded as individual failures without failing the parent upload.
  - Documents embedding more than 256 subagents fail with `422 normalize_invalid_input`. Subagents can also be uploaded separately with `parent_session_id`.

> [!NOTE]
> The ATIF adapter drops system steps (matching all other adapters) and `extra` fields. Because `cwd` and `git_branch` are not carried into the trace, pass `project` and `branch` explicitly in your upload request.

## Trajectory-v1 records

To upload logs that are already formatted as Letta trajectory-v1 (one JSON record per line), set `agent: "trajectory"`. Both whole and chunked uploads are supported.

Seshi skips normalization, parses and validates each line (returning `422 normalize_invalid_input` for invalid JSON or non-trajectory-v1 records), and runs standard redaction rules. As with all chunked uploads, a chunk's `meta` record is dropped. Trace `source` is taken from the records' `meta`.

## Format detection

To inspect which format Seshi detects for a transcript file, run:

```sh
seshi normalize --json <file>
```

This prints the detected format (under `agent`) along with normalized records, or exits with an error if no format matches. `seshi upload` and S3 sources with `format = "auto"` use the same detector.

Detection inspects the beginning of the file (ignoring a truncated trailing line, or reading opening JSON keys for ATIF, OpenCode, and Gemini CLI) and rejects ambiguous inputs matching multiple formats. Every format above is distinguished automatically except pi forks (OMP and OpenClaw), which share pi's format and report as `pi`. The `omp` format comes from Oh My Pi capture and `seshi upload` of its files.

## Content an agent or a plugin adds

Some agents inject text that the user did not type into a user turn, such as file contents or plugin context visible to the model. Seshi stores this content on its own user record labeled `synthetic: true` with its text preserved unchanged.

Integrators that want to exclude injected content from storage can set `session_capture.omit = true` in the agent's item metadata (exported as `SESSION_CAPTURE_KEY` in `@seshi/formats`). The flag applies only when strictly equal to boolean `true`. When set, Seshi strips the text before redaction or storage and writes a placeholder user record with empty content, `synthetic: true` (when marked by the agent), and `omitted: 1`.

| `format` | Labeled `synthetic` | Metadata location for omit flag | Ignored on |
|---|---|---|---|
| `opencode` | A user message text part with `synthetic: true` (such as an `@`-mention file read or plugin context) | The part's `metadata` | Assistant message parts (text, reasoning, tool calls, and results) |
| `pi`, `omp` | A `custom_message` entry added by an extension (`pi.sendMessage` or `before_agent_start`), stored as a user message | The entry's `details` | `message` entries (user prompts, assistant messages, and tool results including their `details`) |

Labels are matched to records by item ID (an OpenCode part's `id` or a pi entry's `id`), so items lacking an ID cannot be labeled:
- Flagged OpenCode parts without an `id` are dropped without creating a record.
- pi `custom_message` entries without an `id` are not stored.
- Unflagged synthetic content is never rewritten, reclassified, or dropped.
- Other formats do not support per-item metadata, so `session_capture.omit` does not apply to them.
- `synthetic` and `omitted` labels exist only in the canonical trace: they are stripped in the `letta` render and excluded from `content_hash`.

### Compaction

When an agent compacts its context window, it replaces prior history with a summary so the model no longer sees earlier messages. Because the raw transcript preserves all messages, Seshi marks the summary's user record with `compaction: true` and `synthetic: true`. Subsequent model calls are understood to see only the summary and records following it (system prompts and tool definitions are not in the transcript).

| `format` | Labeled `compaction` |
|---|---|
| `claude-code` | User rows marked `isCompactSummary`, written after `/compact` or automatic compaction |

## What seshi writes

Every ingested session is stored in the canonical `seshi/trace/1` format ([`spec/schemas/trace.schema.json`](../spec/schemas/trace.schema.json)). It contains trajectory-v1 records, events, and a content hash, along with metadata preserved from raw transcripts: per-LLM-call model and token usage, record IDs, tool call IDs and timings, synthetic/omitted flags (`synthetic`, `omitted`), compaction markers (`compaction`), and provenance.

### Model and token usage extraction

- **Claude Code:** Reads `message.model` and `message.usage` per request.
- **Codex:** Reads `turn_context` model and `token_count` per model response. *(A Codex chunk split between a response and its `token_count` leaves that response's records without an LLM call.)*
- **pi:** Reads `model` and `usage` on each assistant message (`input` excludes cached tokens across all providers, matching Anthropic's convention).
- **OTLP and Datadog:** Reads span usage attributes.

For the storage layout (immutable content-addressed traces, one pointer per session, and an append-only change feed), see [`spec/layout.md`](../spec/layout.md).

### Export and render formats

Alternative formats are rendered on read via `GET /v1/sessions/:format/:id/trace?render=` or `seshi sessions export --format`:

| Render format | Output |
|---|---|
| `seshi` *(default)* | The stored canonical `seshi/trace/1` trace. |
| `letta` | Letta trajectory-v1 (`sessionstorage/trace/1`): plain trajectory-v1 records with events and hash, omitting `llm_calls` and `provenance`. |
| `otlp` | An OTLP/HTTP JSON `ExportTraceServiceRequest` containing OpenTelemetry GenAI spans (`invoke_agent`, one `chat` span per model turn with `gen_ai.usage.*`, and one `execute_tool` span per tool call), ready to post to any collector. Lossless: Seshi can reconstruct the canonical trace from it. |
| `atif` | An ATIF-v1.7 document containing token usage and cost (using reported `cost_usd`, or Seshi's catalog price) as step metrics, plus `total_cost_usd` when every call has a cost. Tool results containing a `subagent_trajectory_ref` are restored as refs, and referenced subagent sessions (and their descendants) are embedded once under their parent in `subagent_trajectories` with their session ID as `trajectory_id` (up to 256, provided metadata lists the referencing session as parent and the caller has read access); other refs remain as stored. Token counts follow ATIF rules (`prompt_tokens` includes cached tokens). |

`content_hash` is computed strictly from records (never from timestamps), so re-exporting an unchanged conversation writes nothing new. Golden test fixtures in `spec/testdata/` and each integration's `testdata/` pin this behavior.
