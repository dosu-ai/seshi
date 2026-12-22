# Status line and uploads

A background uploader sends your sessions while you work, and the status line tells you whether it is keeping up. This page explains what the status line shows, what to do when an upload waits, and how the uploader works.

## Read the status line

```text
Session Capture ◉
Session Capture ◉ · 3 queued
Session Capture ◉ · sign in
Session Capture ⏸
```

`◉` means Seshi is capturing this session. `⏸` means it is not, because of a rule or a pause. Up to two problems follow the dot. `◉` doesn't prove that the session was stored. If the server turned it away, `seshi capture status` shows `refused`. The status line only reads files on your machine, so it never slows your agent down with a network call.

| Message | What it means | What to do |
| --- | --- | --- |
| `3 queued` | Three turns or sessions are in the queue, and the queue has been waiting for at least five minutes | Usually nothing. If the number keeps growing, run `seshi capture status` |
| `upload failing` | Uploads have failed at least three times in a row, or Seshi can't get the server's capture rules. It is retrying | Run `seshi capture status` to see the error |
| `retraction refused` | The server wouldn't delete a session you turned off | See [Take a session back](capture-rules.md#take-a-session-back) |
| `config error` | Seshi can't read your CLI config, so it captures nothing | Run `seshi config check --cli` |
| `state unreadable` | Seshi can't read its own `state.json` | Check that you can read the [state folder](#files) |
| `sign in`, `needs review key`, `needs update`, `bad shared settings`, `bucket refused` | Every upload is waiting | See [When every upload waits](#when-every-upload-waits) |

`seshi capture status` always shows the exact queue, without the five-minute wait, and lists your recent sessions with one of these states:

| State | What it means |
| --- | --- |
| `uploaded` | Stored |
| `waiting`, `retrying`, `resending` | Seshi will send it |
| `not sent` | A rule keeps it on this machine. `seshi capture status --session <id>` names the rule |
| `too short yet` | The server's [session filter](config-server.md#which-sessions-are-too-short-to-store-filter) skipped it for now. Seshi sends the whole session once it grows |
| `off`, `off (retracted)`, `retracting` | You turned it off |
| `retraction refused` | You turned it off, and the server wouldn't delete the stored copy |
| `stopped by a pause` | A [pause](capture-rules.md#pause-capture) stopped it |
| `excluded`, `excluded by the server` | An exclude rule stopped it |
| `held by upload --in` | Seshi can't confirm that it ran in the folder you gave `seshi upload --in`. Check the session and its parent, then upload it again |
| `dropped by review` | [Model review](model-review.md) kept it out |
| `refused (…)` | The server refused it. Seshi tries again when the session changes |

Not every agent has a status line. [Supported agents](capture-agents.md) lists where each one shows capture.

## When every upload waits

Some problems stop all uploads until someone fixes them. Your turns stay in the queue, and Seshi sends them once the problem is gone.

| Message | Cause | Fix |
| --- | --- | --- |
| `sign in` | You aren't signed in, or the server refused your credentials | `seshi login --server <url>`, or click the chip in the Claude desktop app |
| `needs review key` | Serverless mode. Your team requires model review, and this machine has no key for the provider | `seshi review key set <provider>`. You can also export the provider's variable, such as `ANTHROPIC_API_KEY`, but an uploader that runs as a service won't see it |
| `needs update` | Serverless mode. The bucket needs a newer Seshi | [Upgrade Seshi](install.md) |
| `bad shared settings` | Serverless mode. The team's settings in the bucket aren't valid, and this machine has no earlier copy to use | Run `seshi doctor` to see the error. An admin fixes the settings with `seshi admin config pull` and `push` |
| `bucket refused` | Serverless mode. The key can't write to your folder or read the team's settings, or the bucket isn't set up | Run `seshi doctor` to see which. Then check the key's [permissions](serverless-laptops.md#which-key-seshi-uses), and that `seshi whoami` shows the right owner |

In serverless mode, one refused write stops every upload, because the key itself is the problem. With a server, a `403` for one session stops only that session.

## How the uploader works

- **It starts when it is needed.** A hook starts one `seshi daemon` for the machine. It stops after 5 idle minutes. While uploads are failing, it keeps trying for 30 minutes after the last one that worked. The next hook starts it again, or you can [run it as a service](capture-agents.md#keep-the-uploader-running).
- **It sends only what is new.** The first upload sends the whole session, and later ones send the new records.
- **It picks up changes.** If you sign in somewhere else or change your config, a running uploader switches within a few seconds. Earlier sessions stay on the old server, and `seshi capture off --session` can't delete them there, so do that before you switch.
- **It looks for missed turns.** Every 15 minutes, it checks your agents' session folders for anything a hook missed since you installed capture. If it doesn't run as a service, it stops after five idle minutes, so the next check waits for your next turn.

### What goes with each session

Seshi reads some context from the repository's `.git` folder and sends it with the session: the remote's address without credentials, the current commit and branch, the repository's name, and the folder inside the repository. It also sends your Git name and email, your Claude account's ID, your Seshi version, your platform, and your [labels](#labels).

The session itself still contains full paths, such as the folder it ran in and the files the agent opened.

### What the server answers

| Response | What the uploader does |
| --- | --- |
| `409 offset_mismatch` | Sends again from the point the server gives |
| `409 conflict` | Sends the whole session again. This happens when redaction rules or Seshi's converter change |
| `403 excluded` | Stops this session for good, until you run `seshi capture resend --session <id>` |
| `401` | Holds every upload until you sign in again |
| `408`, `429`, any `5xx`, or no answer | Retries, waiting longer each time |
| Any other `4xx` | Stops this session until it changes |

### Secrets are removed before upload

Before it sends anything, the uploader runs the built-in [redaction rules](redaction.md) and your team's own. A secret that a rule matches becomes `[redacted:<rule>]`. The rules [can miss some](redaction.md#what-the-rules-can-miss), such as a short password. If a tool call reads a sensitive file, such as `.env` or a private key, Seshi keeps the call and withholds its result. The server then redacts everything again, whatever the laptop did.

The uploader downloads your team's rules once each time it starts. If it can't, it uses the last copy, and if it has no copy, uploads wait until it can. If the server is too old to have rules to download, or this Seshi can't read them, only the built-in rules run on your machine.

### Your organization's capture rules

The uploader also downloads the server's exclude list and tool-call redaction list, every 5 minutes. Hooks and the status line read the saved copy.

- **Nothing is sent before the first download.** That is also true when you sign in to a different server.
- **If a later download fails,** the last copy stays in force.
- **New exclusions apply from the next download.** What was already uploaded stays stored. Removing an entry doesn't bring back sessions it stopped, so [send those again](capture-rules.md#sessions-that-move-between-folders) by ID.
- **A server that is too old to have the list** answers `404`. Seshi then uses only your own `capture.exclude`, and asks again every 5 minutes.

`seshi capture status` names the rule that stopped a session and where it came from, as in `the org excludes acme/payroll (https://seshi.acme.com's [capture] exclude)`.

In serverless mode, both lists come from the bucket's shared settings.

### Sessions are rebuilt after an upgrade

Servers store the converted session, never your agent's own file. When a new version of Seshi reads a format better, the laptop that has the file sends it again. The uploader asks the server once an hour which of your sessions are out of date, spreads the work over 24 hours, and lets live turns go first. Each session is rebuilt once per version. Seshi skips sessions you turned off and sessions whose files are gone.

If the server's admin [rebuilds sessions only when they say so](config-capture.md#rebuild-sessions-only-when-you-say-so-capturerebuilds), the server lists none until they start a rebuild. To rebuild one of yours now, run `seshi capture resend --session <id>`.

## Labels

[Labels](config-cli.md#label-your-sessions) are values you attach to sessions so you can search for them, such as a project or a team. Seshi works them out once, the first time it sees a session, and sends the same ones from then on.

- When a hook sees the session first, a label that reads an environment variable uses the agent's environment.
- When the sweep finds the session first, it uses the uploader's environment and the session's folder. If a hook sees the session before the first upload, the hook's labels win.
- `seshi upload` uses the environment you run it in.

The server keeps the first labels it receives ([Labels on the server](http-api-upload.md#labels)). If a label is missing, look in `capture.log` or run `seshi doctor`.

## Files

Seshi keeps its state in `~/.local/state/seshi/`, which only your user can read. If you set `XDG_STATE_HOME`, it is `$XDG_STATE_HOME/seshi`. On Windows, it is `%LOCALAPPDATA%\seshi`.

| Path | What it holds |
| --- | --- |
| `state.json` | What has been uploaded, turned off, or paused, the secrets for taking sessions back, and errors |
| `spool/` | The queue. One small file per hook event, with paths and IDs but no session text |
| `capture.log` | Errors from hooks and the uploader. Hooks print nothing in the agent, so look here |
| `uploader.json` | The running uploader's process ID and last sign of life |
| `rules.json`, `redaction-rules.json`, `capture-rules.json` | Copies of your capture rules, and of the server's redaction and capture rules |
| `kept/cursor/<conversation>/` | Tool results and the upload copy of a [Grok Build](grok-build.md) session |
| `transcripts/opencode/` | Exported [OpenCode](capture-agents.md#opencode) sessions |
| `serverless/<id>/` | One folder per bucket in [serverless mode](serverless-laptops.md#what-a-laptop-writes-and-keeps) |

Seshi deletes the copies in `kept/` and `transcripts/` when you turn a session off.

To have hooks fill the queue without starting the uploader, as in a test, set `SESHI_NO_UPLOADER=1`.
