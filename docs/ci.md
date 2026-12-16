# Capturing agents in CI

A coding agent that a CI job runs (a review of every pull request, a nightly fix) works on a
machine that is gone when the job ends, so no hook or background uploader is left to send its
session. Give the job two steps of its own: sign seshi in before the agent runs, and upload the
agent's sessions after it, even when the job failed. The agent runs as it already does, and
nothing needs `seshi capture install`.

## A token for CI

The job signs in with a token kept in the CI's secrets. Give it no more than writing:

- **A pipeline the team shares**: a service token that only writes. A service token that writes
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

In serverless mode the job runs `seshi init --serverless --url <bucket> --owner <name>` instead
of `seshi login`, with credentials that may write the bucket ([serverless.md](serverless.md)).

## The steps

In GitHub Actions, with the token in a secret named `SESHI_CI_TOKEN`:

```yaml
jobs:
  review:
    runs-on: ubuntu-latest
    env:
      SESHI_KEYCHAIN: "false"
      SESHI_LABELS__RUN: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
    steps:
      - uses: actions/checkout@v4
      - name: Sign seshi in
        continue-on-error: true
        env:
          TOKEN: ${{ secrets.SESHI_CI_TOKEN }}
        run: |
          npm i -g @dosu/seshi
          printf '%s' "$TOKEN" | seshi login --server https://seshi.acme.com --token -
      - name: Review
        run: codex exec "Review this change"   # the agent, run as the job already runs it
      - name: Upload the agent's session
        if: always()
        continue-on-error: true
        run: seshi upload --since 6h --agent codex
```

- `SESHI_KEYCHAIN=false` keeps the credentials in a file, since a runner's keychain may prompt or
  hang. The token goes in on stdin: seshi takes no secret from its environment.
- `SESHI_LABELS__RUN` labels each session with the run that made it, so `--label run=<link>` on
  `seshi search` finds that run's sessions ([labels](config.md#labels)).
- `if: always()` uploads the session of a failed run too, and `continue-on-error` keeps a seshi
  problem from failing the job: a server that is down, or a pull request from a fork, which gets
  no secrets.
- `seshi upload --since` finds the agent's sessions as the background uploader's sweep does
  ([capture.md](capture.md#uploading-by-hand)) and sends them through the same rules. `6h`
  covers the longest job GitHub runs by default. A session takes its repository from the
  checkout.

Other CI systems take the same steps, with the upload in what runs after a failed job too
(GitLab's `after_script`, for one).

## Each agent

| Agent (`--agent`) | Run it headless | Where it keeps sessions |
|---|---|---|
| Claude Code (`claude-code`) | `claude -p`, or [`anthropics/claude-code-action`](https://github.com/anthropics/claude-code-action) | `~/.claude/projects`, or `$CLAUDE_CONFIG_DIR/projects` |
| Codex (`codex`) | `codex exec`, or [`openai/codex-action`](https://github.com/openai/codex-action) | `~/.codex/sessions`, or under `$CODEX_HOME` (the action's `codex-home` sets it). `--ephemeral` keeps none |
| Copilot CLI (`copilot-cli`) | `copilot -p` ([GitHub's guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/automate-with-actions)) | `~/.copilot/session-state`, or under `$COPILOT_HOME` |
| Factory Droid (`droid`) | `droid exec` ([Factory's guide](https://docs.factory.ai/cli/droid-exec/overview)) | `~/.factory/sessions` |
| Grok Build CLI (`cursor`) | `agent -p` ([its GitHub Actions guide](https://cursor.com/docs/cli/github-actions)) | `~/.cursor/projects` |
| OpenCode (`opencode`) | `opencode run`, or its GitHub action ([OpenCode's guide](https://opencode.ai/docs/github/)) | `opencode.db` in its data folder (`XDG_DATA_HOME` moves it), or the file `OPENCODE_DB` names |

The upload step has to see the folder the agent wrote: when the job moves it, give the upload
step the same variable, and when the agent runs as another user or in a container of its own
(`codex-action`'s `safety-strategy: unprivileged-user`, a `docker run`), point the folder
somewhere the upload step can read. A job with several agents uploads each with its own
`--agent`, or drops `--agent` to send them all.
