# Local sandbox

`seshi local` runs a private Seshi on your machine, with a sample session already in it. Use it to see what Seshi stores and how search works before you capture anything, or to develop and test against its API.

The sandbox keeps everything in one folder. It never touches your Seshi configuration, your coding agents, or your keychain, and it answers only on this machine.

## Start it

1. Run:

   ```sh
   seshi local
   ```

   Your browser opens the sandbox. The sample is a short Claude Code session about a leaking connection pool. It was written with secrets in it, and you can see where Seshi replaced each one, as in `[redacted:github-token]`.

2. In another terminal, search it:

   ```sh
   seshi local search "pool timeout"
   ```

   ```text
   claude-code/00000000-5e51-4000-8000-000000000001  alice  github.com/acme/checkout @ fix/db-pool-timeout  2026-12-21 21:31  8 matches
     #8 tool_result Bash: {"status":"degraded","pool":{"active":20,"idle":0,"waiting":6,"max":20},"last_error":"pool timeout after 5000ms"}
     …
   ```

3. Press Ctrl-C in the first terminal to stop it. Your data is kept for next time.

To capture your real sessions instead, run `seshi setup --local`. It shows what it would change, and does nothing until you add `--yes` ([Set up capture](capture.md#set-up-capture)). Real sessions go to a separate folder, not to the sandbox.

## Run it in the background

```sh
seshi local up -d       # Start it and return to your prompt
seshi local status      # Is it running, and where?
seshi local open        # Open it in your browser again
seshi local logs -f     # Follow the server's log
seshi local down        # Stop it
```

The address that `up`, `status`, and `open` print contains a token. Anyone who can reach your machine's loopback address and has that token can read the sandbox, so don't share it. Each start makes a new one.

| Option for `up` | What it does |
| --- | --- |
| `--port <n>` | Listens on another port. The default is `7300`, and `0` picks a free one |
| `--seed <sample\|mixed\|none>` | What a new sandbox starts with. `sample` is the default, and `mixed` makes 15 sessions |
| `--ephemeral` | Uses a new temporary folder and deletes it when the sandbox stops |
| `--rm` | Deletes the sandbox's folder when it stops |
| `--no-open` | Doesn't open the browser |
| `--json` | Prints the addresses, folder, and process ID as JSON |

## Look around

Put `local` in front of a command to run it against the sandbox:

```sh
seshi local sessions ls
seshi local sessions read claude-code/00000000-5e51-4000-8000-000000000001
seshi local sql "SELECT agent, count(*) AS sessions FROM sessions GROUP BY agent"
```

This works for `sessions`, `search`, `sql`, `doctor`, `explore`, `whoami`, `store`, `config`, `redact test`, `normalize`, and `mcp`. Most of them also work while the sandbox is stopped. They take their usual options, except the ones that would point them somewhere else (`--server`, `--config`, and `--set`). `sessions export` prints to the terminal here, because `--output` isn't allowed. Redirect it to a file.

To give an agent access to the sandbox, use `seshi local mcp` where you would use `seshi mcp` ([MCP server](agents.md)).

## Add sessions

### Your own transcripts

```sh
seshi local push ./transcripts --wait
```

Name files or folders that hold `.json` or `.jsonl` transcripts. Seshi redacts them and stores them as it would for real, and skips files it doesn't recognize. `--wait` returns when they are searchable.

| Option | What it does |
| --- | --- |
| `--agent <format>` | Says what [format](formats.md) the files are in. By default, Seshi works it out |
| `--repo <r>`, `--branch <b>`, `--label <k=v>` | Files the sessions under this repository, branch, or label |
| `--owner <name>`, `--private` | Files them under another username, or marks them private |
| `--dry-run` | Says what it would store |

### Generated sessions

```sh
seshi local seed --count 200 --secrets --wait
```

This makes realistic Claude Code and Codex sessions, with models and costs. The same options give the same sessions each time.

| Option | Default | What it does |
| --- | --- | --- |
| `--count <n>` | 25 | How many sessions, up to 10,000 |
| `--agents <a,b>` | `claude-code,codex` | Which of the two agents to use |
| `--repos <n>` | 4 | How many repositories, up to 100 |
| `--days <n>` | 14 | How far back they go, up to 365 |
| `--turns <n>` | 3 | Turns in each session, up to 50 |
| `--errors <pct>` | 10% | How often a tool call fails |
| `--secrets` | Off | Puts fake secrets in, for Seshi to redact |
| `--subagents` | Off | Adds subagent sessions |
| `--seed <n>` | 42 | Another number makes different sessions |

## Connect your own code

The sandbox serves the same [HTTP API](server.md) as a real server, and takes OpenTelemetry traces. Give a shell the addresses and tokens it needs:

```sh
eval "$(seshi local env --otel)"
```

This sets `SESHI_SERVER` and `SESHI_TOKEN`, which the CLI reads and your code can pass to a [client library](client.md). It also sets the standard `OTEL_EXPORTER_OTLP_*` variables. A traced session appears about 5 seconds after its last span arrives.

- **For one command,** use `seshi local exec -- <command>`. It sets the same variables and exits with that command's exit code.
- **For Claude Code's telemetry,** add `--claude-code` to `env`. It turns the telemetry on and sends it here.
- **For other shells,** add `--shell` with `fish`, `pwsh`, `dotenv`, or `json`. The default is `sh`.

The tokens are real credentials for the sandbox. While `SESHI_SERVER` is set, every `seshi` command in that shell uses the sandbox. Open a new shell to go back.

> [!WARNING]
> If Seshi's hooks are installed on this machine, don't start a coding agent from that shell. Its sessions can go to the sandbox instead of your team's server.

## Use it in tests

Start an empty sandbox on a free port that cleans up after itself, and read its address from the JSON:

```sh
seshi local up -d --ephemeral --seed none --port 0 --json > sandbox.json
```

An ephemeral sandbox has a folder of its own, so tell later commands which one you mean. Pass the `dir` from that output:

```sh
seshi local --dir <dir> push ./fixtures --wait
seshi local --dir <dir> down
```

`exec` and `env` exit with code `4` if the sandbox isn't running. Starting one that is already running exits with `6`, and a port in use exits with `3`.

## Keep several sandboxes

```sh
seshi local --instance work up -d --port 7301
seshi local --instance work sessions ls
```

Each instance has its own folder, sessions, and tokens. `--dir <path>` does the same with a folder you choose. To stop repeating the option, set `SESHI_LOCAL_INSTANCE` or `SESHI_LOCAL_DIR`.

| Sandbox | Where it lives | On Windows |
| --- | --- | --- |
| Default | `~/.local/share/seshi/local` | `%LOCALAPPDATA%\seshi\local` |
| `--instance work` | `~/.local/share/seshi/local-instances/work` | `%LOCALAPPDATA%\seshi\local-instances\work` |

If you set `XDG_DATA_HOME`, it replaces `~/.local/share`.

## Start over or remove it

Stop the sandbox first. Then:

| Command | What it does |
| --- | --- |
| `seshi local reset --seed sample` | Deletes the sessions and adds the sample again. Keeps the port and tokens. `mixed` and `none` work too |
| `seshi local reset` | Without `--seed`, deletes the whole sandbox, as `rm` does |
| `seshi local rm` | Deletes the whole sandbox |
| `seshi local down --rm` | Stops a background sandbox and deletes it |

`reset` and `rm` ask you to confirm. In a script, or with `--json`, add `--yes`. `down --rm` doesn't ask.

Seshi refuses to delete a folder that your real configuration points at, or one that doesn't look like a sandbox.
