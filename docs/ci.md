# Capture in CI

A coding agent that a CI job runs (a review of every pull request, a nightly fix) works on a
machine that is gone when the job ends, so no hook or background uploader is left to send its
session. In GitHub Actions, seshi's action installs seshi before the agent runs and, after it,
even when the job failed, signs in and uploads the agent's sessions; other CI systems take a step
that does the same. The agent runs as it already does, and nothing needs `seshi capture install`.

## A token for CI

The job signs in with a token kept in the CI's secrets. Limit its permissions and who can run code in that job.

- **A pipeline the team shares**: a service token scoped to `sessions:write`. The token
  acts for a source the server's config names, so add one (a source of type `otlp` takes nothing
  until something writes as it) and restart the server:

  ```toml
  [[sources]]
  id = "ci"
  type = "otlp"
  ```

  then `seshi tokens create service --service ci --scope sessions:write --label CI`. Its
  sessions belong to `svc:ci`, with that source's `visibility` and `filter`, and it reads only
  what was uploaded as `svc:ci`. A service token made without `--scope sessions:write` reads
  every session instead: never put one in CI.
- **One person's pipeline**: a device token for them, `seshi tokens create device --owner
  alice@acme.com --expires 365d`. It uploads as Alice and reads only her sessions.

**Use this single-job setup only when you trust every step and the code it runs.**
A token scoped to `sessions:write` can also list and read every session owned by
`svc:ci`, including owner-only sessions. Other tokens for that service share the same access.
Use separate service identities for separate trust boundaries.

Signing in at the end limits how long the token stays on disk. Earlier steps can still
change files or leave processes running as the same user. For untrusted code, run the agent
without the secret and send only the intended transcripts to an isolated upload job on a
fresh runner. Use trusted tools and configuration there, treat the transcripts as data,
and never run code from the untrusted job in the upload job.

In serverless mode, which the action does not take, the [steps for other CI
systems](#other-ci-systems) run `seshi init --serverless --url <bucket> --owner <name>` instead of
signing in, with credentials that may write the bucket ([serverless.md](serverless.md)).

## GitHub Actions

Put seshi's action before the agent, with the token in a secret:

```yaml
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dosu-ai/seshi@vX.Y.Z   # a seshi release with this action in it
        with:
          server: https://seshi.acme.com
          token: ${{ secrets.SESHI_CI_TOKEN }}
      - run: codex exec "Review this change"   # the agent, run as the job already runs it
