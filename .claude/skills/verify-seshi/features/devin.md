# Devin CLI capture

`seshi capture install devin` writes seshi's hooks into `~/.config/devin/config.json` and the
`/session-capture` skill into `~/.config/devin/skills/`. Devin's hooks name only the session (a
two-word name), so seshi reads it from Devin's database, `~/.local/share/devin/cli/sessions.db`,
rebuilds it as ATIF with each subagent embedded, and files it as `devin/<name>.<install id>`.
It needs a Devin CLI signed in to a Devin account, and its model calls are real, so it is not
part of CI.

## Sub-features

- `dv-install`: install writes the hooks beside the person's own and the skill; uninstall takes
  out only seshi's.
- `dv-live`: a session reaches the store through the hooks, with real times, the model, tool
  calls and their outcomes, and token counts.
- `dv-subagent`: a `run_subagent` subagent is stored as a session of its own under its parent
  (`sessions ls --subagents`).
- `dv-session`: a command Devin runs finds its session from `DEVIN_TRACEPARENT`, which the
  SessionStart hook records, even when Devin runs inside Claude Code and inherits its session.
- `dv-toggle`: `/session-capture off`, typed in Devin, is done by the UserPromptSubmit hook; the
  session is retracted.
- `dv-compact`: after `/compact` the stored session keeps the conversation the summary replaced.
- `dv-sweep`: a turn no hook named (hooks off, a crash) is found by `seshi upload --agent devin
  --since 1d`, once.

## Driving it with control-seshi

Install Devin where it touches nothing of yours, sign in once there, then bring the sign-in and
the release into the run:

```bash
# Your own Devin data must not reach the run's install, Devin or the sweep.
unset XDG_DATA_HOME DEVIN_SESSIONS_DIR
mkdir -p <scratch>/devin-dl <scratch>/devin-home
curl -fsSL -o <scratch>/devin-dl/install.sh https://cli.devin.ai/install.sh   # read it first
HOME=<scratch>/devin-home bash <scratch>/devin-dl/install.sh < /dev/null
HOME=<scratch>/devin-home <scratch>/devin-home/.local/bin/devin auth login   # you sign in
C=.claude/skills/verify-seshi/scripts/control-seshi
$C up && export VERIFY_SESHI_RUN=<id>
H=$(eval "$($C env)"; echo "$HOME")
mkdir -p $H/.local/share/devin/cli
cp <scratch>/devin-home/.local/share/devin/credentials.toml $H/.local/share/devin/
ln -s <scratch>/devin-home/.local/share/devin/cli/_versions $H/.local/share/devin/cli/_versions
mkdir -p $H/work/calc && printf 'def add(a, b):\n    return a + b\n' > $H/work/calc/calc.py
$C cli --name install -- capture install devin
(eval "$($C env)"; export SESHI_NO_UPLOADER=1; unset SESHI_SESSION_ID SESHI_AGENT
 cd $H/work/calc && $H/.local/share/devin/cli/_versions/current/bin/devin \
   --model swe-2-flash-medium --permission-mode autonomous --sandbox \
   --respect-workspace-trust false -p "First use the run_subagent tool to have a subagent read calc.py …")
$C cli --name flush -- daemon --once --json
$C cli --name ls -- sessions ls --subagents
```

- **Stored.** `sessions export devin/<key>` has `source: devin`, real times, reasoning, each tool
  call with `ok`, and an LLM call per reply; Devin's own system text is not in it.
- **Session commands.** `-r <name> -p "/session-capture off"` turns it off through the hook;
  `-p "Run … seshi capture status --session --agent devin"` names the session.
- **Interactive.** Drive `devin` (no `-p`) in a pseudo-terminal to `/compact`, then check the
  stored session still has the turns before it.

## Gotchas

- Devin shows no hook output (Devin 3000.16): there is no notice of capture at the start.
- `--sandbox` forces the autonomous permission mode, where the edit tool is refused in `-p`;
  the shell still runs, so ask for shell commands.
- In the interactive screen a `/` opens a command picker: Enter accepts it, a second Enter sends
  it. Text typed while a turn runs is queued and sent with the next message as one prompt.
- Devin also writes `~/.local/share/devin/cli/transcripts/<name>.json` (ATIF), but only for
  interactive sessions and without subagents; seshi reads the database, which has every session.
- Use a cheap model (`swe-2-flash-medium`); `devin models` lists them with their prices.
