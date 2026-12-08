# seshi's Claude Code plugin

The same hooks and `/session-capture` skill `seshi capture install claude-code` writes into
`~/.claude/settings.json`, packaged as a Claude Code plugin (F9.6), for rolling out through a
plugin marketplace or managed settings instead of each person running the installer.

- `hooks/hooks.json`: `hooks/capture.sh <event>` on SessionStart, Stop, SubagentStop,
  PreCompact and SessionEnd. Outside a cloud session the script runs `seshi hook claude-code
  <event>`, so `seshi` must be on the PATH Claude Code runs hooks with. In a Claude Code cloud
  session it sets seshi up itself; see [below](#cloud-sessions).
- `hooks/capture.sh`: written by `pluginScript()` in `../src/cloud.ts`, which shares its cloud
  part with the script `seshi capture install claude-code --cloud` commits to a repository.
  `src/capture.test.ts` fails when the file is not what it writes: edit `cloud.ts`, then run
  `bun -e 'import { pluginScript } from "./integrations/claude-code/src/cloud"; await
  Bun.write("integrations/claude-code/plugin/hooks/capture.sh", pluginScript())'` from the
  repository's root.
- `skills/session-capture/SKILL.md`: `/session-capture off|on|status|share|unshare` for the current session.
- `skills/setup/SKILL.md`: `/seshi:setup`, which walks the person through setting seshi up
  (a sandbox, one laptop, a team's server or serverless bucket, or joining a team). Its body is
  [`docs/agent-setup.md`](../../../docs/agent-setup.md) word for word, the same guide other
  agents follow; `src/capture.test.ts` keeps the two equal, so edit the doc and copy it here.
- `hooks/register.tsx`: the Session Capture chip and `/session-capture` for the Claude desktop
  app's Code tab, which has no status line (F9.4). See below.
- The status line is not part of a plugin; add `"statusLine": {"type": "command", "command":
  "seshi statusline"}` to the settings (managed settings can).

A hook that runs registers Claude Code as installed in seshi's capture state, so the sweep
covers it from then on. `integrations/claude-code/src/capture.test.ts` checks these files match
what the installer writes.

## Cloud sessions

Enabled for an organization in Claude's server-managed settings, with the team's server as
`SESHI_SERVER` in their `env`, the plugin captures every Claude Code cloud session
(claude.ai/code, `claude --cloud`, routines), sessions with several repositories included. In a
cloud session (`CLAUDE_CODE_REMOTE=true`) its hooks:

- do nothing when the repository has `.claude/seshi-cloud.sh` (seshi's committed cloud hooks
  capture there), or when `SESHI_SERVER` is not set;
- on SessionStart, install `@dosu/seshi@$DOSU_SESHI_VERSION` (`latest` when unset) when the VM
  has no seshi, and sign in with `seshi login --proxy-auth`, with a CLI config and capture state
  of their own for that server; the token is the cloud environment's network secret for the
  server's host;
- hand each event to `seshi hook claude-code` once a sign-in succeeded;
- never fail the session: a problem is said on stderr, and the hook exits 0.

The managed-settings JSON and each cloud environment's allowed domain and network secret are in
[`docs/capture.md`](../../../docs/capture.md#claude-code-cloud-sessions). Claude Tag sessions get
no server-managed settings; capture them with the per-repository hooks.

## Installing

At the prompt of a Claude Code terminal session:

```
/plugin install seshi --marketplace dosu-ai/seshi
```

From a shell: `claude plugin install seshi --marketplace dosu-ai/seshi`. In the desktop app,
where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with
`dosu-ai/seshi`, then Add plugin. A plugin installed from a terminal at the user scope loads
in the desktop app's sessions too.

## The desktop chip

The Code tab of the Claude desktop app has no `statusLine` setting, so the plugin's hooks module
puts a chip in the prompt footer, beside the mode labels:

- `Session Capture ◉` while this session is captured, `Session Capture ⏸` when it is not (turned
  off, paused, excluded by a rule), with anything that needs action after a separator
  (`Session Capture ◉ · 3 queued`, `· sign in`). It asks `seshi statusline --json`, so it says
  what the hooks will do, at the start of the session, after each turn and every 30 seconds.
- Clicking it turns capture off or on for this session: `seshi capture off|on --session <id>`,
  as the `/session-capture` skill does. Turning it off retracts what was uploaded (F9.7). A line above the
  prompt says what happened for five seconds.
- `/session-capture` flips it; `/session-capture on`, `off` and `status` set it or say why it is
  as it is.

The chip runs `seshi`. The desktop app does not always see your shell's `PATH`: when the chip says
`seshi not found`, set the plugin's **seshi command** option to the full path `which seshi`
prints. `tests/register.test.tsx` runs under `claude plugin test integrations/claude-code/plugin`;
`tests/capture/capture.test.ts` checks the CLI answers with the fields the chip reads.

