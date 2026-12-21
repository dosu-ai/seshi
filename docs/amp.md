# Sync Amp threads

**To capture new threads as you work, install the plugin:** `seshi capture install amp` writes
`~/.config/amp/plugins/seshi.ts` (under `$XDG_CONFIG_HOME/amp` when set). Restart Amp to load
it. When a turn ends, the plugin runs `seshi hook amp Stop`, which exports the thread with
`amp threads export` and uploads it as ATIF through the normal capture pipeline, so capture
rules, pause and redaction apply. It uses the same converter as this script, with the thread ID
as the session ID. The plugin only sees threads run in that Amp install; the sync below covers
older threads and ones started on the web or another machine.

Run `scripts/import-amp.ts` periodically to search your Amp threads in `seshi local`.
**The first sync covers all your nonempty, unarchived threads in the token's scope.** Later
runs list them again but only export new threads and threads with more messages. To limit
imports to specific IDs or include an archived thread, [use `--ids` instead](#import-specific-threads).

Each [full CLI export](https://ampcode.com/docs/threads#export-a-thread) can include other
people's messages, reasoning and tool output. The script converts it to
[ATIF-v1.8](formats.md#atif-documents) in memory and submits it to the local sandbox with owner
visibility. Laptop capture exclusions and pause settings don't apply. Redaction can miss
sensitive content. Keep the sandbox private.

**Use the imported session for search, not as a backup.** The converter writes full text
results. During import, seshi's ATIF reader keeps up to 2,500 characters per tool result,
including a marker between the beginning and end. The stored session can't recover the middle.
The reader also skips system steps, including compaction summaries. The import counts cache
reads and writes once in total input, but only reports reads separately. It doesn't preserve
stop reasons or separate tool result timestamps. Images and redacted thinking become placeholders.

Run these commands yourself in a private terminal, from the root of a trusted seshi checkout
with Bun 1.4.2 or later and the Amp CLI signed in as the creator. The scripts run from source;
they don't ship in the binary. If you plan to schedule this, do the setup **in the environment
that will run the schedule**. A sandbox in an Amp orb is local to that orb, not your laptop.

## Start a private sandbox

Use a directory outside the checkout. Keep using the same sandbox for recurring runs.

```sh
bun install --frozen-lockfile
umask 077
mkdir -p "$HOME/.seshi-amp"
```

Start one persistent sandbox. On your own machine:

```sh
bun run seshi local --dir "$HOME/.seshi-amp/store" up -d --seed none --port 0 --no-open
```

In an Amp orb, use a supervised service **instead**, so it can restart on resume. Leave it
on loopback, without a portal. Treat the orb as temporary: deleting or replacing it can lose
both the checkpoint and the store.

```sh
amp orb service start seshi-amp --command 'bun run seshi local --dir "$HOME/.seshi-amp/store" --seed none --port "$PORT" --no-open'
```

## Run sync twice

Use an [Amp personal access token](https://ampcode.com/settings/security#access-token) with
`amp.api:threads.meta:read` for the same account as the CLI. Supply it as `AMP_THREADS_TOKEN`
through your secret manager or the orb's private secrets. A workspace-scoped token limits
discovery to that workspace. Only the signed-in creator's CLI reads messages. `local exec`
supplies the sandbox credentials. Keep tokens out of commands, prompts and the checkout.

```sh
bun run seshi local --dir "$HOME/.seshi-amp/store" exec -- bun scripts/import-amp.ts
```

If nothing changed and all threads finished on the first pass, the second run should report
`accepted: 0` and `skipped` equal to `discovered`. It makes no `amp threads export` calls.
To inspect a result yourself, replace `T-…` below. This command **prints session content**.

```sh
bun run seshi local --dir "$HOME/.seshi-amp/store" sessions read atif T-…
```

### How the checkpoint works

Every run follows all pages of `GET /api/v2/user/threads` and deduplicates by ID. The API's
`stats.messageCount` includes assistant and tool messages. The count in `amp threads list`
can reflect only user prompts. The API page cursor lasts for one scan. Each scan starts over
because threads can move between pages while you read them.

The script saves only a version and per-thread message counts in `state/seshi/amp-sync.json` under
the sandbox directory. It replaces this private file atomically after each completed submission.
Two syncs can't run at once in the same sandbox: a run holds `amp-sync.json.~lock` until it
exits. A lock whose process is gone is cleared. If a restart reused that process ID, delete
the lock yourself while sync is stopped. Resetting the sandbox clears the checkpoint
along with the sessions. If you lose only the checkpoint, the next sync resends full exports.
Seshi recognizes [retries and continuations](http-api-upload.md#upload-a-session).

| Count | Meaning |
| --- | --- |
| `skipped` | Same count, empty thread or the current Amp thread identified by `AMP_THREAD_ID` or `AMP_CURRENT_THREAD_ID`. A rename, same-length edit or late usage alone won't trigger an export. |
| `deferred` | Amp reports a non-idle agent. Sync checks again next time. |
| `mismatched` | The export's message count differs from the listing's. Sync imports the export anyway and remembers the listed count. |
| `accepted` | Seshi accepted the full document. It stores only the new part of an extended session. A retry can return the original `stored` answer. |
| `filtered`, `dropped` | Seshi kept no new trace, for example for a short exchange. Sync remembers this count and tries again when the thread grows. |
| `conflict` | The count shrank or Seshi refused a rewrite of stored history. Sync never replaces a session. |
| `failed` | The CLI export, conversion or upload failed. A finished turn with an unanswered tool call or a message still streaming can cause this. |

Failures and conflicts cause a nonzero exit. They leave that thread's checkpoint unchanged,
except when the export can't be converted: converting it again would fail the same way, so
sync remembers that count and tries again when the thread grows.
Each one prints the thread ID and a short reason on stderr, without transcript text.
If there are no counts, check the token, `amp` on `PATH`, the checkpoint and
`bun run seshi local --dir "$HOME/.seshi-amp/store" status`. A malformed checkpoint stops
sync before it reads messages. Move it aside to start over.

## Schedule one command in Amp

Use a dedicated, private [automation](https://ampcode.com/docs/orbs/automations) thread in
the same checkout and environment as the successful test. Ask Amp to continue that thread
on each run. A fresh orb can't reach the original sandbox. Choose a low-effort model and
keep other work out of this thread: each wake reads its growing history. Choose the least
frequent schedule you need. For zero model tokens, run the same command directly with
your machine's scheduler.

Example request to Amp:

```text
Every weekday at 6 pm America/Vancouver, in this thread, run only this command once from the seshi checkout root:
bun run seshi local --dir "$HOME/.seshi-amp/store" exec -- bun scripts/import-amp.ts 2>/dev/null
Reply with just the counts. On nonzero exit or missing counts, say “check sync” with any counts. Don't inspect files, threads, logs or sessions, retry, or change anything.
```

Check the saved prompt and next run in the thread's automation menu. Pause or delete it there.
The script keeps exports in memory, discards Amp's stderr and prints only one line of counts
on stdout. The redirect hides the per-thread reasons and startup errors. The model doesn't need the IDs, transcripts or raw
errors. A prompt doesn't restrict filesystem access: use a trusted environment and don't share
the thread or sandbox.

## Import specific threads

`--ids` and `--stdin` bypass discovery and the checkpoint. Neither needs `AMP_THREADS_TOKEN`.
Use `--ids` on **every run** if you want an allowlist. Put one full `T-…` ID per line in a
private file, without URLs or comments. The script validates the whole list before exporting,
ignores blank lines and repeats, and exports each distinct ID every time.

```sh
${EDITOR:-vi} "$HOME/.seshi-amp/ids"
bun run seshi local --dir "$HOME/.seshi-amp/store" exec -- bun scripts/import-amp.ts --ids "$HOME/.seshi-amp/ids"
```

For a single export, pass `--stdin` explicitly. Both manual modes also exit nonzero if seshi
filters or drops an import. Only after reviewing the session, append `--replace` to accept
edited history or `--rebuild` to refresh usage on unchanged text. Both require `--stdin`.
If you replaced a shorter history, remove the old count for that ID from the checkpoint
while sync is stopped so the next run can check the new history.

```sh
id=T-…
amp threads export "$id" | bun run seshi local --dir "$HOME/.seshi-amp/store" exec -- bun scripts/import-amp.ts --stdin
```

## Remove imports

Deleting or restricting a thread in Amp doesn't delete the local copy. Stop scheduling it
or switch to an allowlist that omits it. To remove its traces, run
`bun run seshi local --dir "$HOME/.seshi-amp/store" sessions rm atif "$id"` and confirm.
**This is irreversible.** The sandbox keeps a tombstone with metadata such as repository
and labels and refuses future imports of that session.

Stop the sandbox with `bun run seshi local --dir "$HOME/.seshi-amp/store" down` or, in the orb,
`amp orb service stop seshi-amp`. Stopping preserves the data.

## Convert without importing

To keep the ATIF document before seshi reads it, run the converter on its own.
The converter writes **unredacted** JSON, including reasoning and tool results. Keep the
output private and outside the repository. Don't use this pipeline in a scheduled prompt.

```sh
id=T-…
amp threads export "$id" | bun scripts/amp-to-atif.ts > "$HOME/.seshi-amp/$id.atif.json"
```

For `GET /api/v2/threads/{id}/messages`, pass `--thread-id "$id"` and pipe in one complete
response or a JSON array of pages in cursor order, oldest first. The converter rejects an
outstanding `nextCursor` and repeated message IDs. It can't detect a missing first page.
API messages omit usage, so their steps have no metrics. For CLI exports the converter
requires usage on finished assistant messages. Interrupted turns (`cancelled` or `error`) keep
their text and answered calls, without usage. Seshi can't link usage for assistant steps that
share a timestamp, so those steps import without metrics.

`--upload` prints a `POST /v1/sessions` body instead of the document. It sends nothing.
The envelope includes the first repository, branch, commit and `amp.creator` label when
available. For API pages, `ampUpload(thread, pages)` in `integrations/amp/src/convert.ts` takes a thread
list entry to supply that metadata. `parentThreadID` becomes `parent_session_id`; confirm
the relationship and access to both threads before supplying it.
