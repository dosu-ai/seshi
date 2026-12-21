# Check a session

When a session is missing or looks incomplete, `seshi doctor` finds out why. It compares the agent's file, Seshi's own state, and the stored copy, and tells you what to do about each problem. It changes nothing.

```sh
seshi doctor --session                # The session you are in, or the one seen in this folder
seshi doctor --session <id> --deep    # Also check that search finds it
seshi doctor                          # Every session seen in the past 24 hours
seshi doctor --since 7d               # Or longer
```

```text
claude-code 0199f3c2-7d41-4c1a-9e55-2f6b8f0d7a10
  ok    Decision           capturing: capture is on (global)
  ok    Transcript         …/0199f3c2-7d41-4c1a-9e55-2f6b8f0d7a10.jsonl: 5025 bytes, …; 5025 bytes sent
  ok    Queue              nothing waiting
  ok    Server presence    stored as 0199f3c2-7d41-4c1a-9e55-2f6b8f0d7a10: head 47a6f9812702
  …
  warn  Search             not found by 'constant' (from the stored trace)
                           hint: the search index has not caught up with the session's last change yet
```

Each check ends in `ok`, `warn`, `fail`, or `skip`, with a hint when there is something to do. If any check fails, the command exits with code `8`.

`seshi doctor` starts with your agents' hooks. If some are missing, for example because you installed them with an older Seshi, it says which, and `seshi capture install <agent>` adds them.

## What it checks

| Check | What it verifies |
| --- | --- |
| **Decision** | Whether a rule allows capture, and which one |
| **Transcript** | The agent's file is there, belongs to this session, and is at least as long as what was sent |
| **Queue** | Nothing is waiting, retrying, or refused |
| **Server presence** | The session is stored if it should be, and gone if you turned it off |
| **Retraction secret** | This machine can still [take the session back](capture-rules.md#take-a-session-back) |
| **Offsets** | The server holds as much of the file as this machine sent |
| **Records**, **Prefix hash** | Converting the file again gives the records that are stored. Skipped if the redaction rules have changed since |
| **Trace chain** | Every part of the stored session can be read, and they add up |
| **Redaction residue** | No redaction rule matches what is stored. If one does, you see the rule and the record's number, never the text |
| **Staleness** | The current version of Seshi converted the session, or a rebuild is on its way |
| **Change feed** | The latest change was published for readers |
| **Labels** | The session's [labels](config-cli.md#label-your-sessions) are valid and stored |
| **Search** | With `--deep`, a word from the session's last record finds it |

With a server, `seshi doctor` can't see a session that model review dropped, so it tells you what this machine knows. In serverless mode, it reads the bucket directly.

## Explore sessions in your browser

```sh
seshi explore                          # Opens a page on your machine
seshi explore --since 30d --no-open --port 8765
```

The page has three tabs.

- **Sessions** lists the stored sessions you may read, from every machine. Search them, filter by agent or repository, and open one to read it.
- **Insights** shows what your agents cost.
- **Capture** lists the sessions seen on this machine in the past 7 days, or as far back as `--since` says, with the same checks as `seshi doctor`.

In serverless mode, the page leaves out other people's private sessions. An admin whose key can read them can add `--include-private`.

### Follow one session

Open a session from the Capture tab to see:

- **Checks**, with failures first and what to do about each.
- **Pipeline**, which follows the session from bytes on disk to records stored and marks where something was held back.
- **Records**, which puts your copy, after redaction, beside the stored one and highlights any difference.
- **Timeline**, with every hook, upload, review, pause, and retraction in order.
- **Raw**, with all of it as JSON.

### See what your agents cost

The Insights tab covers 7, 30, or 90 days. It shows total and daily spend, the 20 models that cost the most, the 10 most expensive sessions, and spend per repository.

Costs are what the agent reported, or an estimate from list prices ([Session costs](cost.md)). Each panel is one [`seshi sql`](search.md#sql) query, and its **SQL** button shows it to you. On a server, you need the `sql` scope.

### Is it safe to leave open?

The page is served only on `127.0.0.1`, makes no requests to other sites, and can't change anything. It opens only with the token in the address Seshi prints. The token then leaves the address bar, so keep the printed link if you want to open the page in another tab. It never shows the agent's file before redaction, and it shows only the hash of a session's secret.
