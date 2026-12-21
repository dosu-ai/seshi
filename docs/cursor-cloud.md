# Cursor Cloud sync

Seshi can sync Cursor Cloud agent sessions from Cursor's Cloud Agents API. A Seshi worker polls the API using a Cursor API key, replays each completed run's event stream, and appends it to the agent's session. Nothing is committed to repositories and nothing executes on Cursor's VMs.

> [!NOTE]
> API sync is the only way to capture Cursor Cloud agents. Hooks cannot capture them because cloud agent VMs do not write a local transcript file ([capture.md](capture.md#cursor-cloud-agents)).

## Setup

1. **Create a Cursor API key.** Generate a key in the Cursor dashboard under **Integrations**.
   - Per [Cursor's API reference](https://cursor.com/docs/cloud-agent/api/endpoints), `GET /v1/agents` returns only the authenticated account's agents.
   - A member key reads that member's agents.
   - A [service account](https://cursor.com/docs/account/enterprise/service-accounts) key reads only agents started by that service account (such as automations), not the rest of the team's agents.
   - Team Admin keys do not work with the Cloud Agents API.

2. **Add a `cursor-cloud` source to `seshi.toml`.** The key uses a secret reference so you can commit the configuration file safely:

   ```toml
   [[sources]]
   id = "cursor-cloud"
   type = "cursor-cloud"
   api_key = { env = "CURSOR_API_KEY" }
   # interval = "5m"       # polling frequency
   # lookback = "25h"      # how far back Cursor retains a run's event stream
   # max_streams = 20      # maximum run streams opened per poll
   # usage = true          # also fetch each run's token usage
   # visibility = "owner"  # default: default_visibility (org)
   ```

   To point at a test server, set `api_url` to override `https://api.cursor.com`. Because the API key travels in a request header, `api_url` must use `https` (plain `http` is permitted for `localhost` only).

   To capture a team's agents, configure one source per member key. Because each key exposes only its own account's agents, separate sources will not duplicate agents. *(This behavior follows Cursor's documentation and has not yet been verified against the live API. If two sources ever read the same agent, each stores it under its own `svc:<id>` owner.)*

3. **Restart `seshi serve` with the worker role.** Verify polling with `seshi sync status cursor-cloud`, or run a single poll immediately with `seshi sync run cursor-cloud`.

Synced sessions belong to the source's service account (`svc:<id>`). Sessions captured with a member key include that member's email, name, and Cursor user ID as metadata claims; sessions captured with a service account key include no user claims.

## The 24-hour window

Cursor retains each run's event stream for 24 hours (`X-Cursor-Stream-Retention-Seconds: 86400`). After expiration, the stream endpoint returns `410` and the run's tool calls can no longer be retrieved.

At the default 5-minute polling interval, the worker has roughly 23 hours of margin. If the worker is down for longer than the retention window, runs that ended during the outage are lost and recorded in `seshi sync failed <id>` as `stream_expired`. In live API testing, the poller captured every run a median of 3 minutes after completion.

> [!NOTE]
> It is unverified whether Cursor measures the 24-hour retention window from a run's start or completion. A run lasting nearly a full day may expire before the poller can read it.

## Polling and checkpoints

Each polling cycle performs five steps:

1. Lists all agents visible to the API key (`GET /v1/agents`).
2. Skips agents whose `updatedAt` has not changed since all runs were last read, agents untouched longer than `lookback` on the initial poll, and agents working in excluded repositories ([The org's exclude list](#the-orgs-exclude-list)).
3. Lists runs for remaining agents (`GET /v1/agents/{id}/runs`), oldest first.
4. Replays each completed, unstored run (`GET …/runs/{runId}/stream`), retrying up to three times if a stream disconnects before its `result` event.
5. Appends each run as one JSONL line to the agent's session and saves the checkpoint.

An in-progress run blocks subsequent runs for that agent so the session log strictly appends in chronological order. Follow-up prompts sent to an idle agent, even days later, append as new runs on the same session. Task subagent steps arrive inside their parent's run.

### Checkpoints, filtering, and conflicts

- **Checkpoints:** `sources/<id>/checkpoint.json` records each agent's last seen `updatedAt`, session log length, and last processed run, updated after every agent. Agents with no stored data are pruned after 90 days of inactivity.
- **Filtered runs:** Runs discarded by the session filter (too short) are carried forward. The poller re-reads and submits them ahead of the agent's next run while they remain within `lookback`, so sessions that grow past the filter start from their first run. If a poll cannot read a carried run completely, it defers the next run rather than storing it out of order; if Cursor no longer retains the carried run, it is logged as `stream_expired`. Runs rejected by the ingestion pipeline (`sync failed`) are not retried.
- **Session conflicts:** If the stored session length does not match the checkpoint (for example, due to a lost or restored checkpoint, or another source writing to the same agent), the poller pauses that agent and records `session_conflict` rather than appending out of sequence. Once no other source writes to it, run `seshi reprocess --source <id> --since <time>` to release paused agents and resume from the end of their stored sessions.

> [!CAUTION]
> Never run `seshi reprocess` without `--since` on a `cursor-cloud` source. Rewinding to the beginning clears every tracked session length, causing every agent with a run in the last day to enter `session_conflict`.

### Retries and error handling

- **Per-agent errors:** Failures on a single agent (such as `404` or an interrupted stream) are logged and retried on the next poll without blocking other agents.
- **Rate limits and server errors:** `429` and `5xx` responses are retried twice, honoring `Retry-After` up to 1 minute.
- **Stalled streams:** A stream that sends no data (not even a heartbeat) for 60 seconds is treated as stalled.
- **Authentication errors:** `401` and `403` responses fail the entire poll immediately.
- **Pagination cap:** Listings exceeding 20,000 agents (or 20,000 runs for a single agent) fail the poll rather than silently truncating results.

## Stream rate limits

Cursor allows 20 run-stream opens per minute and 600 per hour per member or service account across all of their API keys. The poller paces stream opens against both limits, draining backlogs at roughly 20 runs per minute. If the next open would require waiting longer than 1 minute, the poll stops opening streams and leaves the remaining runs for the next cycle.

`max_streams` caps the total streams opened in a single poll. Increasing `max_streams` makes individual polls run longer rather than faster.

## The org's exclude list

The server's `[capture] exclude` rules ([config.md](config-capture.md#keep-repositories-out-captureexclude)) run before any agent data is fetched. On every poll, Seshi normalizes each agent's `repos[].url` the same way laptops normalize git remotes (so `https://github.com/Acme/App.git` and `git@github.com:acme/app` match identically) and checks them against repository entries:

- An agent working in a listed repository is excluded completely: none of its runs are listed, replayed, stored, or indexed.
- An agent associated with multiple repositories is excluded if any one of them matches.
- Agents with no repository never match, and local directory path entries (used on laptops) never match cloud agents.

Each time an excluded agent changes, it increments `excluded` once in `seshi sync status` and appears in the poll's log summary. Config reloads apply starting on the next poll. Adding a repository stops future runs while keeping previously stored sessions.

Runs created while an agent is excluded are skipped permanently: the poller records Cursor's `updatedAt` timestamp each time it excludes the agent, and if the exclusion is later removed, only runs created after that timestamp are appended to the stored session.

## The org's tool-call redaction list

The server's `[capture] redact_tool_calls` rules ([config.md](config-capture.md#store-sessions-without-tool-calls-captureredact_tool_calls)) match the same normalized repositories after the exclude list (if a repository appears in both lists, exclusion takes precedence).

Matching agents are synced and stored normally, except the pipeline replaces every tool call's input and output with `[redacted:tool-call]` before storage or indexing:

- **Preserved:** Prompts, agent text and thinking, tool call names and IDs, call ordering, failure status, and non-string argument keys and numbers (such as a shell call's timeout).
- **Redacted:** All tool input string values and tool outputs.
- **Metrics:** `redaction.counts` records the number of replacements under `tool-call`.

Config reloads apply starting with the next stored run; previously stored runs remain unchanged.

## Session contents

Seshi populates `repo` from the agent's normalized repository (`github.com/acme/app`), `project` from the repository name (`app`), and `branch` from the run's branch. Because Cursor's API does not report a commit SHA for runs, Cursor Cloud traces contain no commit field.

Sessions use the `cursor-cloud-api` format ([formats.md](formats.md)): one JSONL line per run containing the Get A Run payload, token usage, and Cursor stream events (excluding heartbeats and redundant text, thinking, and token deltas). From this payload, Seshi builds the user's message, the agent's thinking and replies, and every tool call with its arguments, result, and event timestamp.

Each run's usage entry (`usage = true`, the default) becomes one LLM call that the run's assistant and reasoning records name: its input, output, cache read, and cache write tokens, and its cost from Cursor's `cost.rawCostCents` (sent by the API though not in its documentation; `chargedCents`, what Cursor billed after included usage, is not used). Cursor reports usage per run, not per model request, and names no model for a run, so the call has no model and is priced from Cursor's cost alone. Runs stored before this change keep no calls: the server keeps no raw logs, so their usage was not stored.

If a run's stream contains no user message (none observed so far), Seshi inserts a synthetic placeholder user turn: `[this run's prompt is not in Cursor's stream]`.

**Omissions from Cursor's API:**
- **Read file contents:** A `read_file` result includes only the file path, byte size, and line count.
- **Long shell output:** Cursor retains only the final ~5,000 characters, prefixed with `[... earlier output omitted: N lines, M characters dropped from the start ...]`.

Edit results include the complete file contents after the edit (`afterFullFileContent`), so Seshi's redaction rules inspect edited files in addition to shell commands and output.
