# Claude Compliance API sync

seshi can read Claude's cloud sessions out of Anthropic's Compliance API: threads in Claude's
projects, Cowork sessions in the cloud, and Claude Tag sessions started in Slack. A seshi worker
polls the API's remote sessions with a Compliance Access Key, and appends each session's new
messages to its seshi session. Nothing runs in the sessions' VMs and nothing is committed to
repositories.

Cowork and Claude Tag sessions get no server-managed settings, so seshi's plugin does not reach
them; this sync does. A thread in Claude's projects can be captured either way: this sync reads
it, and so does seshi's Claude Code plugin from inside the thread's VM when the project's cloud
environment is set up for it ([capture.md](capture.md#threads-in-claudes-projects)). The sync
filters by product, not by project. Leave `claude_projects` out of `product_surfaces` only when
every project with threads runs them in an environment set up for the plugin. Otherwise keep it,
and threads from those projects are stored twice. Claude Code cloud sessions started at
claude.ai/code are not in the API; capture those with the plugin or with committed hooks
([capture.md](capture.md#claude-code-cloud-sessions)).

## Set it up

1. The API is for Claude Enterprise organizations only. An organization admin creates a
   Compliance Access Key with the `read:compliance_user_data` scope
   ([Set up the Compliance API](https://platform.claude.com/docs/en/manage-claude/compliance-api-access)). The key reads every member's sessions in the organizations it
   covers: keep it as you would any key that reads everyone's work.
2. Add a source to `seshi.toml`. The key is a secret reference, so the file can be committed:

   ```toml
   [[sources]]
   id = "claude"
   type = "claude-compliance"
   api_key = { env = "ANTHROPIC_COMPLIANCE_ACCESS_KEY" }
   # interval = "5m"            # how often it polls
   # lookback = "30d"           # sessions created this long ago or less are read when they change
   # product_surfaces = ["claude_projects"]   # default: every product
   # organization_ids = ["91012d09-…"]        # default: every organization the key reads
   # user_ids = ["user_01…"]    # at most 10; default: every user
   # max_sessions = 50          # transcripts read per poll; the rest wait for the next one
   # visibility = "owner"       # default: default_visibility (org)
   ```

3. Reload or restart `seshi serve` (with the worker role). `seshi sync status claude` says the
   source is polled; `seshi sync run claude` polls it once.

Sessions belong to the source's service account, `svc:claude`. The person the API names
(the session's owner, or for a Claude Tag session the person who started it) is recorded as
claims, `email` and `account_ids.anthropic`, never as the owner. Each session is labelled with
where it ran: `claude.surface` (`claude_projects`, `cowork_remote`, `claude_tag`, …),
`claude.project` (the project's id), `claude.scheduled_task` and `claude.agent` when the API
names them.

## How it reads

Each poll:

1. lists every remote session created within `lookback` (`GET /v1/compliance/apps/sessions/remote`,
   all pages). The API has no `updated_at` filter, so the whole window is listed every poll;
2. skips a session whose `updated_at` has not moved since it was last read, one still `pending`,
   and one whose product is not in `product_surfaces`;
3. reads the rest, oldest first, up to `max_sessions`: the whole transcript, every page, with
   tool inputs and results up to the API's maximum (about 1 MiB each, not its 10,000-byte
   default);
4. appends the messages after the last one stored, one line each (`claude-compliance-api`), and
   saves the checkpoint.

When the last message stored is no longer in the transcript (the API marks a compaction by
rewriting what follows it), or has changed since it was stored (it was still being written), the
whole transcript is sent again and replaces the session. A
session the session filter kept nothing of (too short) is sent whole again once it changes.

A session created before `lookback` is not listed any more, so what it gains after that is not
read. Raise `lookback` for long-lived threads; every poll lists the whole window, so a long one
costs more list requests.

The checkpoint (`sources/<id>/checkpoint.json`) keeps, per session, the `updated_at` it last
read, the last message stored and its hash, the session's log length, when the session was
created, and any failures in a row;
entries older than `lookback` leave it. `seshi reprocess --source <id> --since …` reads every
session in the window again and replaces what is stored.

A `429` (the Compliance API's rate limits, or a busy transcript read) is retried after its
`retry-after` (a wait over a minute fails the poll instead), as is a `5xx`. A key the API refuses
(`401`, `403`) fails the poll. A transcript that cannot be read (a page too large, say), or that
the server refuses, is logged and tried again later: after 5 minutes, then twice as long each
time, at most a day, so it never holds up the other sessions.

## What a session holds

| From the API | Becomes |
|---|---|
| a user message's text | `user` records |
| an assistant message's text | `assistant` records |
| a `tool_use` block | an assistant tool call; its `input` is the API's JSON string (not valid JSON when the API cut it) |
| a `tool_result` block | a `tool` result, failed when `is_error` |
| `[… content not shown]` (the system prompt, an image) | an `observation` |
| a message with `content_unavailable` | an `observation` saying so |

What the API leaves out, the session does not have either: thinking, images and other binary
content, the system prompt, tool definitions, and files attached to a chat.
