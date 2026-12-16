# Import Amp threads

Use the [full JSON export](https://ampcode.com/docs/threads#export-a-thread) to search your
own Amp threads in `seshi local`. Only the creator can get that export. The importer converts
each selected thread to [ATIF-v1.8](formats.md#atif-documents) in memory. It installs no hooks
or plugin and never lists your threads.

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

## Choose the threads and sandbox

Use a private directory outside the checkout. Put one complete `T-…` ID from each thread URL
per line in `ids`, with no URLs or comments. Start with one finished thread. Leave out the scheduling
thread itself. Approval covers the whole history and future turns, including other people's
messages, reasoning and tool output. Laptop capture exclusions and pause settings don't apply.

```sh
bun install --frozen-lockfile
umask 077
mkdir -p "$HOME/.seshi-amp"
${EDITOR:-vi} "$HOME/.seshi-amp/ids"
```

Start one persistent sandbox. On your own machine:

```sh
bun run seshi local --dir "$HOME/.seshi-amp/store" up -d --seed none --port 0 --no-open
```

In an Amp orb, use a supervised service **instead**, so it can restart on resume. Leave it
on loopback, without a portal. Treat the orb as temporary: deleting or replacing it can lose
both the list and the store.

```sh
amp orb service start seshi-amp --command 'bun run seshi local --dir "$HOME/.seshi-amp/store" --seed none --port "$PORT" --no-open'
```

Run the import twice. `local exec` looks up the running sandbox and supplies its current
credentials to the child. No URL or token belongs in a prompt.

```sh
bun run seshi local --dir "$HOME/.seshi-amp/store" exec -- bun scripts/import-amp.ts --ids "$HOME/.seshi-amp/ids"
```

Expect one `accepted` per distinct ID on both passes. To inspect a result yourself,
replace `T-…` below. This command **prints session content**.

```sh
bun run seshi local --dir "$HOME/.seshi-amp/store" sessions read atif T-…
```

## Schedule one command in Amp

Use a dedicated, private [automation](https://ampcode.com/docs/orbs/automations) thread in
the same checkout and environment as the successful test. Ask Amp to continue that thread
on each run. A fresh orb can't reach the original sandbox. Choose a low-effort model and
keep other work out of this thread: each wake reads its growing history. Batch the IDs in
one run and choose the least frequent schedule you need. Each run downloads full exports,
even for unchanged threads. For zero model tokens, run the same command directly with
your machine's scheduler.

Example request to Amp:

```text
Every weekday at 6 pm America/Vancouver, in this thread, run only this command once from the seshi checkout root:
bun run seshi local --dir "$HOME/.seshi-amp/store" exec -- bun scripts/import-amp.ts --ids "$HOME/.seshi-amp/ids" 2>/dev/null
Reply with just the accepted count. On nonzero exit or missing counts, say “check import” with any counts. Don't inspect files, threads, logs or sessions, retry, or change anything.
```

Check the saved prompt and next run in the thread's automation menu. Pause or delete it there.
The script keeps exports in memory, discards Amp's stderr and prints only one line of counts.
The redirect also hides startup errors. The model doesn't need the IDs, transcripts or raw
errors. A prompt doesn't restrict filesystem access: use a trusted environment and don't share
the thread or sandbox.

## Retry and remove imports

The script validates the whole list before exporting, ignores blank lines and repeats, then
runs `amp threads export` once per distinct ID in file order. It checks the exit code and ID
before sending the ATIF document to the loopback API with owner visibility. seshi files the
session under `atif` and records `amp` as its source. Redaction can miss sensitive content.

- `accepted` counts successful submissions, including retries. An [identical resend](server.md#post-v1sessions)
  can return the original `stored` answer without adding a trace. A failed batch can leave
  successes in place. Rerun the same command after fixing the problem.
- `conflict` means the stored history and export disagree. `filtered` or `dropped` means the
  input didn't produce a new trace. `failed` includes export, format and connection errors.
  An unfinished assistant turn or pending tool counts as `failed` too. Wait for the turn to
  finish before retrying. Any of these counts makes the command exit nonzero.
  Try one ID at a time in your terminal. If there
  are no counts, check the list, `amp` on `PATH`, and `bun run seshi local --dir "$HOME/.seshi-amp/store" status`.
- To import once without a list, use the pipeline below. Only after reviewing the session,
  append `--replace` to the importer to accept edited history or `--rebuild` to refresh late
  usage on unchanged text. Both can overwrite stored data. Neither works with `--ids`.

```sh
id=T-…
amp threads export "$id" | bun run seshi local --dir "$HOME/.seshi-amp/store" exec -- bun scripts/import-amp.ts
```

Removing an ID stops future imports. Deleting or restricting a thread in Amp doesn't delete
the local copy. To remove its traces, remove its ID from the list first, then run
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
requires usage and distinct assistant timestamps to keep metrics linked on a seshi round trip.

`--upload` prints a `POST /v1/sessions` body instead of the document. It sends nothing.
The envelope includes the first repository, branch, commit and `amp.creator` label when
available. For API pages, `ampUpload(thread, pages)` in `scripts/amp-to-atif.ts` takes a thread
list entry to supply that metadata. `parentThreadID` becomes `parent_session_id`; confirm
the relationship and access to both threads before supplying it.
