# Devin Cloud sync

Seshi can read Devin Cloud sessions through Devin's ACP endpoint. A Seshi worker polls with a
member's personal access token, replays each of that member's sessions with new activity, and
stores it as the same ATIF document a local Devin session becomes (the `devin` format). Nothing
runs on Devin's machines.

Hooks cannot capture Devin Cloud: its agent runs off the session's machine, so no hook fires and
no transcript is written there, and the Devin CLI keeps no local copy of a cloud session.

## Set it up

1. Create a personal access token in Devin (Settings, Devin API, personal access tokens). It acts
   as you, with your permissions, in every organization you are in: give it a short expiry and
   rotate it. The server holds one such token per member, so only the account seshi runs as and
   the admins who run it should be able to read `seshi.toml` and the environment or file each
   `token` names. If the tab is missing, an admin turns personal access tokens on for the team.
2. Find your organization's id (`org-…`, in the Devin web app's settings, or `org_id` from
   `GET https://api.devin.ai/v3/self` with the token).
3. Add a source to `seshi.toml`, one per member:

   ```toml
   [[sources]]
   id = "devin-alice"
   type = "devin-cloud"
   token = { env = "DEVIN_TOKEN_ALICE" }
   org_id = "org-…"
   # interval = "5m"       # how often it polls
   # lookback = "25h"      # how far back the first poll looks
   # max_sessions = 20     # sessions after which a poll reads no more
   # full_output = false   # download full command output and edited files
   # visibility = "owner"  # default: default_visibility (org)
   ```

   `api_url` replaces `https://api.devin.ai` (a test server); it must be `https`, or `http` to
   localhost only.
4. Restart `seshi serve` (with the worker role). `seshi sync status devin-alice` says the source
   is polled; `seshi sync run devin-alice` polls it once.

## What it reads

Only sessions the token's member started in `org_id`. The token can list other members' sessions
in the organization; the source never opens them. A child session Devin starts for a sub-task is
a session of its own, stored with its parent's id (`parent_session_id`).

A session is read once it stops running and has new activity since it was last read. Reading a
session does not wake it or count as activity in Devin. Each read sends the whole session: it is
appended to what is stored when it extends it, and replaces it when it does not.

A session whose read fails is read again on the next poll. After 5 failed reads in a row it is
let go, with the child sessions waiting on it, and recorded as `read_failed` in
`seshi sync failed <id>`. A session let go is read again once its own activity moves, or after
`seshi reprocess --source <id> --since <time>`. When a child's activity moves, the parent it was
let go with is read once more; should that read fail too, both are let go again.

Devin's replay holds only the first 1,000 characters of a command's output, and for some edits
only links to the files. By default the source stores that start, ending with a note that the
rest was not downloaded, and names such an edit without its change.

`full_output = true` downloads the full output, and each edited file before and after the edit,
through `_cognition.ai/resource/load`, the call Devin's web app uses. It is not in Devin's
published API, so it is off by default: should Devin change it, every session would be stored
without its outputs and read again on the next few polls. When a download fails, the stored
output is the start Devin sent, with the same note, and the session is read again on the next
few polls, then kept as it is. A download longer than 1,000,000 characters keeps its first and
last 500,000; an edited file that large is named without its change.

## The org's exclude and redaction lists

The lists are matched against the repositories Devin names for a session: the ones it was
created on or set up for, its Repositories setting, and any its events name. A bare
`owner/name` also matches an entry that names it on GitHub, GitLab or Bitbucket. A repository
Devin does not name, such as one an environment clones on its own, cannot be matched.

After 90 days of inactivity the connector moves repository names out of the
polling checkpoint into a separate record per session in the source's store. A later replay includes earlier tool output, so
removing a repository from Devin’s settings does not remove it from these
checks. Reprocessing from the start clears polling progress while preserving exclusions and
repository history. If the checkpoint is unreadable, restore it before reprocessing.
The displayed repository still comes from the current session.

A child session follows its parent, and the parent its own, up the chain: it is matched by their
repositories too, and left out when any of them is. Its parent is read first; one this source has
not read is looked up, and read for its repositories and its own parent only if the member
started it. Seshi never opens another member's session or a session the lookup cannot see.
Any repositories recorded earlier still count for exclusions and redaction. Each replay counts
toward `max_sessions`.

A session whose repository `[capture] exclude` names is not stored, and stays out for good, even
after the entry is removed: Devin replays a whole session, so reading it later would bring back
what was written while it was excluded. `seshi sync status` counts these as `excluded`. A
session `[capture] redact_tool_calls` names is stored with its tool calls redacted.

## What a session holds

- What you and Devin wrote, Devin's thinking, and each command, edit and Devin tool call with
  its result. A command's exit code is kept only as success or failure.
- Its repository: the first one Devin names now, or for a child that names none, its parent's.
  Devin names most as a bare `owner/name`, which is recorded as GitHub's
  (`github.com/owner/name`).
- Under `devin` as the agent, owned by `svc:<source id>`, with the member's name, Devin user id
  and, when their messages carry it, email as claims.
- Devin's notices (a welcome, ACU resets, its session analysis), each a system step, as local
  Devin's system messages are. A new notice alone does not send the session again.
