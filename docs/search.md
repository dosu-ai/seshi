# Search and SQL

Find a session by what was said or done in it, then read the part you need. Search covers your own sessions and the ones your teammates share with the organization.

## Find a session

```sh
seshi search flaky checkout test
```

```text
claude-code/4b1a7c1e-52d0-4a43-9d57-8a1f2f0b6c11  alice@acme.com  github.com/acme/checkout @ main  2026-12-21 16:38  3 matches
  #1 assistant: I'll run the checkout test in a loop to reproduce the flaky failure.
  #4 assistant: The flaky checkout test fails because two timers race: the retry timer fires before the first charge resolves.
  #0 user: The checkout test is flaky in CI. Find out why it fails about one run in ten and fix it without adding retries.

1 session match. Index caught up 2026-12-21 21:37.
```

Each result names the session, its owner, its repository and branch, and when it was last active. The lines below it are the best matches. `#4` is the event's place in the session, counting from 0. Pass that number to `seshi sessions read` to see what happened around it:

```sh
seshi sessions read claude-code/4b1a7c1e-52d0-4a43-9d57-8a1f2f0b6c11 --owner alice@acme.com --around 4
```

Search looks through prompts, answers, reasoning, tool calls with their inputs, and tool results. A session you upload is usually searchable within a minute.

## Write a query

| Query | Finds records with |
| --- | --- |
| `flaky checkout` | Both words, in any order |
| `"git push --force"` | These words in this order |
| `deploy*` | A word that starts with `deploy` |
| `rollback OR revert` | Either word |
| `deploy NOT staging` | `deploy`, without `staging` |

A record is one message, one tool call, or one tool result. All the words have to be in the same record.

- **Case and accents don't matter.** `OR` and `NOT` are the exception. They work only in capitals.
- **Punctuation splits words.** `src/app.ts` finds `src`, `app`, and `ts` next to each other in that order.
- **`OR` joins its two neighbors.** `deploy rollback OR revert` needs `deploy` and one of the other two.
- **`-staging` means `NOT staging`.** The shell command would read it as a flag, so put it after two hyphens: `seshi search deploy -- -staging`.
- **Quote phrases twice in a shell**, as in `seshi search '"git push --force"'`.

A query can hold 1,000 characters and 32 words and phrases, and needs at least one word that isn't excluded. On a server with a [LanceDB index](#a-shared-index-lancedb), `word*` needs at least two letters, and an admin can turn it off.

