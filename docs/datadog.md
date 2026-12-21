# Datadog sync

Seshi can sync coding-agent sessions from Datadog LLM Observability. [Datadog Trajectory](https://github.com/datadog-labs/trajectory) publishes each captured session to Datadog as one trace per turn. Because LLM Observability has no push export, a Seshi worker polls the Datadog Export API (`POST /api/v2/llm-obs/v1/spans/events/search`) and reassembles each session from its turns. Nothing needs to be installed on developer laptops.

> [!WARNING]
> Datadog marks the Export API as preview. Seshi validates the response shape it was tested against and fails runs loudly (`the Datadog Export API answer changed shape: …`) instead of silently treating schema changes as empty results.

## Setup

1. **Create Datadog API and application keys.** The application key requires read access to LLM Observability. If your Datadog organization supports scoped keys, create a scoped application key with only the `llm_observability_read` permission.

2. **Add a `datadog` source to `seshi.toml`.** Keys use secret references, so you can commit the configuration file safely:

   ```toml
   [[sources]]
   id = "datadog-prod"
   type = "datadog"
   site = "datadoghq.com"          # or datadoghq.eu, us5.datadoghq.com, ap1.datadoghq.com, etc.
   api_key = { env = "DD_API_KEY" }
   app_key = { env = "DD_APP_KEY" }
   ml_app = "coding-agents"        # Trajectory's default ml_app
   # tags = ["env:prod"]           # key:value pairs; a span must match all listed tags
   # visibility = "owner"          # default: default_visibility (org)
   # interval = "5m"               # polling frequency
   # overlap = "10m"               # how far before the checkpoint each run re-reads
   # lag = "2m"                    # how far behind current time each run stops
   # backfill = "7d"               # how far back the first run reads
   # page_size = 500               # spans per page (Datadog allows up to 5000, 50 MB)
   # quiet_period = "10m"          # publish a session after this much span inactivity
   ```

   See [config.md](config-sources.md) for every source field. To route requests through a proxy, set `api_url` to override `https://api.<site>`. Because keys travel in request headers, `api_url` must use `https` (plain `http` is permitted for `localhost` only).

3. **Restart `seshi serve` with the worker role.** Confirm polling with `seshi sync status datadog-prod`, or trigger a single poll with `seshi sync run datadog-prod` (useful for testing or cron). If you run without a worker, also schedule `seshi sync assemble` via cron: polling stores spans, and the assembler publishes sessions.

## Polling and checkpoints

Each polling run queries a single time window, oldest spans first, one page at a time:

- **Time window:** Runs from `checkpoint - overlap` (catching spans indexed late by Datadog) through `now - lag`.
- **Initial run:** Starts at `now - backfill`.
- **Overlap deduplication:** Spans already ingested from the overlap window are skipped by span ID.
- **Checkpointing:** The checkpoint (`sources/<id>/checkpoint.json`) is saved after each page once its spans are written to the span store.
- **Pagination handoff:** After reading 20 pages, a run hands off immediately to the next run, which resumes from the saved page cursor. If Datadog rejects a stale cursor, the poller restarts the time window from the beginning.

### Retries and error handling

- **Rate limits (`429`):** Seshi honors `Retry-After` or `X-RateLimit-Reset` up to 5 minutes. If Datadog requests a longer wait, the run fails so job backoff takes over.
- **Transient failures:** `5xx` responses, network errors, and 2-minute request timeouts are retried automatically.
- **Authentication errors (`401`, `403`):** Immediately fail the run with the reported reason.
- **Redirects (`3xx`):** Never followed (to avoid leaking API keys to another host). Redirects fail the run and report the status code.
- **Checkpoint safety:** A failed run leaves the checkpoint unchanged so the next run retries the same spans.

## Session assembly

1. **Grouping.** Spans are grouped into sessions by `trajectory.session_id` (present on every Trajectory turn span), falling back to `trajectory.trace_correlation.session_id` (compaction and correlation spans), and finally a `session_id` tag (native LLM Observability sessions for non-Trajectory apps).
   - Spans without a session identifier and Trajectory's automated oversight traces are skipped and counted in the run's log output.
   - Malformed items missing a span ID, trace ID, or start time are skipped and recorded once per page as `unreadable_spans` under `sources/<source-id>/failed/` (viewable via `seshi sync failed <source-id>` and counted as `failed` in source health); valid spans on the same page are stored normally. These failure records are not deduplicated, so an unreadable item seen again during an overlap or window restart creates another record.

2. **Normalization and redaction.** Spans are normalized and redacted on arrival into the span store, matching the OTLP pipeline ([otlp.md](otlp.md#what-happens-to-spans)). The server's built-in and operator redaction rules run across span text, tool calls, and LLM call errors, recording rule match counts per span record. Unredacted data is never stored.

3. **Assembly and publication.** The worker's `assembler` job publishes a session once no new spans arrive for the source's `quiet_period`.
   - Published sessions belong to `svc:<source-id>` with `owner_basis: service` and inherit the source's `visibility`.
   - `metadata.redaction` counts each match once across the session.
   - Model review runs before storage: any `[[review.policies]]` entry targeting the Datadog source applies, and dropped sessions are recorded under `sources/<source-id>/dropped/`.

Datadog sessions are stored under the `datadog-llmobs` format:

```text
GET /v1/sessions/datadog-llmobs/<session id>?owner=svc:datadog-prod
```

### Session contents

Because Trajectory turns repeat information across spans (a turn's output duplicates its final message, and LLM span inputs duplicate conversation history), Seshi extracts each piece of data from one authoritative source:

| Source span or attribute | Session data |
|---|---|
| Turn root input (`trajectory.semantic_type:turn`) | `user` record |
| Agent message output (`agent_message`, `inference-N`) | `assistant` record (and `reasoning`) |
| Turn root output | `assistant` record (used only when no agent message provides one) |
| Tool span | Tool call and result, including duration and failure status |
| Compaction span | `observation` |
| LLM spans | Turn LLM calls (model, provider, timestamps, token usage, stop reason, parameters, error): uses real captured calls (`trajectory.llm_call:true`) linked to their agent messages, or falls back to the synthetic span with turn totals (`trajectory.placeholder_llm_span:true`) linked to the turn's last message. Each turn's tokens are counted once. |
| `trajectory.user_email`, `git.email`, `trajectory.user`, `github.username` | Metadata claims (never used for ownership) |
| `project_dir` | Session `project` |

For non-Trajectory LLM Observability apps, Seshi reads spans by span kind: LLM span messages (dropping repeated history), falling back to trace root input and output, plus tool spans.

## Capture level

Session completeness depends on the Trajectory destination's capture level. At `minimal`, Trajectory exports only IDs, timestamps, and token counts with no conversation text. Those nearly empty sessions are dropped by the session filter and counted as `filtered` in source health.

If `seshi sync status <id>` reports mostly `filtered` sessions, raise Trajectory's capture level to `standard` or `full` for this destination.

## Reprocessing

To re-read spans starting from a specific timestamp (within Datadog's LLM Observability retention window), run:

```sh
seshi reprocess --source datadog-prod --since 2026-11-01
```

- Omitting `--since` resets the source to its configured `backfill`.
- Providing a `--since` timestamp later than the current checkpoint leaves the checkpoint unchanged (spans after it are already unread and will be fetched normally).
- Future `--since` timestamps are rejected.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Datadog answered 403 … (check api_key and app_key…)` | Invalid key, key for a different Datadog site, or an application key missing `llm_observability_read`. |
| `the Datadog Export API answer changed shape` | Datadog changed the preview API schema and the poller requires an update. The checkpoint did not advance. |
| `Datadog answered 30x (a redirect, not followed…)` | `site` or `api_url` points to a redirecting host (often `app.` instead of `api.`, or a proxy). Point it directly at the API host. |
| `Datadog rate-limited the search for …s` | Datadog requested a retry wait exceeding 5 minutes; the worker job will retry later with backoff. |
| Sessions appear late | `lag`, `interval`, and `quiet_period` are additive; a turn typically appears after roughly the sum of all three. |
| Missing sessions with `filtered` in health | Trajectory is configured at `minimal` capture level, or the session filter rejected the session as too short (`[filter]` or the source's `filter`). |
| `unreadable_spans` in `seshi sync failed` | Some page items were not valid spans and were skipped while valid items were stored. Datadog's response shape may be drifting from the documented schema. |
| `… without a session tag, skipped` in logs | Spans belong to an app that does not set a session identifier. Filter them out with `ml_app` or `tags`. |
| Session also exists under `datadog-trajectory` | The same session was also uploaded directly from the Trajectory daemon's file. Both sessions are stored with matching `native_session_id`. |
