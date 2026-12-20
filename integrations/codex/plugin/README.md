# seshi's Codex plugin

Session Capture's hooks and `$session-capture` skill as a Codex plugin. It captures on `Stop`,
`SubagentStop` and `SessionEnd`, since a plugin can't set the `notify` that
`seshi capture install codex` uses; `src/capture.test.ts` keeps its other hooks and its skill equal
to install's. Use the plugin or install, not both. Codex reads `.agents/plugins/marketplace.json`,
not Claude Code's marketplace.

## Installing

```
codex plugin marketplace add dosu-ai/seshi
codex plugin add seshi@seshi
```

Then trust its hooks in `/hooks` (Settings > Hooks in the desktop app), and again after an update
changes them; untrusted hooks don't run. `seshi` must be on your shell's PATH, in a release that
includes the Codex plugin or a later one: compare `seshi --version` with the
[changelog](../../../CHANGELOG.md). An older one runs the hooks but captures nothing.

For an org, declare the same hooks under `[hooks]` in Codex's `requirements.toml` instead, which
Codex trusts without review, and set `[features] hooks = true` there so a user's own settings
can't turn them off. Their commands must be absolute paths under its `managed_dir`, such as
`/enterprise/hooks/seshi hook codex Stop`.
