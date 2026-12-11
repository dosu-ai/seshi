# Antigravity capture

`seshi capture install antigravity` adds a `seshi` group to `~/.gemini/config/hooks.json` (the
agy CLI, app and IDE all read it), the status line in `~/.gemini/antigravity-cli/settings.json`
and the `/session-capture` skill. A `Stop` hook uploads each conversation's step log; a
`PreInvocation` hook carries out `/session-capture` before the model sees it. It needs a real agy
signed in to a Google account, so it is not part of CI.

## Sub-features

- `ag-install`: install adds the group beside other groups, chains an existing status line and
  adds the skill; uninstall removes them and puts the status line back.
- `ag-live`: a conversation reaches the store with its prompts, tool calls and results.
- `ag-subagent`: a subagent's conversation is stored as its own session, linked to its parent.
- `ag-toggle`: `agy -p "/session-capture off" --conversation <id>` ends the turn with seshi's
  answer (exit 3 in print mode), and the store lists the session `deleted`.
- `ag-status`: `agy -r <id>` shows `Session Capture ◉`, or `⏸` once it is off.
- `ag-backfill`: `seshi upload` finds older conversations and reads their folder and parent from
  `conversation_summaries.db`.

## Driving it with control-seshi

agy keeps everything, its sign-in included, under `$HOME/.gemini`, with no setting to move it:
run agy with `HOME` set to a scratch folder. Sign in once with `HOME=<scratch> agy`. `$C cli
--home <scratch>` runs the run's seshi with that `HOME` (the run's folders for everything of
seshi's own), and the launcher keeps the `HOME` agy's hooks run with, so seshi installs into,
and reads, agy's scratch home.

```bash
C="$(git rev-parse --show-toplevel)/.claude/skills/verify-seshi/scripts/control-seshi"
"$C" up --server          # prints export VERIFY_SESHI_RUN=<id> and export VERIFY_SESHI_LAUNCHER='<run>/bin/seshi'
export VERIFY_SESHI_RUN=<id> VERIFY_SESHI_LAUNCHER='<run>/bin/seshi'
"$C" cli --home <scratch> --name install -- capture install antigravity   # adds --command <launcher>
# Read back what install wrote: hooks, status line and skill all name the launcher. Never edit
# these files by hand.
grep -rF "$VERIFY_SESHI_LAUNCHER" <scratch>/.gemini/config/hooks.json \
  <scratch>/.gemini/antigravity-cli/settings.json <scratch>/.gemini/*/skills/session-capture 2>/dev/null
(cd <a project> && HOME=<scratch> agy -p "<a prompt that edits a file and runs a command>" --mode accept-edits)
"$C" cli --home <scratch> --name flush -- daemon --once --json
"$C" cli --name ls -- sessions ls
```

No `PATH="$R/bin:$PATH"` and no seshi variables for agy: its hooks reach the run through the
launcher's absolute path.

## Gotchas

- In print mode a command needs a `permissions.allow` rule in agy's `settings.json`
  (`command(python3)`); a rule matches the whole command line, so a pipeline needs its own.
- The first interactive run shows a color-scheme screen that `-p` skips.
- agy keeps `conversation_summaries.db` in WAL mode. seshi opens it read-only, which sees writes
  agy hasn't checkpointed yet; only when that fails does it read the file immutable, without
  them. A subagent swept before its row can be read takes its parent from its log's first
  message.
