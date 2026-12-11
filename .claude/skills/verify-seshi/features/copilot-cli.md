# Copilot CLI capture

`seshi capture install copilot-cli` writes `$COPILOT_HOME/hooks/seshi.json` (`~/.copilot` by
default), a hook file of seshi's own, the status line in `settings.json` and the
`/session-capture` skill. Copilot runs the hooks at Stop, SubagentStop, PreCompact and
SessionEnd, and seshi uploads the session's `session-state/<id>/events.jsonl`. It needs a real
Copilot CLI signed in to an account with Copilot, so it is not part of CI.

## Sub-features

- `cp-install`: install writes the hook file, the status line (chaining one already there) and
  the skill; `capture uninstall copilot-cli` removes them and puts the old status line back.
- `cp-live`: a Copilot session reaches the store, its prompt as typed.
- `cp-backfill`: `seshi upload` finds sessions Copilot logged before install (the sweep).
- `cp-subagent`: a subagent's work lands in its parent's session, and no session appears under
  the subagent's id.
- `cp-compact`: `copilot --resume=<id> -p "/compact"` fires PreCompact, which queues the session.
- `cp-toggle`: `copilot --resume=<id> -p "/session-capture off" --allow-tool 'shell(seshi)'` runs
  the skill, which runs `seshi capture off --session --agent copilot-cli`; the store then lists
  the session `deleted`.
- `cp-status`: Copilot's interactive screen shows `Session Capture ◉` under the prompt.

## Driving it with control-seshi

Copilot keeps its sign-in in the macOS keychain, which follows `HOME`, so run Copilot with your
own `HOME` and point only `COPILOT_HOME` at a scratch folder. Sign in once with
`COPILOT_HOME=<scratch> copilot login --device-code`; your own `~/.copilot` stays untouched.
The hooks need nothing else from you: they name the run's launcher, which brings the run's
build and state (see "Hooks, status lines and external apps" in [../SKILL.md](../SKILL.md)).

```bash
C="$(git rev-parse --show-toplevel)/.claude/skills/verify-seshi/scripts/control-seshi"
"$C" up --server          # prints export VERIFY_SESHI_RUN=<id> and export VERIFY_SESHI_LAUNCHER='<run>/bin/seshi'
export VERIFY_SESHI_RUN=<id> VERIFY_SESHI_LAUNCHER='<run>/bin/seshi'
export COPILOT_HOME=<scratch>
"$C" cli --name install -- capture install copilot-cli   # the harness adds --command <launcher>
# Read back what install wrote: the hooks (bash and powershell), the status line and the skill
# all name the launcher. Never edit these files by hand.
grep -F "$VERIFY_SESHI_LAUNCHER" "$COPILOT_HOME/hooks/seshi.json" "$COPILOT_HOME/settings.json" \
  "$COPILOT_HOME/skills/session-capture/SKILL.md"
(cd <a project> && copilot -p "<a prompt that edits a file and runs a command>" --allow-all-tools --no-ask-user)
# The status line, from any folder, through the launcher:
printf '{"session_id":"x","cwd":"%s"}' "$PWD" | "$VERIFY_SESHI_LAUNCHER" statusline --agent copilot-cli
"$C" cli --name flush -- daemon --once --json
"$C" cli --name ls -- sessions ls
```

The GitHub Copilot desktop app runs the same hook files through a login shell whose PATH you
don't control (one with an older `seshi` on it answered `this seshi does not capture
'copilot-cli'`). Start it with `COPILOT_HOME=<scratch>` and nothing else of the run's; the
launcher's absolute path in the hooks is what makes them reach the run. If the capture log shows
another seshi, the install did not name the launcher: run the harness install again, don't edit
the files.

- **Hooks.** The run's `spool/` holds a Stop capture with the log's path, then a SessionEnd capture
  marked final with none (the uploader finds the log through `COPILOT_HOME`).
- **Stored.** `sessions ls` lists `copilot-cli/<id>`; `sessions read copilot-cli/<id>` starts with
  the prompt as a `user` event, then the assistant's text, tool calls and results.
- **Backfill.** `upload --since 1d` says `uploaded copilot-cli:<id>` for older sessions in
  `COPILOT_HOME`, and `up to date` for the live one.

## Gotchas

- A subagent's own Stop names the subagent as the session; seshi leaves it to the parent's
  SubagentStop, so `sessions ls` shows no session under a subagent's id.
- Each prompt uses a chat request on the signed-in account (Copilot Free has 200 a month), and
  Free cannot run the explore subagent ("400 The requested model is not supported"): ask for
  `agent_type general-purpose`.
- Run from inside Claude Code, Copilot inherits `SESHI_SESSION_ID`; `--session --agent
  copilot-cli` ignores it and reads `COPILOT_AGENT_SESSION_ID`.
