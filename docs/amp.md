# Amp threads

Amp keeps threads on its own servers, so Seshi asks Amp for a copy. There are two ways to get one:

| | Use it for | Where threads go |
| --- | --- | --- |
| [The plugin](#capture-threads-as-you-work) (preview) | Threads you run on this machine from now on, and the whole of an older thread that you continue | Your team's server or bucket |
| [The sync script](#sync-older-threads) | Older threads, and ones you started on the web, a phone, or another machine | A private [sandbox](local-sandbox.md) on this machine |

Both read threads through the Amp CLI, so you have to be signed in to it. Amp lets only a thread's creator export it.

## Capture threads as you work

1. [Set up capture](capture.md#set-up-capture) if you haven't, then install the plugin:

   ```sh
   seshi capture install amp
   ```

   This writes `~/.config/amp/plugins/seshi.ts`, or puts it under `$XDG_CONFIG_HOME/amp` if you set that.

2. Restart Amp. It loads plugins when it starts.

3. Finish a turn, then check that the thread went up:

   ```sh
   seshi capture status
   ```

When a turn ends, the plugin has Seshi export the thread and upload it. Your [capture rules](capture-rules.md) and redaction apply, as they do for any agent. Amp has no in-session command. To turn capture off for one thread, run `seshi capture off --session <id> --agent amp`, which also deletes what it has uploaded. `seshi capture pause` stops every session on the machine, not only this thread. If an export takes more than two minutes, Seshi gives up on it and tries again after your next turn.

[Supported agents](capture-agents.md#amp) has the plugin's details.

## Sync older threads

> [!WARNING]
> The first sync copies **all** of your unarchived threads that the token can see. A thread can hold other people's messages, reasoning, and tool output. Seshi redacts what it recognizes, which may not be everything, and your capture rules and pauses don't apply here. Keep the sandbox private. To choose threads yourself, [import only some](#import-only-some-threads).

The script runs from a checkout of the [Seshi repository](https://github.com/dosu-ai/seshi), because it isn't part of the `seshi` program. You need Bun 1.4.2 or later. Run it in your own terminal, not through an agent.

1. In the checkout, install what the script needs and start a sandbox named `amp`:

   ```sh
   bun install --frozen-lockfile
   bun run seshi local --instance amp up -d --seed none --port 0 --no-open
   ```

2. Create an [Amp access token](https://ampcode.com/settings/security#access-token) with the `amp.api:threads.meta:read` permission, for the account the Amp CLI uses. Set it as `AMP_THREADS_TOKEN` from your secret manager, and keep it out of commands, prompts, and the checkout. A token for one workspace lists only that workspace's threads.

3. Sync:

   ```sh
   bun run seshi local --instance amp exec -- bun scripts/import-amp.ts
   ```

   The script prints one line of counts, such as `{"discovered":42,"skipped":0,…}`.

4. Search what you have:

   ```sh
   bun run seshi local --instance amp search "flaky test"
   ```

Run step 3 again whenever you want newer threads. It exports only the threads that are new or have more messages.

### What the counts mean

| Count | Meaning |
| --- | --- |
| `discovered` | Threads that Amp listed |
| `skipped` | Nothing new, or the thread that is running this command. A rename or an edit of the same length doesn't count as new |
| `deferred` | Amp is still working on the thread. The next sync tries again |
| `accepted` | Stored |
| `filtered`, `dropped` | Seshi chose not to store it, for example because it is too short. The next sync tries again if the thread has grown |
| `mismatched` | Stored, but Amp's list and its export disagree on the number of messages |
| `conflict` | The thread's history changed, or it got shorter. Seshi keeps the copy it has |
| `failed` | The export, conversion, or upload failed |

A `conflict` or `failed` thread makes the command exit with `1`. The script prints its ID and a short reason to standard error, never its text. It tries the thread again on the next run, or when the thread grows if it couldn't read the export.

If you see no counts at all, check the token, that `amp` runs, and that the sandbox is up with `bun run seshi local --instance amp status`.

<details>
<summary>How sync remembers where it was</summary>

The script saves each thread's message count in `state/seshi/amp-sync.json`, inside the sandbox's folder. If you lose that file, the next sync exports everything again, and Seshi recognizes the threads it already has. If the file is damaged, the script stops before it reads any messages. Move the file away to start over.

Only one sync can run at a time. While one runs, it holds `amp-sync.json.~lock`. If you see `sync already locked` and nothing is running, delete that file.

</details>

### Run it on a schedule

Your system's scheduler can run step 3 without using any model tokens. Give it `AMP_THREADS_TOKEN` and the same checkout.

To use an Amp [automation](https://ampcode.com/docs/orbs/automations) instead, make a private thread for it in the environment that has the sandbox, and tell it to run this one command and nothing else:

```text
Every weekday at 6 pm America/Vancouver, in this thread, run only this command once from the seshi checkout root:
bun run seshi local --instance amp exec -- bun scripts/import-amp.ts 2>/dev/null
Reply with just the counts. On nonzero exit or missing counts, say "check sync" with any counts. Don't inspect files, threads, logs or sessions, retry, or change anything.
```

The prompt asks the model not to read your threads, but it can't stop it. Use an environment you trust, and don't share the thread.

<details>
<summary>Run the sandbox in an Amp orb</summary>

Run the sandbox as a service, so that it starts again when the orb resumes:

```sh
amp orb service start seshi-amp --command 'bun run seshi local --instance amp --seed none --port "$PORT" --no-open'
```

Don't open a portal to it. The sandbox lives in that orb and not on your laptop, and it is lost if the orb is deleted or replaced. To stop it, run `amp orb service stop seshi-amp`.

</details>

## Import only some threads

Put one thread ID on each line of a file, then pass the file:

```sh
bun run seshi local --instance amp exec -- bun scripts/import-amp.ts --ids ~/amp-threads.txt
```

This needs no token. It exports every thread in the file each time, and includes archived ones. Pass `--ids` on every run, because a run without it syncs everything.

To import one thread, pipe its export in:

```sh
amp threads export "$id" | bun run seshi local --instance amp exec -- bun scripts/import-amp.ts --stdin
```

| Option | What it does |
| --- | --- |
| `--stdin --replace` | Accepts a thread whose history you edited, and replaces the stored copy. If the thread got shorter, also delete its entry from `state/seshi/amp-sync.json` in the sandbox's folder while no sync is running. Until you do, each sync counts it as `conflict` |
| `--stdin --rebuild` | Updates token counts that arrived late, when the text is the same |

With `--ids` or `--stdin`, a `filtered` or `dropped` thread also makes the command exit with `1`.

## Delete an imported thread

Deleting a thread in Amp doesn't delete your copy. Delete both, and stop syncing the thread:

```sh
bun run seshi local --instance amp sessions rm atif "$id"
```

> [!CAUTION]
> This can't be undone. The sandbox keeps a marker with details such as the repository, and refuses the thread from then on. A later sync counts it as `failed` if it has grown.

To delete the whole sandbox, run `bun run seshi local --instance amp down --rm`.

## What a stored thread leaves out

Use a stored thread for search, not as a backup. Seshi leaves out:

- Compaction summaries and other system steps.
- Images and hidden thinking, which become placeholders.
- The middle of a tool result longer than 1,048,576 characters.
- Token counts for replies that share a timestamp, and for interrupted ones that Amp sent none for.
- Why each reply stopped, and when each tool result arrived.

Token counts include cache writes in the input total, and don't list them separately.

## Convert a thread without storing it

This converts an export to [ATIF](formats.md#atif-documents), an open format for agent sessions, and sends nothing:

```sh
amp threads export "$id" | bun scripts/amp-to-atif.ts > thread.atif.json
```

> [!WARNING]
> The output is **not redacted**. It holds the full text, reasoning, and tool results, so keep it private and out of the repository.

The script reads two kinds of input:

- **A thread export,** as above.
- **Messages from Amp's API,** from `GET /api/v2/threads/{id}/messages`. Add `--thread-id "$id"`, and pipe in one complete response, or a JSON array of its pages with the oldest first. The script stops if the last page is missing or a message appears twice. It can't tell if the first page is missing. These have no token counts.

`--upload` prints the body for a [`POST /v1/sessions`](http-api-upload.md) request instead, with the thread's repository, branch, and commit when it has them. It still sends nothing.
