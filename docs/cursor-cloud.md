# Cursor Cloud sync

seshi can read Cursor Cloud agents' sessions out of Cursor's Cloud Agents API. A seshi worker
polls the API with a Cursor API key, replays each run's event stream once the run has ended, and
appends it to the agent's session (F7). Nothing is committed to repositories and nothing runs on
Cursor's VMs.

This is the only way seshi captures Cursor Cloud agents. Hooks cannot: a cloud agent's VM writes
no transcript file for a hook to upload ([capture.md](capture.md#cursor-cloud-agents)).

## Set it up

1. Create a Cursor API key (Cursor's dashboard, Integrations). A member's key reads that member's
   agents; whether a service account's key reads the whole team's has not been checked. Team Admin
   keys do not work with the Cloud Agents API.
2. Add a source to `seshi.toml`. The key is a secret reference, so the file can be committed:

   ```toml
   [[sources]]
   id = "cursor-cloud"
   type = "cursor-cloud"
   api_key = { env = "CURSOR_API_KEY" }
   # interval = "5m"       # how often it polls
   # lookback = "25h"      # how far back Cursor still has a run's events
   # max_streams = 20      # run streams one poll opens at most, paced to Cursor's limits
   # usage = true          # also read each run's token usage
   # visibility = "owner"  # default: default_visibility (org)
   ```

   `api_url` replaces `https://api.cursor.com` (a test server); it must be `https`, or `http` to
   localhost only, since the key travels in a request header.

   Give each agent one source. Sessions belong to the source that read them, so two sources whose
   keys see the same agent (each member's key and a service account's key, say) store it twice,
   once per source. Use either one source per member key or one service-account source, not both.
3. Restart `seshi serve` (with the worker role). `seshi sync status cursor-cloud` says the source
   is polled; `seshi sync run cursor-cloud` polls it once.

Sessions belong to the source's service account, `svc:<id>` (X5.4). Cursor's agents and runs
name no person, but a member's key lists only that member's agents, and `GET /v1/me` names the
key's owner: each poll reads it, and every session the source stores carries that person's
email, name and Cursor user id as claims (data, never ownership). A teammate's follow-up to the
member's agent is claimed for the member too. A service account's key names no one, so its
sessions carry no claims.

## The 24-hour window

Cursor keeps a run's events for 24 hours (`X-Cursor-Stream-Retention-Seconds: 86400`); after
that the stream answers `410` and the run's tool calls cannot be read any more. The poller has to
reach every run inside that window. At the default 5-minute interval it has about 23 hours to
spare: a worker that is down for longer loses the runs that ended in that time, each recorded
under `seshi sync failed <id>` as `stream_expired`. A trial against the real API caught every
run, a median of 3 minutes after it ended.

Whether the window counts from a run's start or its finish has not been checked, so a run that
lasts most of a day may be gone before it can be read.

## How it reads

Each poll:

1. lists every agent the key can see (`GET /v1/agents`);
2. skips an agent whose `updatedAt` has not moved since it last read all its runs, on the
   first poll one untouched for longer than `lookback`, and one working in a repository the
   org's exclude list names ([below](#the-orgs-exclude-list));
3. lists the other agents' runs (`GET /v1/agents/{id}/runs`), oldest first;
4. replays each run that has ended and is not stored yet (`GET …/runs/{runId}/stream`), and asks
   again, up to three times, for a replay that stops before the run's `result` event;
5. appends the run, as one line, to the agent's session, and saves the checkpoint.

A run still going holds back the runs after it, so a session's log only grows, in run order.
A follow-up to an idle agent, even days later, is a new run appended to the same session. A Task
subagent's steps arrive inside its parent's run.

The checkpoint (`sources/<id>/checkpoint.json`) keeps, per agent, the `updatedAt` it last saw,
the session's log length and the last run handled. It is saved after each agent. An agent nothing
was stored of leaves it after 90 days untouched.

A run the session filter keeps nothing of (too short, X4.10) is carried: it is read again and
sent ahead of the agent's next run, while Cursor still has it (`lookback`), so a session that
grows past the filter starts at its first run. A poll that cannot read a carried run whole leaves
the next run for a later poll rather than store it without the carried one; a carried run Cursor
no longer has is recorded as `stream_expired`. A run the pipeline refuses (`sync failed`) is not sent again.

If the stored session is not the length the checkpoint says (the checkpoint was lost or
restored, or another source writes the same agent), the poller holds that agent and records
`session_conflict` rather than append out of place. Once nothing else writes it,
`seshi reprocess --source <id> --since <time>` releases held agents: each goes on after where
its stored session ends. Do not rewind the source to the start (without `--since`): the
checkpoint would forget every session's length, and every agent with a run in the last day would
be held.

An error reading one agent (a 404, a stream that broke off) is logged and that agent is read
again next poll; the other agents go on. Cursor's 429 and 5xx answers are tried again twice,
waiting as long as `Retry-After` asks (up to a minute).

## Cursor's limits on run streams

Cursor allows each caller 20 run-stream opens a minute and 600 an hour, and every key of one
member (or one service account) shares them: a script or another tool on the member's keys uses
the same minute. The poller paces its opens to both limits, across polls and across the sources
that use one key: once 20 opened in the last minute, the next waits until it can. A backlog (the
first poll, or a worker back after a while) is read at 20 runs a minute, and past 600 in an
hour, at what the hour frees.

A stream open Cursor still answers with `429` (something else on the same keys used the minute)
opens nothing more until `Retry-After` has passed, however long Cursor asks, or a minute without
it, and is tried again twice. If Cursor still refuses, or the next open would wait more than a
minute, the poll stops opening streams, logs why, and the rest wait for a later poll; no agent
counts as failed.

`max_streams` is where a poll stops starting runs, so a larger value makes a poll longer, not
faster. A run is read together with the runs carried ahead of it (up to 20), so the poll that
starts it can open that many more.

A stream that sends nothing, not even a heartbeat, for 60 seconds counts as stalled. A refused
key (401, 403) fails the poll. A listing of more than 20,000 agents, or runs of one agent, fails
rather than leave the rest out.

## The org's exclude list

The server's `[capture] exclude` ([config.md](config.md#the-orgs-exclude-list-capture-exclude))
applies to Cursor Cloud agents before anything of them is read. Each poll matches every agent's
repositories (`repos[].url`, normalized as a laptop normalizes its git remotes, so
`https://github.com/Acme/App.git` and `git@github.com:acme/app` are one repository) against the
list's repository entries:

- an agent working in a listed repository is left out: none of its runs is listed or replayed,
  so nothing of it is fetched, stored or indexed;
- an agent with several repositories is left out when any one of them is listed;
- an agent with no repository is never matched, and folder entries (laptops' paths) never match
  a cloud agent.

Each time an excluded agent changes it counts once as `excluded` in the source's health
(`seshi sync status`), and the poll's log line says how many were left out. A reload applies a
changed list from the next poll. An entry added stops an agent's new runs; what was stored
before stays. Runs made while an agent was excluded are passed over for good: the poller notes
the agent's `updatedAt` (Cursor's own clock) each time it leaves the agent out, and when the
entry goes it reads only runs created after that, appended where the stored session ends.

## The org's tool-call redaction list

The server's `[capture] redact_tool_calls`
([config.md](config.md#the-orgs-tool-call-redaction-list-capture-redact_tool_calls)) is matched
against the same repositories, in the same way, after the exclude list (which wins for an agent
on both). An agent with any listed repository is read and stored as usual, but its runs' records
are stored with every tool call's input and output replaced by `[redacted:tool-call]`: the
pipeline does it before anything is stored or indexed. The prompts, the agent's words and
thinking, each call's name and id, their order and whether each failed are kept; a call's
arguments keep their keys and numbers (a shell call's timeout), not their strings. The session's
`redaction.counts` counts what was replaced under `tool-call`. A reload applies a changed list
from the next run stored; runs stored before keep what they had.

## What a session holds

A session's `repo` is the agent's repository, normalized as a laptop's uploader names its remote
(`github.com/acme/app`), its `project` the repository's name (`app`) and its `branch` the run's.
Cursor's API names no commit for a run, so a Cursor Cloud trace has none.

The format is `cursor-cloud-api` ([formats.md](formats.md)): one JSONL line per run, holding the
run as Get A Run describes it, its token usage, and its stream events as Cursor sent them, minus
heartbeats and the text, thinking and token deltas other events repeat. From it a session gets
the user's message, the agent's thinking and replies, and every tool call with its arguments and
result, each dated by its event.

A run whose stream has no user message (none seen so far) gets a placeholder user turn,
`[this run's prompt is not in Cursor's stream]`, marked synthetic.

What Cursor's API does not carry is not in it:

- the contents of a file the agent read: a `read_file` result has its path, size and line count;
- shell output past its last ~5,000 characters: Cursor keeps the tail, after a line
  `[... earlier output omitted: N lines, M characters dropped from the start ...]`.

An edit's result holds the whole file after the edit (`afterFullFileContent`), so redaction
rules see edited files as well as commands and output.
