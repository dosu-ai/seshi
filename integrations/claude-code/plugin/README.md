# seshi's Claude Code plugin

The same hooks and `/session-capture` skill `seshi capture install claude-code` writes into
`~/.claude/settings.json`, packaged as a Claude Code plugin (F9.6), for rolling out through a
plugin marketplace or managed settings instead of each person running the installer.

- `hooks/hooks.json`: `seshi hook claude-code <event>` on SessionStart, Stop, SubagentStop,
  PreCompact and SessionEnd, as the installer writes them. `seshi` must be on the PATH Claude
  Code runs hooks with. SessionStart also runs `hooks/capture.sh`, the cloud setup, which does
  nothing outside a Claude Code cloud session; see [below](#cloud-sessions).
- `hooks/capture.sh`: `pluginScript()` in `../src/cloud.ts`, with the seshi release it installs
  by default. `src/capture.test.ts` fails when the file is not `pluginScript` of the repository's
  version: edit `cloud.ts`, then run `bun -e 'import { pluginScript } from
  "./integrations/claude-code/src/cloud"; import { VERSION } from "@seshi/model"; await
  Bun.write("integrations/claude-code/plugin/hooks/capture.sh", pluginScript(VERSION))'` from the
  repository's root. Each release writes its version into it (`scripts/release-version.ts`).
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
`CLOUD_SESHI_SERVER` in their `env`, the plugin captures every Claude Code cloud session
(claude.ai/code, `claude --cloud`, routines), sessions with several repositories included, and
threads in Claude's projects whose cloud environment is set up for it. Each cloud environment also
sets the two `CLAUDE_CODE_SYNC_PLUGIN_*` variables in
[`docs/claude-code-cloud.md`](../../../docs/claude-code-cloud.md#prepare-each-cloud-environment). In a cloud session
(`CLAUDE_CODE_REMOTE=true`) with that server set, its SessionStart's cloud setup:

- installs `@dosu/seshi` at the release the plugin came with, or `CLOUD_SESHI_VERSION`
  (`X.Y.Z` only), unless the seshi on the PATH is that release (where npm is blocked, it uses the
  seshi the VM has);
- signs the VM's own seshi in with `seshi login --server <server> --proxy-auth`: the token is
  the cloud environment's network secret for the server's host, never in the settings;
- runs `seshi hook claude-code SessionStart` when the VM had no seshi for the plugin's own
  SessionStart hook, and logs what it did to
  `~/.local/state/seshi/cloud-setup.log`;
- never fails the session: a problem is said on stderr and in that log, and it exits 0.

The plugin's own hooks then capture the session as on a laptop, and `/session-capture` acts on
the same seshi. When the repository's committed cloud hooks (`.claude/seshi-cloud.sh`) have
signed in on the VM, seshi leaves the session to them, so it is uploaded once.

The managed-settings JSON and each cloud environment's allowed domain and network secret are in
[`docs/claude-code-cloud.md`](../../../docs/claude-code-cloud.md). Claude Tag sessions get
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
  what the hooks will do, at the start of the session, after each turn, `/clear` and `/resume`,
  and every 30 seconds.
- While it says `sign in`, clicking it signs you in and leaves capture as it is, paused or not: it
  runs `seshi login` against the server in your CLI config, opens the sign-in page in the browser,
  and shows the page and any code to enter in a line above the prompt. The chip says
  `signing in…` until you finish; another click opens the same page again. If the sign-in fails or
  runs out, the line says why and the chip says `sign in` again. Where no browser opens (a remote
  or headless session), use the link. A server that takes only the org key needs `seshi login` in
  a terminal. To pause while signed out, use `/session-capture off`.
- In a cloud session (`CLAUDE_CODE_REMOTE=true`), that click signs in as `hooks/capture.sh` does:
  `seshi login --server "$CLOUD_SESHI_SERVER" --proxy-auth`, with no page to open. It works once
  the environment's allowed domain and network secret are right, even if they were fixed after the
  session started. Until then a line above the prompt says for a minute what is wrong, or that no
  `CLOUD_SESHI_SERVER` is set, and links to the setup guide.
- Where a repository's own cloud hooks have signed in, they capture the session, so the chip, its
  clicks and `/session-capture on|off|status` all run their seshi, with its server and folders.
- Otherwise, clicking it turns capture off or on for this session: `seshi capture off|on --session <id>`,
  as the `/session-capture` skill does. Turning it off retracts what was uploaded (F9.7). A line above the
  prompt says what happened for five seconds.
- `/session-capture on` and `off` set it, and `/session-capture` or `/session-capture status` says
  why it is as it is. The chip's module answers these itself, without a turn; `share`, `unshare`
  and anything else go to the skill, as these do when the module can't find `seshi`. The name is the skill's, so the module hooks its runs
  (`seshi:session-capture`) and registers no command: Claude Code refuses a name a skill holds.

The chip runs `seshi`. The desktop app does not always see your shell's `PATH`: when the chip says
`seshi not found`, set the plugin's **seshi command** option to the full path `which seshi`
prints. `tests/register.test.tsx` runs under `claude plugin test integrations/claude-code/plugin`;
`tests/capture/capture.test.ts` checks the CLI answers with the fields the chip reads.

