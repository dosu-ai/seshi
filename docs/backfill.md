# Upload past sessions

`seshi upload` sends sessions that Seshi hasn't captured, such as those from before you installed it, or files from another machine. Look before you send:

```sh
seshi upload --since 30d --dry-run     # Count the sessions, repositories, and dates
seshi upload --since 30d --private     # Send them, visible only to you and admins
```

Without `--private`, everyone on your team's server can read what you send, unless your team stores new sessions as private. You can [share](capture-rules.md#share-a-session) a private session later. [Keep sessions private](capture-rules.md#keep-sessions-private) says who can still read one.

`--private` applies only to sessions that aren't stored yet. If your team can already read a session, its new turns go up with the same access. Run `seshi unshare` on it to make it private.

## Choose what to send

| Command | What it sends |
| --- | --- |
| `seshi upload --since 30d` | Sessions of your installed agents from the past 30 days |
| `seshi upload --all` | Every past session your agents still have on this machine, except Grok Build sessions, Amp threads, and Antigravity chats with no project |
| `seshi upload --since 2h --in ~/code/app` | Only sessions in that folder or below it |
| `seshi upload --all --agent codex` | Only one agent's sessions |
| `seshi upload --all --limit 50` | Only the 50 most recently active ones that aren't stored yet |
| `seshi upload ~/exports/` | Every session file in a folder |
| `seshi upload ~/exports/1f2e….jsonl` | One file |

`seshi upload` follows the same [capture rules](capture-rules.md) as live capture, and you can take back what it sends in the same way. Seshi reads a session's repository from its folder on this machine. If that folder isn't here, rules that name a repository don't apply, so check those files before you send them. Claude Code's sessions name [only some of the folders](capture-rules.md#sessions-that-move-between-folders) they worked in. [Labels](uploads.md#labels) come from the environment you run it in and the session's folder.

## What to expect

- **Order and speed.** Sessions go one at a time, most recently active first. A server with nothing else to do takes about a minute for 1,000 of them. Seshi prints its progress and a line for each session at the end.
- **Stopping.** Press `Ctrl-C` once to stop after the sessions being sent. Seshi forgets the rest, and the command exits with code `130` if it left any out. A second `Ctrl-C` quits at once, and the background uploader then sends what is queued.
- **A running uploader.** If one is running, `seshi upload` hands the work to it and waits up to two minutes.
- **A busy server.** If the server answers `429 ingest_busy`, for example while your whole team uploads its history, `seshi upload` waits and carries on. If the server stays busy for 30 minutes, the background uploader takes over the rest.

### Sessions it skips

If a rule stops a session that only `seshi upload` has seen, Seshi remembers that. Turning capture on for its folder later doesn't send it, so run `seshi upload` again. If an exclude list stopped it, run `seshi capture resend --session <id>`. For a session that is only in OpenCode's database, that lifts the exclusion but sends nothing, so run `seshi upload --all --agent opencode` next.

This doesn't cover sessions that ran after you installed capture. Seshi [uploads those](capture-rules.md) when you turn capture back on.

## Upload during setup

`seshi setup --local --yes` and `seshi join` offer to do this for you. In a terminal, they show what the past 30 days hold and ask before they send up to 200 sessions, visible only to you.

| Flag | What it does |
| --- | --- |
| `--backfill 30d` | Uploads up to 200 sessions from that far back, without asking |
| `--backfill all` | Uploads everything, with no limit on age or number |
| `--no-backfill` | Skips this step |

## Send a session again

To upload a stored session from the start, and have it converted, redacted, and reviewed again:

```sh
seshi capture resend --session <id>    # One session. Without an ID, the one you are in
seshi capture resend --all             # Every session uploaded from this machine
```

Use this when your team's model review was down and let sessions through unreviewed, for example. If review dropped a session's first upload, that part stays out. If review drops a session you send again, the copy that was already stored stays, so delete it with `seshi sessions rm`. `seshi capture status` shows `resending` until it is done.

Seshi can only resend a session from the machine that uploaded it, and only while the agent still has the file. It lists the ones it skips. `--all` also skips excluded sessions, which you can send with `--session <id>`.
