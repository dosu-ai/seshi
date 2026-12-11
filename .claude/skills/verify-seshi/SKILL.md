---
name: verify-seshi
description: Drive a real, isolated seshi (the session-capture CLI, its local or served session store, and the `seshi explore` web page) to prove a behaviour end to end, with evidence. Use when a change touches capture, upload, redaction, sessions, search, the server or the doctor/explore tools, and you need to show it works the way a user would see it, not just that unit tests pass.
---

# verify-seshi

seshi captures coding-agent sessions (Claude Code, Codex, Cursor, pi, OpenCode) through agent hooks and a
background uploader, redacts them, and stores them in a bucket, either directly ("local mode")
or through `seshi serve` (an HTTP API plus a worker). Users touch it through the `seshi` CLI,
the agents' hooks, the `seshi explore` page and, in the Claude desktop app, a Session Capture
chip. This skill drives the CLI and the hooks for real in a throwaway home folder, with the
helper `scripts/control-seshi`, and records evidence for every step.

`C` stands for the helper, by its absolute path, so it still resolves after a `cd`:

```bash
C="$(git rev-parse --show-toplevel)/.claude/skills/verify-seshi/scripts/control-seshi"
```

Never set `C` to a relative path: after `cd` the shell cannot find it, and
`eval "$($C env)"` then evaluates nothing and exits 0, leaving whatever `seshi` is on your PATH
in charge. `"$C" env` also prints `VERIFY_SESHI_CONTROL`, the helper's absolute path.

## Launch

There is no long-lived dev server to share. Each verification run gets its own folder under
`$TMPDIR/seshi-verify/<run-id>` with its own HOME, XDG folders, agent folders (`~/.claude`,
`~/.codex`), a `file://` bucket and, in server mode, its own `seshi serve` on a free port. It
never touches your real home, keychain (`SESHI_KEYCHAIN=false`) or agents, so runs can go side
by side.

```bash
bun install                       # once per checkout
$C up                             # local mode: the CLI writes the bucket itself
$C up --server                    # or: seshi serve on 127.0.0.1:<free port>, signed in with the org key
$C up --idp                       # or: server mode behind a stand-in IdP, signed in through it
export VERIFY_SESHI_RUN=<id>      # copy the export line `up` prints; every later command needs it
```

- `up` prints `run <id>: <mode> mode at commit <sha>`, the run folder, the evidence folder and
  the `export` line. Local mode is seshi's serverless mode: `up` runs
  `seshi init --serverless --url file://<run>/bucket --owner "$USER"`, which writes the bucket's
  layout marker and `[serverless]` in the run's CLI config (owner: your OS username, `verifier`
  when `USER` is unset; no shared settings, so seshi's built-in defaults apply). Its output is
  in the run's `logs/init.log`. In server mode it instead runs `seshi admin init`, starts
  `seshi serve`, waits until `GET /healthz` answers `{"ok":true,...}`, then runs
  `seshi login --key -` as the user `verifier`. `--idp` is server mode with `[auth.oidc]` pointed
  at the repository's stand-in IdP, which `up` starts too, and signs in through the device flow
  as `alice@acme.com` instead (see [features/idp-sign-in.md](features/idp-sign-in.md)). Ready means `up` returned 0 and `$C doctor` says
  `ready`. When `up` fails it stops what it started, deletes the run folder and keeps its logs
  in `.verify/seshi/<run-id>/up-logs/`.
- The run's seshi is one launcher, `<run>/bin/seshi`, which `up` writes and publishes as
  `export VERIFY_SESHI_LAUNCHER='<absolute path>'`. In source mode (and `--sql`) it runs the
  checkout's `apps/seshi/src/main.ts` with the Bun `up` resolved to an absolute path; with
  `$C up --binary` it runs the absolute `dist/seshi` (run `bun run build` first; `up` fails
  if it is missing or does not run). It sets the run's seshi config, state and cache
  (`XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `SESHI_KEYCHAIN=false`,
  `SESHI_NO_UPLOADER=1`) whatever folder or PATH it is run from, keeps an agent home the caller
  set (`COPILOT_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `HOME` itself), and when its
  target is gone it exits 127 naming it: it never looks up another `seshi` or `bun`. `cli`,
  `agent`, `explore` and `doctor` run that path. Use the binary to verify packaging, the source
  otherwise.
- Teardown is `$C down` (see Cleanup).

## Doctor

Run this first, and again whenever anything looks off. It changes nothing.