Seshi indexes the first 8,192 characters of each tool result and the first 32,768 of everything else, unless an admin changes that. [How much of each record is indexed](search-index.md#how-much-of-each-record-is-indexed) has the details. Seshi removes the secrets it recognizes before it stores a session, so a search doesn't find those. It can find one that [the rules missed](redaction.md#what-the-rules-can-miss).

## Narrow a search

```sh
seshi search '"git push --force"' --repo widget --since 7d
seshi search deploy NOT staging --owner alice@acme.com --sort recent
seshi search timeout --role tool_result --label team=core
```

| Flag | Keeps |
| --- | --- |
| `--owner <id>` | One person's sessions. |
| `--repo <name>` | One repository, by its full remote or the end of it (`widget`, `acme/widget`). |
| `--branch <name>` | One Git branch. |
| `--agent <name>` | One agent or [format](formats.md), such as `claude-code` or `codex`. |
| `--model <name>` | Sessions that called this model at least once. |
| `--label <key>=<value>` | Sessions with this exact [label](config-cli.md#label-your-sessions). Repeat it to require several. |
| `--role <role,…>` | Matches in these records: `user`, `assistant`, `reasoning`, `tool_call`, `tool_result`, `system`, or `observation`. |
| `--since <time>`, `--until <time>` | Records from a time range. Takes an age (`7d`, `12h`), a date (`2026-11-01`), or a timestamp with its offset (`2026-11-01T10:00:00Z`). |
| `--source <id>` | Sessions that came in through one source, such as `upload` or `datadog-prod`. |
| `--harness <name>`, `--harness-version <v>` | The program that ran the session, and the version it started on. For Grok Build it is the version at the latest upload. |

These flags shape the answer:

| Flag | Default | What it does |
| --- | --- | --- |
| `--sort relevance\|recent` | `relevance` | Puts the best match first, or the most recently updated session. |
| `--limit <n>` | `20` | Sessions on a page, up to 100. |
| `--matches <n>` | `3` | Matching records shown for each session, up to 20. |
| `--cursor <c>` | none | Continues from the cursor printed under the last page. |
| `--json` | off | Prints the API's answer. |

`--repo` uses the Git remote that came with the upload. A session uploaded with a project name and no remote shows the project in its result line, but `--repo` doesn't find it.

## Choose where to search

`seshi search` uses the server or bucket you set up, and so do the other commands on this page.

- **With a server**, it uses your sign-in from `seshi login`. Add `--server <url>` to ask another server, or `--token <token>` to use another credential. The org key also needs `--user <name>`.
- **In [serverless mode](serverless-laptops.md#search)**, it reads an index on your own machine and brings it up to date first. To include other people's private sessions, set `scope = "all"` under `[search]` in your CLI config and pass `--include-private`.
- **On the server's own host**, `--config /etc/seshi/seshi.toml` opens the index with the server's bucket keys. This shows every owner's sessions, private ones too. Seshi also reads `SESHI_CONFIG` and `/etc/seshi/seshi.toml`, but never a `seshi.toml` that happens to be in the current folder.

With a server, a member sees their own sessions and the ones with `org` visibility. Admins and service tokens with the `search` scope see everything. Seshi checks each result against the bucket before it shows it, so a session that was deleted or made private a second ago stays out. A page can hold fewer sessions than you asked for because of that.

## When the answer isn't complete

Seshi tells you when it left something out.

| You see | In `--json` | What it means |
| --- | --- | --- |
| "Some recent records are not indexed yet, so sessions uploaded in the last minutes may be missing." | `"partial": true` | The server is taking in a lot of sessions. With LanceDB, Seshi favors a fast answer over a complete one. [More about partial results](search-lancedb.md#partial-results-under-heavy-ingest) |
| "At least N sessions match." | `"capped": true` | LanceDB stopped counting at its limit. The best matches are still first. |
| A note that a session you uploaded may not be searchable yet | `index.caught_up_at` | This machine uploaded something in the last 10 minutes, after the index last caught up. |

`--cursor` counts from the start of the results. If new sessions arrive between two pages, the second page can repeat or skip one.

| Exit code | Meaning |
| --- | --- |
| `0` | The search ran, even if nothing matched. |
| `2` | The query is empty or has a mistake in it. |
| `3` | No server or bucket is set up, or search is turned off. |
| `5` | You aren't signed in, or your credential can't search that owner's sessions. |
| `7` | The server or bucket failed, or the index is still being built. |

## Listing and reading sessions

### List recent sessions

```sh
seshi sessions recent --repo widget --since 7d
```

```text
sessions overlapping 2026-12-14T21:37:30.648Z → now, newest first:
alice@acme.com/bef3aea6… · claude-code/c93d51f0-… · github.com/acme/widget@main · 2026-12-19T17:37:18Z → 17:38:21Z · acme-internal-model,claude-opus-5-5 · team=core
bob@acme.com/bb425ecc… · claude-code/77e0b9a2-… · github.com/acme/widget@feat/search · 2026-12-20T17:37:18Z → 17:38:21Z · claude-haiku-5-5 · team=growth
end
```

You get the sessions that were active at any point in the window, most recently updated first. The window is the last 7 days unless you pass `--since` or `--until`.

The command takes `--owner`, `--agent`, `--repo`, `--branch`, `--harness`, `--model`, `--label`, `--source`, and `--limit` (20, up to 100). When there are more, the last line is the command for the next page instead of `end`.

### Read part of a session

```sh
seshi sessions read claude-code/77e0b9a2-1c3e-4c33-8e6a-2f9c0d1b7a55 --owner bob@acme.com --around 7 --context 1
```

```text
session claude-code/77e0b9a2-… · owner bob@acme.com · github.com/acme/widget@feat/search · 2026-12-20T17:37:18Z → 17:38:21Z · team=growth
10 events in 1 trace · archive bob@acme.com/bb425ecc… · head 0b0ab802… · models claude-haiku-5-5 · 4 model calls (tokens in 11,800, out 1,840, cache read 184,000, cache write 20,000) · cost <$0.01
events #6 to #8 (condensed)
#6 assistant   2026-12-20T17:38:03Z  Pushing the branch.
#7 tool_call   Bash 2026-12-20T17:38:03Z  Bash {"command":"git push origin feat/search"}
#8 tool_result Bash ok=0 2026-12-20T17:38:12Z  error: failed to push some refs to 'github.com:acme/widget.git'
    hint: Updates were rejected because the remote contains work that you do not have locally.
next: 9
```

This reads the stored session, not the index, so you see text that is past the index's limit too. Name the session in one of two ways:

- `format/session-id`, as search prints it. Seshi looks among your own sessions unless you add `--owner`.
- `owner/archive-id`, as `sessions recent` prints it. Use the whole id.

| Flag | What it does |
| --- | --- |
| `--around <n> [--context <n>]` | Shows event `n` with 5 events on each side, or as many as `--context` says, up to 50. |
| `--from <n>`, `--to <n>` | Shows events from the first number up to, but not including, the second. |
| `--full` | Shows whole tool results. Without it, each one stops at 200 characters and says how many are left. |
| `--roles user,assistant,…` | Shows only these kinds of record. |
| `--event <n> [--offset <n>]` | Pages through one long event, starting at a character offset. |
| `--max-chars <n>` | Stops after this much text, from 1,000 to 30,000. The default is 30,000. |
| `--head <hash>` | Fails with exit code `6` if the session was rewritten since you last read it, because its events may have new numbers. The read's header prints the hash. |

When there is more to read, the last line is `next: <n>`. Pass that number to `--from`. A long event can be cut at the end of a page, and the line shows how much is left.

`seshi sessions show` prints a session's details, and `seshi sessions export` saves the whole trace. See [Trace formats](formats.md#save-a-session-in-another-format).

## SQL

SQL answers questions that search can't, such as how many tokens each person used or which tools fail most.

```sh
seshi sql "SELECT owner, count(*) AS sessions FROM sessions GROUP BY 1 ORDER BY 2 DESC"
```

It runs one read-only `SELECT` over the sessions you may read. On a server you need the `sql` scope, which admins have. [Query sessions with SQL](sql.md) has the tables, more examples, and the limits.

## A shared index (LanceDB)

By default, each API instance of a server keeps its own SQLite index on local disk. That suits one server or a few. With `search.backend = "lance"`, all instances read one index in object storage that the worker maintains.

- Under heavy ingest, a search can leave out the newest sessions so that it stays fast. The answer says so.
- It needs a server build with LanceDB in it, which the container image has.

See [Share an index with LanceDB](search-lancedb.md).

### `sql` on a LanceDB index

SQL on a LanceDB index needs the `-sql` image or archive, which adds DuckDB. Give its workers a read-only storage credential with `[search.sql.storage]`. Without one they use the server's own keys, which can write. [Set up SQL on LanceDB](sql-lancedb.md) has the steps.

## Deleted text

When you delete a session, take it back, or redact it, search and SQL stop returning the old text as soon as the index reads the change. How soon the text leaves the index's files depends on the index.

- **With SQLite**, it leaves in the same round that reads the change. Seshi clears it from the index file and from the `-wal` file beside it. This takes about a quarter of a second for a 50 MB index and longer for a bigger one, and searches keep working meanwhile. If another process is using the index at that moment, the `-wal` file is cleared in the first round that finds it free.
- **With LanceDB**, it stays in your bucket until the worker rewrites the index, at most once a day. Run `seshi search --scrub --config seshi.toml` to ask for it sooner. [Remove deleted text](search-lancedb.md#remove-deleted-text) covers this, and what you see when a rewrite fails.
- **In serverless mode**, each teammate whose [`scope`](serverless-laptops.md) includes the session has its text in a SQLite index on their own laptop. Seshi clears it from there the next time that index updates, as above.

Two things can still hold old text from a SQLite index:

- **An index from an older version of Seshi,** which left deleted text in the file. Seshi rebuilds it the first time it opens it. It can't reach copies such as backups and disk snapshots, so delete those yourself.
- **Text that changed for another reason,** such as an agent rewriting its own transcript. Search stops finding it right away, but its words can stay in the file until the next deletion or rebuild.

## In this section

| Guide | What it covers |
| --- | --- |
| [Query sessions with SQL](sql.md) | Tables, examples, dialects, limits, and who may see what. |
| [How the search index works](search-index.md) | What is indexed, how fresh it is, and when it rebuilds. |
| [Share an index with LanceDB](search-lancedb.md) | One index in object storage for every instance of your server. |
| [Set up SQL on LanceDB](sql-lancedb.md) | The build, the read-only credential, and SQL for members. |
| [MCP server](agents.md) | Let your coding agent search sessions itself. |
| [Session costs](cost.md) | How Seshi works out what a session cost. |
