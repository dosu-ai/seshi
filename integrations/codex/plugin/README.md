# seshi's Codex plugin

Session Capture's hooks and `$session-capture` skill, packaged as a Codex plugin.

- `hooks/hooks.json`: `seshi hook codex <event>` on `SessionStart` and `UserPromptSubmit`, as
  `seshi capture install codex` writes, and on `Stop`, `SubagentStop` and `SessionEnd` to capture.
  A plugin can't set Codex's `notify`, which install captures with.
- `skills/session-capture/SKILL.md`: `$session-capture off|on|status|share|unshare`.

`src/capture.test.ts` checks these files match what the installer writes. Use the plugin or the
installer, not both: Codex would run seshi's notice and `$session-capture` hooks twice.

## Installing

```
codex plugin marketplace add dosu-ai/seshi
codex plugin add seshi@seshi
```

Then trust the plugin's hooks: `/hooks` in the CLI, or Settings > Hooks in the desktop app. Codex
skips untrusted hooks, so until then the plugin captures nothing. Codex asks again whenever a
plugin update changes the hooks.

The hooks run `seshi`, so it must be on your shell's PATH, which the desktop app also runs Codex
with.

Codex reads the repository's `.agents/plugins/marketplace.json`, not Claude Code's
`.claude-plugin/marketplace.json`.

For everyone in an org, declare the same hooks under `[hooks]` in Codex's `requirements.toml`
instead. Codex trusts managed hooks by policy, so no one has to review them. It wants their
commands to be absolute paths under the `managed_dir` it names, so install seshi there and write
each command as, for example, `/enterprise/hooks/seshi hook codex Stop`.