```bash
$C doctor
```

It prints the run, the launcher and the executable it runs (`FAIL` when the launcher is missing,
not the one `up` wrote, or its target is gone), the commit the run started at against the
repo's commit now (restart the run if they differ and you mean to test the new code),
`seshi --version`, and `seshi whoami`. In
server mode it also checks the server: the process is the one this run started, `/healthz`
answers, and the port is held by that process. It ends with `ready` (exit 0) or `NOT READY`
(exit 1, with a `FAIL` line). Don't drive a run that isn't ready; `$C down` and start again.

## Drive

| What | Command |
|---|---|
| Run any seshi command in the run | `$C cli --name <label> -- <seshi args…>` (example: `$C cli --name ls -- sessions ls`) |
| Install capture for an agent | `$C cli --name install -- capture install <agent>` (the harness adds `--command <launcher>`; `cli --home <scratch>` for an agent whose home is `HOME`, such as agy) |
| Test a deliberate custom wrapper | `$C cli --custom-command -- capture install <agent> --command <wrapper>` |
| Simulate an agent session turn | `$C agent claude-code <session-id> [--turns N] [--secret]` |
| Start the explorer page | `$C explore`, which prints `http://127.0.0.1:<port>/?token=…` |
| Stop one process | `$C stop serve`, `$C stop explore` or `$C stop idp` |
| Make the IdP refuse renewal, expire the sign-in, read its log (`--idp` runs) | `$C idp refuse`, `$C idp expire`, `$C idp calls` |
| The run's environment, for ad-hoc commands | `out=$("$C" env) && eval "$out"` (in a subshell; it changes HOME), before any `cd` |

## Hooks, status lines and external apps

- Install through the harness: `$C cli -- capture install|uninstall <agent>` passes
  `--command <launcher>`, so every hook (the `bash` and `powershell` forms), status line and
  `/session-capture` skill it writes names the absolute launcher, quoted for its shell. It
  refuses another `--command` before writing anything, and `join` unless it is given
  `--no-capture`. Testing a wrapper of your own is `cli --custom-command`, said out loud.
- Read the generated command back from the installed files (`grep -F "$VERIFY_SESHI_LAUNCHER"
  <hooks file> <settings file> <skill file>`) to confirm it names the launcher.
- Start an external app (the Copilot desktop app, agy) with only the harness-owned settings
  home it needs (`COPILOT_HOME=<scratch>`, `HOME=<scratch>` for agy). Don't rely on
  `PATH="$R/bin:$PATH"`: an app's login shell builds its own PATH, and the hooks don't need it.
- A probe that changes folder uses `"$VERIFY_SESHI_LAUNCHER"`, never a bare `seshi`, e.g.
  `printf '{"session_id":"x","cwd":"%s"}' "$PWD" | "$VERIFY_SESHI_LAUNCHER" statusline --agent copilot-cli`.
- Never hand-edit a generated hook, settings or skill file (no search and replace to point it
  somewhere else): when it names the wrong program, fix the install and run it again. Never
  `eval` or `sh -c` a command string read out of an agent's settings to get past a shell safety
  check; the installed command is proven by running the agent, or by the CI case in
  `tests/capture/capture.test.ts` ("the verify-seshi harness's launcher").

`agent` is the real capture path, the way Claude Code drives it:
1. It appends turns to the session's transcript in the run's `~/.claude/projects/`.
2. It pipes the hook payload (`session_id`, `transcript_path`, `cwd`, `hook_event_name`) into
   `seshi hook claude-code SessionStart` (first call only) and `Stop`.
3. It runs `seshi daemon --once --json` to flush the uploader. `SESHI_NO_UPLOADER=1` keeps hooks
   from spawning a background uploader, so each flush is deterministic.

Calling `agent` again for the same id appends turns, which the uploader sends as a continuation
chunk. `--secret` plants known fake credentials (`AKIAIOSFODNN7EXAMPLE`,
`password: "hunter2secretvalue42"`, a `ghp_…` token) in the first new turn. Only Claude Code
is scripted; Codex and Cursor go through `seshi upload` or their own hooks by hand.

For the explorer page, open the printed URL in the Browser pane (`preview_start` with the
`url`). Its API takes the token in an `X-Seshi-Token` header:
`curl -H "X-Seshi-Token: <token>" http://127.0.0.1:<port>/api/sessions`.