```

**On a self-hosted runner, run it as a user no one runs seshi under.** A seshi uploader of that
account finds the job's sessions in the agents' folders by itself and sends them under its own
sign-in, which nothing in the job can stop; the action warns when it finds seshi's state there.

- It installs the seshi release its tag names (`version` picks another; with neither, as when
  the action is pinned to a commit, the latest), never using a seshi already on the runner. It
  signs in only in its end step, in a config folder of its own that it deletes after, so it
  leaves any other seshi sign-in on the runner alone. The installer and seshi find the system's
  own tools (`/usr/bin`, `/bin`) ahead of the job's `PATH`: on a self-hosted Mac without the
  Command Line Tools, that `git` is Apple's stub, so sessions carry no git name or email.
  `server` takes an https URL (plain http only to this machine), and `base-url`, a mirror of
  seshi's releases, an https or `file:` one.
- Pinned to a commit or a branch, set `version` too: the latest release can be older than the
  action, and a seshi too old for it (one whose `seshi upload` takes no `--in`) uploads nothing,
  with a warning.
- When the job ends, a failed one too, it signs in, uploads the sessions agents started since
  the action did that worked only in the job's workspace, then signs out. Sessions from before
  it (a previous job's, on a runner that keeps its home) and sessions that also worked elsewhere
  (another runner's, a person's own) stay out, as the folders each agent records tell it, links
  followed, and none taken with a `..` after a folder name or below a broken link: a Claude Code
  session by the folder its transcript starts in, so one that later moved out still counts. A
  session that names no absolute folder stays out too, as a Grok Build CLI session does unless seshi's
  hooks saw it. `folder` names another folder than the workspace, and `agents` (`codex,
  claude-code`) limits the upload to those agents.
- It labels each session with the run that made it, so `--label run=<link>` on `seshi search`
  finds that run's sessions ([labels](config.md#labels)). First thing, even when it then cannot
  install seshi, it gives the later steps `SESHI_NO_UPLOADER=1` and a state folder of its own
  (`XDG_STATE_HOME`), so seshi's hooks, on a runner that has them, start no uploader and queue
  what they capture where only the action reads it. Every later step in the job sees both
  variables, so any other tool that keeps its state under `XDG_STATE_HOME` (OpenCode, for one)
  starts without what it kept in the runner's own folder, and what it writes is gone when the
  job ends.
- It never fails the job: a seshi problem is a warning, and so is a pull request from a fork,
  which gets no secrets. It runs on Linux and macOS runners. It is a `node24` action, so a
  self-hosted runner older than v2.327.1 fails the step as it sets up: update the runner first.

## Other CI systems

Set three variables for the whole job, in the CI's own job variables rather than in one step's
shell (GitLab, for one, runs `after_script` in a shell of its own): `SESHI_KEYCHAIN=false` keeps
the credentials in a file, since a runner's keychain may prompt or hang; `SESHI_NO_UPLOADER=1`
leaves the upload to the step below, should the runner have seshi's hooks; and
`SESHI_LABELS__RUN=<a link to this run>` labels the sessions. Keep the token in a variable whose
name does not start with `SESHI_` (seshi reads those as settings, and takes no secret from them).
Then a step after the agent, in what runs after a failed job too (GitLab's `after_script`, for
one), which signs in only then:

```sh
printf '%s' "$UPLOAD_TOKEN" | seshi login --server https://seshi.acme.com --token - &&
  { seshi upload --since <the job's start> --in <the checkout> || true; }   # a failed upload still lets logout run
seshi logout --server https://seshi.acme.com
```

Install seshi first ([install.md](install.md)). `seshi upload --since` finds the agents' sessions as
the background uploader's sweep does ([capture.md](capture.md#uploading-by-hand)) and sends them
through the same rules; `--in` keeps it to the sessions that worked only in the job's checkout, so a
runner's other sessions (another runner's, a person's own) stay out, and a session takes its
repository from the checkout. Don't let the step fail the job. Pass `--since` the time the job
started, not an age: it goes by when a session started, so an age shorter than the job misses its
first sessions, and on a runner that outlives jobs a longer one sends earlier jobs' sessions too.
GitLab gives the time as `$CI_JOB_STARTED_AT`; elsewhere, write `date -u +%Y-%m-%dT%H:%M:%SZ` to a
file as the job starts.
`seshi logout` leaves no token on a runner that outlives the job. On a host where several runners run as
one user, give each job's seshi commands config and state folders of their own (`XDG_CONFIG_HOME`
and `XDG_STATE_HOME` set to the job's), so one job's `logout` does not sign another out and their
records stay apart; the config folder wants a copy of `~/.config/seshi/config.toml` (the runner's
seshi settings) and a link to `~/.config/git` (seshi reads git's config there too).

## Each agent

| Agent (`--agent`) | Run it headless | Where it keeps sessions |
|---|---|---|
| Claude Code (`claude-code`) | `claude -p`, or [`anthropics/claude-code-action`](https://github.com/anthropics/claude-code-action) | `~/.claude/projects`, or `$CLAUDE_CONFIG_DIR/projects` |
| Codex (`codex`) | `codex exec`, or [`openai/codex-action`](https://github.com/openai/codex-action) | `~/.codex/sessions`, or under `$CODEX_HOME` (the action's `codex-home` sets it). `--ephemeral` keeps none |
| Copilot CLI (`copilot-cli`) | `copilot -p` ([GitHub's guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/automate-with-actions)) | `~/.copilot/session-state`, or under `$COPILOT_HOME` |
| Factory Droid (`droid`) | `droid exec` ([Factory's guide](https://docs.factory.ai/cli/droid-exec/overview)) | `~/.factory/sessions` |
| Grok Build CLI (`cursor`) | `agent -p` ([its GitHub Actions guide](https://cursor.com/docs/cli/github-actions)) | `~/.cursor/projects`; its transcripts record no folder, so the action and `--in` leave them out |
| OpenCode (`opencode`) | `opencode run`, or its GitHub action ([OpenCode's guide](https://opencode.ai/docs/github/)) | `opencode.db` in its data folder (`XDG_DATA_HOME` moves it), or the file `OPENCODE_DB` names |

The upload has to see the folder the agent wrote. When the job moves it, set the variable for
the whole job (`env:` on the job in GitHub Actions), where the upload sees it too. When the
agent runs as another user or in a container of its own (`codex-action`'s
`safety-strategy: unprivileged-user`, a `docker run`), point the folder somewhere the upload can
read.
