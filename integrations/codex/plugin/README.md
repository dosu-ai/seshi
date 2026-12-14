# seshi's Codex plugin

Session Capture's hooks and `$session-capture` skill, packaged as a Codex plugin. `seshi` must be
on the PATH Codex runs hooks with.

- `hooks/hooks.json`: `seshi hook codex <event>` on `SessionStart`, `UserPromptSubmit` and `Stop`.
  A plugin can't set Codex's `notify`, which `seshi capture install codex` captures with, so the
  plugin captures on `Stop` instead.
- `skills/session-capture/SKILL.md`: `$session-capture off|on|status|share|unshare`.

`src/capture.test.ts` checks these files match what the installer writes. Use the plugin or the
installer, not both: each turn would then be captured twice, which is harmless but wasted work.

## Installing

```
codex plugin marketplace add dosu-ai/seshi
codex plugin add seshi@seshi
```

Then trust the plugin's hooks: `/hooks` in the CLI, or Settings > Hooks in the desktop app. Codex
skips untrusted hooks, so until then the plugin captures nothing. Codex asks again whenever a
plugin update changes the hooks.

Codex reads the repository's `.agents/plugins/marketplace.json`, not Claude Code's
`.claude-plugin/marketplace.json`.

For everyone in an org, declare the same hooks under `[hooks]` in Codex's `requirements.toml`
instead. Codex trusts managed hooks by policy, so no one has to review them.