In server mode the HTTP API is at the port `up` printed. `admin.json` in the run folder holds the
admin token (`admin.token`) and the org key (`org_key.token`). The CLI is already signed in as
`verifier`.

The feature map in [features/README.md](features/README.md) has the recipe for each feature.
Read it before driving, and cover every entry point it lists for the feature you are proving.

## Evidence

Every `$C cli` call saves `NN-<label>.cmd`, `.out`, `.err` and `.code` under
`.verify/seshi/<run-id>/` in the repository (gitignored), and `up` copies `run.json` (mode,
port, commit) there. Save anything else you capture (screenshots, `curl` bodies, an
`aria`/text snapshot of the explore page) in the same folder, named for the feature.

Proof standards:
- **Real user path.** Exercise the path a user takes: hooks plus the uploader, the CLI, the HTTP
  API, the page. Never write the bucket or `state.json` by hand to make a check pass, and don't
  call internal functions.
- **Action and result.** Capture the action (the command and its output) and the resulting
  state from a second, read-only view. Examples: `sessions ls` or `doctor` after an upload, and
  an `export` after a redaction.
- **Side effects.** Check them: the bucket has the session (`sessions show`, or the files under
  the run's `bucket/`), the state file has the toggle (`seshi capture status --session <id>`),
  a retracted session is gone (`sessions ls`).
- **No raw secrets.** Grep exports and API responses for the planted values; they must not
  appear. Never paste a real credential into a run.
- **Read-only tools.** `seshi doctor` and `seshi explore` claim to be read-only. When a proof
  relies on that, check it: the state file's mtime and the spool are unchanged, and a server's
  log shows only GETs.

## Cleanup

```bash
$C down
```

It stops only the processes this run started (by pid and start time, never by name), deletes
the run folder under `$TMPDIR/seshi-verify/`, and leaves `.verify/seshi/<run-id>/` in place. Run
it after every run, failed ones included, so no server or port is left behind. If a run's folder
is gone but a process survived, `$C stop` can't find it: look for
`seshi serve --config $TMPDIR/seshi-verify/<run-id>/seshi.toml` (or, for `--idp`,
`scripts/idp.ts $TMPDIR/seshi-verify/<run-id>/…`) in `ps` and kill that pid only.

## Helpers

- `scripts/control-seshi`: the harness above. `$C help` prints its usage.
- `scripts/idp.ts`: runs the stand-in IdP (`IdpServer` from `tests/tooling/cli.ts`) as a
  process, with its keys also served over https; `up --idp` starts it.
- `scripts/mcp.ts`: an MCP client (the SDK's) that spawns the run's `seshi mcp` and lists its
  tools or makes one call (`bun scripts/mcp.ts list|call <tool> '<json>' [-- <mcp args>]`), inside
  `eval "$($C env)"`; see [features/mcp.md](features/mcp.md).
- `scripts/transcript.ts`: appends synthetic Claude Code turns (`bun scripts/transcript.ts
  <path> <session-id> <cwd> [--turns N] [--secret]`); `agent` calls it.

## Gotchas

- seshi reads every `SESHI_*` environment variable as a setting and refuses unknown ones. That's
  why the harness's own variables are `VERIFY_SESHI_RUN`, `VERIFY_SESHI_ROOT`,
  `VERIFY_SESHI_LAUNCHER`, `VERIFY_SESHI_CONTROL`, `VERIFY_SESHI_EVIDENCE` (another evidence
  folder), `VERIFY_SESHI_BUN` and `VERIFY_SESHI_BINARY` (another Bun or build for `up`). Don't export
  a `SESHI_` name seshi doesn't know.
- The server keeps a session only once it holds about 500 characters (the session filter). A
  `--short` transcript is answered "too short yet" and nothing is stored, though the daemon
  still counts it as uploaded. One normal turn (about 640 characters) is now stored. Use
  `--turns 4` or more, and assert storage with `sessions ls`.
- Search is indexed in the background by the worker. Right after an upload, `seshi search`
  can answer "no sessions match". Retry for a few seconds before calling it a failure.
- `seshi upload` without the harness reads the real agent folders of whatever HOME it runs
  with. Always go through `$C cli` or `$C env` so it sees only the run's folders.
- Server mode only: `seshi serve` alone reads `./seshi.toml` unasked. Other server commands need
  `--config "$TMPDIR/seshi-verify/<run-id>/seshi.toml"`. A local-mode run has no `seshi.toml`;
  the CLI config's `[serverless]` names its bucket.
