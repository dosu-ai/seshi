# grok terminal app capture

`seshi capture install grok` writes `~/.grok/hooks/seshi.json`, a hook file of seshi's own, the
status line into `[ui.status_line]` of `~/.grok/config.toml`, and the `/session-capture` skill
into `~/.grok/skills/`. grok runs the hooks at Stop, StopCancelled,
SubagentStop, PreCompact and SessionEnd, and seshi uploads
`~/.grok/sessions/<folder, URL-encoded>/<id>/updates.jsonl`. A subagent is a session of its own,
linked to the one whose folder holds `subagents/<id>/`. grok runs with a custom model and no xAI
account, so `scripts/grok-model.ts` stands in for it; not part of CI.

## Sub-features

- `gk-install`: install writes the hook file, the status line and the skill, keeps the person's
  own hooks and runs their status line first; `capture uninstall grok` removes seshi's and puts
  their status line back. grok's built-in row is left as it is.
- `gk-status`: the interactive `grok` shows `Session Capture ◉` in its status row.
- `gk-live`: a grok session reaches the store: its prompts as the person's, grok's own notes to
  the model labelled `synthetic`, each tool call with its result, a command that exited non-zero
  failed, and reasoning.
- `gk-subagent`: a background subagent is stored as a session of its own, its parent the session
  that started it (`sessions ls` shows `+1 subagent`).
- `gk-session`: a command grok runs sees `GROK_SESSION_ID`, so `capture status|off --session
  --agent grok` finds the session.
- `gk-cursor`: with `GROK_CURSOR_HOOK_ENTRIES=1` grok also runs `~/.cursor/hooks.json`; seshi's
  Cursor hooks ignore those calls (`capture.log`: `cursor stop: ignored a call from grok`), and
  grok's Claude Code calls are ignored as before.

## Driving it with control-seshi

Install grok where it touches nothing of yours. xAI's installer links `grok` and `agent` into
`/usr/local/bin` or `~/.local/bin` unless its own bin folder is already on PATH, so run it with
a scratch home and that folder on PATH:

```bash
curl -fsSL -o <scratch>/install.sh https://x.ai/cli/install.sh   # read it first
env -i HOME=<scratch>/grok-home PATH=<scratch>/grok-home/.grok/bin:/usr/bin:/bin SHELL=/bin/zsh \
  bash <scratch>/install.sh
GROK=<scratch>/grok-home/.grok/bin
C=.claude/skills/verify-seshi/scripts/control-seshi
$C up && export VERIFY_SESHI_RUN=<id>
H=$(eval "$($C env)"; echo "$HOME")
mkdir -p $H/.grok $H/work/app && printf 'export function login(user: string) {\n  return user;\n}\n' > $H/work/app/login.ts
(cd $H/work/app && git init -q)
cat > $H/.grok/config.toml <<'TOML'
[models]
default = "stand-in"

[model.stand-in]
model = "stand-in"
base_url = "http://127.0.0.1:18766/v1"
api_key = "none"
api_backend = "responses"
TOML
bun .claude/skills/verify-seshi/scripts/grok-model.ts &
$C cli --name install -- capture install grok
(eval "$($C env)"; cd $H/work/app && PATH=$GROK:$PATH grok -p --always-approve \
  "RUNCMD READ FAILCMD SPAWN THINK where is the login handler?")
$C cli --name flush -- daemon --once --json
$C cli --name ls -- sessions ls --subagents
```

- **Stored.** `sessions export grok/<id>` has `source: grok`, the prompt as a `user` record, the
  subagent's report `synthetic`, the failing `cat` a `tool` record with `ok: false`.
- **Subagent.** `sessions ls --subagents --json` gives the subagent's `parent_session_id`.
- **Session commands.** `"SESHI-STATUS go"` and `"SESHI-OFF go"` run seshi from grok's shell; the
  first prints `session grok <id>: capture is on`, and after the second the session is not stored.
- **Continue.** `grok -p -c "…"` adds a turn to the same session.

## Gotchas

- grok needs `created_at`, `output` and `sequence_number` on the stream's events; the stand-in
  sends them.
- grok marks a command that exited non-zero `completed`; its `rawOutput.exit_code` says it failed.
- In a folder grok does not trust, an interactive session holds back even your own hooks; `grok -p`
  counts the folder as trusted for them.
