# Background work

The server's worker reads sessions from other services, publishes traces once they go quiet, and cleans up storage. This page shows how to check on it, run its jobs yourself, and check the bucket for damage.

## See whether it is working

```sh
seshi workers status --config seshi.toml
```

```text
deployment f3f58d4d-…
worker: running, web-1-907eb757 (seshi 0.63.0), heartbeat 35s ago

jobs:
  heartbeat                ok 95s ago
  retention                ok 95s ago
  assembler                ok 35s ago (pending_sessions 0)
  sweep                    ok 95s ago
    last run: sessions 1

sources:
  upload                   upload, hooks and seshi upload, 0 dropped, 0 failed (stored 3, filtered 1)
```

Each job shows when it last ran, its last error, and how much work is waiting. For the first minute after a start, jobs can show `not run never`.

| Worker state | What to do |
| --- | --- |
| `running` | Nothing |
| `stopped` | Restart the worker. It has missed three heartbeats, so polling and publishing have stopped |
| `never` | Start a process with the `worker` role. This is normal if you [run the jobs from cron](#run-the-jobs-from-cron) |
| `several` | Stop all but one. They repeat each other's work, but they don't corrupt data |

The command exits with code `8` when the worker has stopped, when there are several, or when a job's last run failed, so you can use it in a monitor.

If you have signed in to the server as an admin, you don't need its config. Run `seshi workers status --server https://seshi.acme.com` from your own machine. That also shows how busy the server's SQL workers are.

## Jobs the worker runs

| Job | How often | What it does |
| --- | --- | --- |
| `source:<id>` | The source's `interval` | Reads new sessions from a [source](#sources) |
| `assembler` | 30 seconds (`worker.assembly_interval`) | Publishes OpenTelemetry and Datadog sessions that have had no new spans for the source's `quiet_period` |
| `heartbeat` | 1 minute (`worker.heartbeat_interval`) | Records that the worker is alive, for `seshi workers status` |
| `retention` | 6 hours | Deletes old records of drops, failures, and source health, as set in [`[records]`](config-server.md#how-long-to-keep-operational-records-records). It never deletes sessions |
| `sweep` | Daily, and at startup | Deletes [trace files that no session uses](redaction.md#clear-leftovers-from-an-interrupted-rewrite), left by interrupted writes |
| `search-index` | 15 seconds (`search.interval`) | Adds new sessions to the [search index](search-index.md) |

`search-index` depends on your search backend. With SQLite, the default, every API instance runs it for its own index. With [LanceDB](search-lancedb.md), only the worker runs it.

- **A job that fails** runs again after 5 seconds, and waits twice as long after each failure, up to its normal interval.
- **A job with more to do** carries on after 1 second (`worker.more_delay`).
- **A source never skips a session because of a bucket error.** It stays where it was and tries again.

## Sources

A source brings in sessions that don't come from a laptop. You add each one as a `[[sources]]` entry in the [config](config-sources.md).

| `type` | Where sessions come from | How they arrive |
| --- | --- | --- |
| [`otlp`](otlp.md) | Claude Console, Claude Code, Devin CLI, or any OpenTelemetry exporter | The exporter sends them |
| [`datadog`](datadog.md) | Datadog LLM Observability | The worker reads them |
| [`s3`](s3-sync.md) | Transcripts that another system writes to a bucket | The worker reads them |
| [`cursor-cloud`](cursor-cloud.md) | Cursor Cloud agents | The worker reads them |
| [`devin-cloud`](devin-cloud.md) | Devin Cloud sessions that a member started | The worker reads them |
| [`claude-compliance`](claude-compliance.md) | Threads in Claude projects, cloud Cowork, and Claude Tag, through Anthropic's Compliance API | The worker reads them |

Uploads from laptops and the HTTP API count as a source too, named `upload`.

You can add, change, or remove a source without a restart. Edit the config, then send the server `SIGHUP` or call `POST /v1/admin/reload` ([Reloading](config.md#reloading)). The other sources keep running and keep their place.

### Label every session from a source

A source's `labels` go on every session it stores. This one records whose Cursor key it uses:

```toml
[[sources]]
id = "cursor-alice"
type = "cursor-cloud"
api_key = { env = "CURSOR_API_KEY_ALICE" }
labels = { "dosu.member" = "alice" }
```

They win over labels in the data itself, and follow the same [rules](http-api-upload.md#labels). If you change them, sessions that are already stored keep the old ones.

### Check a source, or read it again

| Command | What it does |
| --- | --- |
| `seshi sync status [<id>] [--days N]` | How far each source has read, and its counts for the last 7 days |
| `seshi sync failed <id>` | Sessions that couldn't be stored, and why |
| `seshi sync dropped <id>` | Sessions that model review dropped, and why |
| `seshi sync run <id>` | Reads the source once, now |
| `seshi reprocess --source <id> [--since <time>]` | Goes back, so that the source reads its sessions again. Without `--since`, it goes back to the start. Add `--dry-run` to see where it would go back to, or `--run` to read at once |

None of them prints session text. The first three also work from your own machine with `--server <url>`. The last two need the server's config.

`reprocess` works only while the other service still has the sessions. It can't bring back uploads from laptops, because the server keeps no original logs. Use [`seshi capture resend`](backfill.md) on the laptop for those.

## Run the jobs from cron

If your platform can't keep a worker running, start the server with `--roles api` and run each job on a schedule, on a machine with the server's config:

| Command | Needed when |
| --- | --- |
| `seshi sync run <id>` | You have a source that the worker reads. Run it once for each |
| `seshi sync assemble` | You have an `otlp` or `datadog` source. Without it, spans are stored but never become sessions |
| `seshi sync prune` | Always. Deletes old drop, failure, and health records |
| `seshi redact sweep` | Always. Deletes leftover trace files, which nobody can read but which stay in your bucket |
| `seshi sync search` | `search.backend` is `lance`. Updates the shared index |

Add `--config seshi.toml` to each. If a command prints `run it again`, it stopped before it finished, and the next run carries on. The first build of a large LanceDB index takes several runs.

`seshi sync search` refuses to run beside a live worker and exits with code `3`.

## Check the bucket for damage

`seshi store check` reads the whole bucket and reports anything that doesn't fit the [storage layout](../spec/layout.md). Run it after you restore a backup, after an upgrade, or on a schedule.

```sh
seshi store check --config seshi.toml
```

```text
checked …: 1 owner, 1 session, 1 trace object, 1 change entry, 0 span records, 2 tokens: no problems
```

It only reads, so it is safe on a live bucket, and a key with `s3:ListBucket` and `s3:GetObject` is enough. It exits with code `8` if it finds an error, and `0` otherwise. In serverless mode, leave out `--config` and it checks the bucket your CLI uses.

It opens every session, so a large bucket takes a while. Limit it with `--owner <id>`, which you can repeat, or get the results as data with `--json`.

| It reports | Examples |
| --- | --- |
| Errors | A missing or unreadable marker, metadata that doesn't parse, a trace that is missing or doesn't match its hash, traces that don't follow on from each other, a deleted session that can still be read, a change that was never announced, an unreadable token record |
| Warnings | Leftover trace files over an hour old, an announced change that was never finished, records missing without a recorded reason, a session that doesn't say which version converted it |

Warnings can appear in a healthy bucket. The daily sweep removes leftover trace files.

> [!NOTE]
> In Seshi 0.63.0, `store check` can't read [labels](config-cli.md#label-your-sessions). It reports `read_failed … unsupported keyword propertyNames` for each session that has any, exits with code `8`, and skips the rest of that session's checks. The session itself is fine.
