# Capture in CI

When a CI job runs a coding agent, the machine is gone soon after the job ends, and the agent's session goes with it. Upload the session as the job's last step to keep it. GitHub Actions has a ready-made action for this, and other CI systems take [a short script](#other-ci-systems).

Your agent runs as it does now. You don't need `seshi capture install`.

## GitHub Actions

1. Make a token for CI. First add a source for it to your server's config, then [reload the config](config.md#reloading):

   ```toml
   [[sources]]
   id = "ci"
   type = "otlp"
   ```

   As an admin, make a token that can only write as that source:

   ```sh
   seshi tokens create service --service ci --scope sessions:write --label CI
   ```

   Read [Keep the token safe](#keep-the-token-safe) before you use it.

2. Save the token as a repository secret named `SESHI_CI_TOKEN`.

3. Add Seshi's action **before** the step that runs your agent:

   ```yaml
   jobs:
     review:
       runs-on: ubuntu-latest
       steps:
         - uses: actions/checkout@v4
         - uses: dosu-ai/seshi@vX.Y.Z   # A release from github.com/dosu-ai/seshi/releases
           with:
             server: https://seshi.acme.com
             token: ${{ secrets.SESHI_CI_TOKEN }}
         - run: codex exec "Review this change"   # Your agent, as you already run it
   ```

4. Run the job, then find its session. Each one is labeled with a link to its run:

   ```sh
   seshi sessions recent --owner svc:ci --since 1d
   seshi search "review" --label run=<link to the run>
   ```

The action installs Seshi at the start of the job. When the job ends, even if it failed, the action signs in, uploads, and signs out. If something goes wrong, you get a warning and the job's result doesn't change.

### Options

| Input | Default | What it does |
| --- | --- | --- |
| `server` | Required | Your server's address. It has to be `https`, unless the server is on the runner itself |
| `token` | Required | The token that uploads |
| `agents` | Every agent | Only these agents' sessions, such as `codex, claude-code` |
| `folder` | The job's workspace | Only sessions that worked in this folder |
| `version` | The release in the action's tag | The version of Seshi to install, as `X.Y.Z` |
| `base-url` | GitHub Releases | A mirror of Seshi's releases, on `https` or as a `file:` path |

If you pin the action to a commit or a branch, set `version` too. Otherwise the action installs the latest release, which can be older than the action.

### What it uploads

The action uploads sessions that started after it did and that worked only inside the job's folder. That keeps out sessions from earlier jobs, and anyone else's on a shared runner. For Claude Code, Seshi sees [only some of the folders](capture-rules.md#sessions-that-move-between-folders) a session worked in. A session that recorded no folder is left out, which includes [Grok Build CLI sessions](#where-each-agent-keeps-sessions).

Everyone in your organization can read these sessions, unless your server stores new ones as private. To limit them to admins and to service tokens that read, add `visibility = "owner"` to the `ci` source.

### Runners

The action works on Linux and macOS runners. On Windows it warns and uploads nothing. A self-hosted runner has to be v2.327.1 or later, or the step fails, because the action runs on Node 24.

> [!WARNING]
> On a self-hosted runner, run jobs as a user who doesn't use Seshi. If that user already captures sessions, their own uploader finds the job's sessions and uploads them under their name. The action warns you, but it can't stop that.

<details>
<summary>What the action changes for later steps</summary>

- **`SESHI_NO_UPLOADER=1`** and a new **`XDG_STATE_HOME`** keep any Seshi hooks on the runner from uploading by themselves. Other tools see `XDG_STATE_HOME` too. OpenCode, for one, starts without the state it kept in the runner's own folder, and what it writes there goes when the job ends.
- **`SESHI_LABELS__RUN`** holds the link to the run.
- **`PATH`** starts with the Seshi that the action installed.

The action finds system tools in `/usr/bin` and `/bin` before the job's `PATH`. On a Mac without Apple's Command Line Tools, Git there is a placeholder, so sessions have no Git name or email.

It gives up on the install after 10 minutes, and on all of its uploads after 20.

</details>

## Keep the token safe

**Any step in the job can take the token.** Steps run as the same user as the upload, so one can replace the program that uploads, or leave something running that copies the token. The action signs in only at the end, which keeps the token off the disk until then, but no longer.

- Don't give the token to a job that runs code you don't trust. On the `pull_request` trigger, GitHub withholds secrets from forks, and the action then warns and uploads nothing.
- Replace the token if a job did run code you don't trust.
- Never put a service token made without `--scope sessions:write` in CI. It can read every session on your server.

A token made as above can still read sessions that were uploaded as `svc:ci`, private ones included. If two pipelines shouldn't see each other's sessions, give each its own source and token.

For one person's own pipeline, use a device token instead. It uploads as them and reads only their sessions:

```sh
seshi tokens create device --owner alice@acme.com --expires 365d
```

## Other CI systems

1. Set these variables for the whole job, in your CI's own settings. If you set them in one step's shell, other steps may not see them.

   | Variable | Why |
   | --- | --- |
   | `SESHI_KEYCHAIN=false` | Keeps Seshi away from the runner's keychain, which could stop to ask for a password |
   | `SESHI_NO_UPLOADER=1` | Leaves the upload to your script, if the runner already has Seshi's hooks |
   | `SESHI_LABELS__RUN=<link to this run>` | Labels the sessions with the run |

   Keep the token in a secret variable, and don't start its name with `SESHI_`. Seshi reads those as settings.

2. [Install Seshi](install.md) in the job.

3. Upload in a step that runs after the agent, even if the job failed. In GitLab, that is `after_script`:

   ```sh
   printf '%s' "$UPLOAD_TOKEN" | seshi login --server https://seshi.acme.com --token - &&
     { seshi upload --since "$CI_JOB_STARTED_AT" --in "$CI_PROJECT_DIR" || true; }
   seshi logout --server https://seshi.acme.com
   ```

   This example uses GitLab's variables for the job's start time and its checkout. In another system, save the time as the job starts with `date -u +%Y-%m-%dT%H:%M:%SZ`.

Three parts of that script matter:

- **`--since` takes the job's start time,** not an age such as `1h`. A short age misses the start of a long job, and a long one picks up earlier jobs on the same runner.
- **`--in` names the checkout,** so other sessions on the runner stay out.
- **`seshi logout` always runs,** so no token is left on a runner that outlives the job.

If your CI fails the job when this step fails, make the step end with success.

<details>
<summary>Several runners that share one user</summary>

Give each job its own folders, by setting `XDG_CONFIG_HOME` and `XDG_STATE_HOME` for its Seshi commands. Otherwise one job's `logout` signs out the others.

Copy `~/.config/seshi/config.toml` into the new config folder if the runner has Seshi settings, and link `~/.config/git` there, because Seshi reads Git's settings from it.

</details>

### Without a server

In [serverless mode](serverless.md), use the script and replace `seshi login` with `seshi init --serverless --url <bucket> --owner <name>`. The job needs credentials that can write to the bucket. Leave out `seshi logout`, because there is no sign-in. The GitHub action works only with a server.

## Where each agent keeps sessions

The upload reads the files your agent wrote, so it has to run where it can see them.

| Agent | How to run it in CI | Where its sessions are |
| --- | --- | --- |
| Claude Code (`claude-code`) | `claude -p`, or [its GitHub action](https://github.com/anthropics/claude-code-action) | `~/.claude/projects`, or in `$CLAUDE_CONFIG_DIR` |
| Codex (`codex`) | `codex exec`, or [its GitHub action](https://github.com/openai/codex-action) | `~/.codex/sessions`, or in `$CODEX_HOME` |
| Copilot CLI (`copilot-cli`) | `copilot -p` ([GitHub's guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/automate-with-actions)) | `~/.copilot/session-state`, or in `$COPILOT_HOME` |
| Factory Droid (`droid`) | `droid exec` ([Factory's guide](https://docs.factory.com/droid-exec/overview)) | `~/.factory/sessions` |
| Grok Build CLI (`cursor`) | `agent -p` ([its guide](https://docs.grok.com/build/cli/headless-scripting)) | `~/.cursor/projects`. These record no folder, so the action and `--in` leave them out |
| OpenCode (`opencode`) | `opencode run`, or [its GitHub action](https://opencode.ai/docs/github/) | `opencode.db` in its data folder, or the file `$OPENCODE_DB` names |

- **If your job moves that folder** with one of these variables, set the variable for the whole job. In GitHub Actions, that is `env:` on the job.
- **If the agent runs as another user or in a container,** point its folder somewhere the upload can read. This includes `codex-action` with `safety-strategy: unprivileged-user`.
- **Codex with `--ephemeral`** keeps no session, so there is nothing to upload.
