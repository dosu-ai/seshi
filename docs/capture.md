# Capture sessions

Seshi hooks into your coding agents and uploads each session while you work. When a turn ends, the agent's hook tells Seshi, and a background uploader sends the new part of the session to your team's server. In [serverless mode](serverless.md), it writes straight to your bucket. Seshi removes the secrets it recognizes before anything leaves your machine.

Once capture is on, it covers every session on the machine. You can [turn it off](capture-rules.md) for a repository, a folder, or a single session, and take back a session you have already uploaded.

> [!NOTE]
> By default, everyone on your team's server can read new sessions. You can [keep one session, or a whole repository, private](capture-rules.md#keep-sessions-private).

## Set up capture

1. Choose where your sessions go.

   | You want to | Run |
   | --- | --- |
   | Join a team server | `seshi login --server https://seshi.acme.com` ([Signing in](sign-in.md)) |
   | Write to a shared bucket, with no server | `seshi init --serverless --url s3://<bucket>/<prefix>` ([Serverless mode](serverless.md)) |
   | Keep sessions on this machine | `seshi setup --local` to see what would change, then `seshi setup --local --yes`, which also does step 2. If you already set up a bucket, Seshi keeps using it, so check the `Store` line first |

2. Install the hooks. Seshi finds your agents by their settings folders, such as `~/.claude` and `~/.codex`.

   ```sh
   seshi capture install --dry-run          # Show what would change
   seshi capture install                    # Every agent Seshi finds
   seshi capture install claude-code codex  # Only these
   ```

3. Restart Amp, OpenCode, pi, and Oh My Pi if they are running, because they load Seshi when they start. In pi and Oh My Pi, `/reload` also works.

4. Finish a turn in your agent, then check that the session went up:

   ```sh
   seshi capture status
   ```

   ```text
   Session Capture: capturing
     here (/Users/alice/code/app): capture is on (global)
     uploads go to: https://seshi.acme.com
     uploader: not running · 0 queued · last ran 2026-12-21T21:24:31.227Z
   …
   recent sessions:
     claude-code:0199f3c2-7d41-4c1a-9e55-2f6b8f0d7a10  uploaded
   ```

   `uploader: not running` is normal between turns. The next hook starts it.

Sessions from before you installed Seshi stay where they are until you [upload them](backfill.md). If you continue one, Seshi uploads all of it, from its start.

## How capture works

1. **The hook** runs when a turn ends. It writes a small file to a queue on your disk and exits within a few milliseconds, so the agent never waits for the network.
2. **The uploader** reads the queue, checks your [capture rules](capture-rules.md), removes secrets, and sends the new records. The server removes secrets again before it stores anything.
3. **The sweep** looks through your agents' session folders every 15 minutes, while the uploader runs, for turns that a hook missed. It skips anything from before you installed capture.
4. **The status line** shows `◉` when the session you are in is being captured and `⏸` when it is not.

[Status line and uploads](uploads.md) explains each part, and what Seshi does when an upload can't go through.

## Agents that need their own setup

`seshi capture install` covers the agents on your machine. Sessions that run elsewhere need another way in.

### Claude Code cloud sessions

Cloud sessions run in a temporary VM that your laptop's hooks can't reach. Turn on Seshi's plugin for your whole organization, or commit hooks to a repository. See [Claude Code cloud sessions](claude-code-cloud.md).

### Cursor Cloud agents

The server reads these from Cursor's API, so nothing changes in your repositories. See [Cursor Cloud](cursor-cloud.md).

Early versions of Seshi captured them through hooks committed with `seshi capture install cursor --project`. If a repository still has those hooks, remove them:

1. Revoke their token with `seshi tokens revoke --owner cursor-cloud`. Cloud VMs keep uploading with the older version until you do.
2. Delete `.cursor/seshi-cloud.sh`.
3. Delete its two steps from `.cursor/environment.json`.
4. Delete the `seshi hook cursor … --cloud` entries from `.cursor/hooks.json`.

### Devin Cloud, CI, and sandboxes

- [Devin Cloud](devin-cloud.md) sessions are read by the server.
- [Capture in CI](ci.md) uploads what an agent did in a CI job.
- The [Docker Sandboxes kit](../deploy/sandbox/README.md) captures Claude Code and Codex inside `sbx` sandboxes. Run `seshi-sandbox flush` before you [remove a sandbox](../deploy/sandbox/README.md#removing-a-sandbox), so that queued turns are sent.

## Next steps

| Guide | What it covers |
| --- | --- |
| [Supported agents](capture-agents.md) | What Seshi installs for each agent, and how that agent behaves. |
| [Choose what to capture](capture-rules.md) | Rules, pauses, sharing, and taking a session back. |
| [Upload past sessions](backfill.md) | Send the sessions you already have. |
| [Status line and uploads](uploads.md) | What the status line means, and why an upload might wait. |
| [Check a session](doctor.md) | Find out why a session is missing or incomplete. |
