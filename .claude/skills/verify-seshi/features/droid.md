# Factory Droid capture

`seshi capture install droid` writes seshi's hooks into `~/.factory/settings.local.json`, the
status line into `~/.factory/settings.json` (chaining one already there) and the
`/session-capture` skill into `~/.factory/skills/`. Droid runs the hooks at SessionStart, Stop,
SubagentStop, PreCompact and SessionEnd, beside any in `hooks.json` and `settings.json`, and
seshi uploads `~/.factory/sessions/<folder>/<id>.jsonl`. A subagent has a file of its own there,
linked to its parent. It needs a Droid CLI signed in to Factory, so it is not part of CI.

## Sub-features

- `dr-install`: install writes the three files and the skill; the person's own hooks in
  `hooks.json` and `settings.json` keep running; `capture uninstall droid` removes seshi's and
  puts the old status line back.
- `dr-live`: a Droid session reaches the store, its prompt as the person's and Droid's own
  reminders labelled `synthetic`, each record at its line's time.
- `dr-subagent`: a Task subagent is stored as a session of its own, its parent the session that
  started it (`sessions ls` shows `+1 subagent`).
- `dr-session`: a command Droid runs sees `SESHI_SESSION_ID` and `SESHI_AGENT=droid` (SessionStart
  writes them to `CLAUDE_ENV_FILE`), so `capture status|off --session --agent droid` finds it.
- `dr-status`: Droid's interactive screen shows `Session Capture ◉` after the person's line.
- `dr-backfill`: `seshi upload --agent droid --since 1d` reads the store: sessions already sent
  are `up to date`, one turned off `skipped`.

## Driving it with control-seshi

Droid only needs a Factory sign-in, not a plan, when its model is a custom one, so
`scripts/droid-model.ts` stands in for the Anthropic API on localhost and scripts each turn (its
header lists the scripts). Install Droid where it touches nothing of yours, start a run, and sign
in once in the run's home:

```bash
npm install --prefix <scratch> droid
D=<scratch>/node_modules/.bin/droid
C=.claude/skills/verify-seshi/scripts/control-seshi
$C up && export VERIFY_SESHI_RUN=<id>
H=$(eval "$($C env)"; echo "$HOME")
(eval "$($C env)"; "$D")   # choose Login, finish in the browser, then quit
mkdir -p $H/work/calc && printf 'def add(a, b):\n    return a + b\n' > $H/work/calc/calc.py
bun .claude/skills/verify-seshi/scripts/droid-model.ts $H/work/calc &
# In $H/.factory/settings.json: the stand-in, and the folder trusted for the interactive screen.
#   "customModels": [{ "model": "stand-in", "displayName": "Stand-in",
#     "baseUrl": "http://127.0.0.1:18765", "apiKey": "none", "provider": "anthropic" }]
#   "trustedFolders": { "/private<$H>/work/calc": { "trustedAt": "<now>" } }
$C cli --name install -- capture install droid
(eval "$($C env)"; export SESHI_NO_UPLOADER=1; unset SESHI_SESSION_ID SESHI_AGENT
 cd $H/work/calc && "$D" exec --model custom:stand-in --auto high -o json "SESHI-MAIN go")
$C cli --name flush -- daemon --once --json
$C cli --name ls -- sessions ls --subagents
```

- **Stored.** `sessions export droid/<id>` has `source: droid`, the model in its metadata, the
  prompt as a `user` record, and the reminders and the background task's report `synthetic`. The
  subagent's task from its parent is `synthetic` too.
- **Subagent.** `sessions ls --subagents --json` gives the subagent's `parent_session_id`.
- **Session commands.** `"SESHI-STATUS go"` and `"SESHI-OFF go"` run seshi from Droid's shell; the
  first prints `session droid <id>: capture is on`, and after the second the session is not
  stored.
- **Status line.** The interactive `droid` in the run's environment (no `--model`: it takes
  arguments as a prompt) shows the line under the prompt.

## Gotchas

- `Task` is allowed only at `--auto high` in `droid exec`.
- Without a plan, a prompt to Factory's own models fails with "No active subscription found";
  it costs nothing, and the session is `too short yet`.
- Before 1.29, SubagentStop ran in the parent and a subagent ran Stop; seshi handles both.
- An org setting `allowManagedHooksOnly: true` keeps user hooks from running, seshi's included.
