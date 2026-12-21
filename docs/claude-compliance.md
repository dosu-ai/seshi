# Claude Compliance API sync

Seshi can sync Claude cloud sessions from Anthropic's Compliance API, covering threads in Claude projects, cloud Cowork sessions, and Claude Tag sessions started in Slack. A Seshi worker polls the API's remote sessions endpoint using a Compliance Access Key and appends new messages to each corresponding Seshi session. Nothing runs inside session VMs and nothing is committed to repositories.

## Supported surfaces

| Claude surface | Captured by Compliance API sync? | Notes |
|---|---|---|
| **Cowork (cloud)** | Yes | Does not receive server-managed settings, so Seshi's plugin cannot capture it. |
| **Claude Tag (Slack)** | Yes | Does not receive server-managed settings, so Seshi's plugin cannot capture it. |
| **Claude projects threads** | Yes | Can also be captured from inside the thread's VM by Seshi's Claude Code plugin ([Claude Code cloud sessions](claude-code-cloud.md#threads-in-claudes-projects)). |
| **Claude Code cloud (`claude.ai/code`)** | No | Not exposed by the Compliance API. Capture using the plugin or committed hooks ([Claude Code cloud sessions](claude-code-cloud.md)). |

> [!TIP]
> The sync filters by product surface rather than by individual project. Omit `claude_projects` from `product_surfaces` only if *every* project with threads runs in a cloud environment configured for the Seshi plugin. Otherwise, keep `claude_projects` enabled (threads from plugin-enabled projects will be stored twice).

## Setup

1. **Create a Compliance Access Key.** The Compliance API requires a **Claude Enterprise** organization. Have an organization admin create a Compliance Access Key with the `read:compliance_user_data` scope ([Set up the Compliance API](https://platform.claude.com/docs/en/manage-claude/compliance-api-access)).

   > [!WARNING]
   > This key grants read access to every member's sessions across all organizations it covers. Store and handle it accordingly.

2. **Add a `claude-compliance` source to `seshi.toml`.** The key uses a secret reference so you can commit the configuration file safely:

   ```toml
   [[sources]]
   id = "claude"
   type = "claude-compliance"
   api_key = { env = "ANTHROPIC_COMPLIANCE_ACCESS_KEY" }
   # interval = "5m"                           # polling frequency
   # lookback = "30d"                          # read updates for sessions created within this window
   # product_surfaces = ["claude_projects"]    # default: all product surfaces
   # organization_ids = ["91012d09-…"]         # default: all organizations readable by the key
   # user_ids = ["user_01…"]                   # up to 10 user IDs; default: all users
   # max_sessions = 50                         # transcripts fetched per poll; remainder wait for next poll
   # visibility = "owner"                      # default: default_visibility (org)
   ```

3. **Reload or restart `seshi serve` with the worker role.** Confirm polling with `seshi sync status claude`, or trigger a single poll manually with `seshi sync run claude`.

### Ownership, claims, and labels

- **Owner:** All synced sessions belong to the source's service account (`svc:claude`).
- **Claims:** The user identified by the API (the session owner, or the initiating user for a Claude Tag session) is stored under metadata claims (`email` and `account_ids.anthropic`), never as the session owner.
- **Labels:** Each session is automatically labeled with its origin when provided by the API: `claude.surface` (`claude_projects`, `cowork_remote`, `claude_tag`, etc.), `claude.project` (project ID), `claude.scheduled_task`, and `claude.agent`.

## Polling and checkpoints

Each polling cycle executes four steps:

1. Lists every remote session created within `lookback` (`GET /v1/compliance/apps/sessions/remote`, across all pages). Because the API provides no `updated_at` filter, the entire window is listed on every poll.
2. Skips sessions whose `updated_at` has not changed since the last read, sessions still in `pending` status, and sessions whose product surface is not in `product_surfaces`.
3. Fetches remaining sessions, oldest first, up to `max_sessions`. Each transcript is read completely across all pages, requesting tool inputs and outputs up to the API maximum (~1 MiB each instead of the 10,000-byte default).
4. Appends all messages added after the last stored message as one JSONL line each (`claude-compliance-api`) and saves the checkpoint.

### Compactions, filtering, and lookback

- **Transcript rewrites:** If the last stored message is no longer present in the transcript (which occurs when the API rewrites subsequent messages after compaction) or has changed since it was stored (it was still streaming), Seshi resends the entire transcript to replace the stored session.
- **Filtered sessions:** A session discarded by the session filter (too short) is resent in full the next time it updates.
- **Lookback window:** Sessions created earlier than `lookback` are no longer listed, so subsequent updates to those threads are not captured. Increase `lookback` to cover longer-lived threads, keeping in mind that larger windows require more list API calls per poll.

### Checkpoints and reprocessing

The checkpoint (`sources/<id>/checkpoint.json`) stores per-session `updated_at`, last stored message ID and hash, session log length, creation time, and consecutive failure count. Entries older than `lookback` are pruned automatically.

To re-read and replace every session within a time window, run:

```sh
seshi reprocess --source claude --since 2026-11-01
```

### Retries and error handling

- **Rate limits (`429`) and server errors (`5xx`):** Retried automatically using the `retry-after` header. If a `429` wait exceeds 1 minute, the poll fails instead so job backoff takes over.
- **Authentication errors (`401`, `403`):** Immediately fail the entire poll.
- **Per-transcript errors:** If a single transcript cannot be read (such as an oversized page) or is rejected by Seshi, the poller logs the error and retries that session with exponential backoff (starting at 5 minutes and doubling up to 24 hours) without blocking other sessions.

## Session contents

| API field or content block | Session data |
|---|---|
| User message text | `user` records |
| Assistant message text | `assistant` records |
| `tool_use` block | Assistant tool call (`input` contains the API's JSON string, which may be invalid JSON if truncated by the API) |
| `tool_result` block | `tool` result (marked failed when `is_error` is true) |
| `[… content not shown]` (system prompt or image) | `observation` |
| Message with `content_unavailable` | `observation` reporting unavailable content |

Content omitted by Anthropic's Compliance API does not appear in synced sessions: extended thinking, images and other binary attachments, system prompts, tool definitions, and files attached to a chat.
