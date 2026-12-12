# seshi's GitHub Copilot plugin

The hooks and `/session-capture` skill `seshi capture install copilot-cli` writes, packaged as a
Copilot CLI plugin, so an enterprise can roll capture out through Copilot's managed settings
instead of each person running the installer. The Copilot app reads the CLI's plugins too.
`seshi` must be on the PATH Copilot runs hooks with. Use the plugin or the installer, not both.

- `hooks/hooks.json`: `seshi hook copilot-cli <event>` on each event install writes, in the same
  file format as `~/.copilot/hooks/seshi.json`.
- `skills/session-capture/SKILL.md`: `/session-capture off|on|status|share|unshare`.
- The status line is not part of a plugin; `seshi capture install copilot-cli` sets it.

`src/capture.test.ts` checks these files match what the installer writes.

## Installing

```
copilot plugin marketplace add dosu-ai/seshi
copilot plugin install seshi@seshi
```

Or without the marketplace: `copilot plugin install dosu-ai/seshi:integrations/copilot-cli/plugin`.
Copilot reads the repository's `.github/plugin/marketplace.json`. An enterprise admin can require
the plugin for everyone on its Copilot plan with `extraKnownMarketplaces` and `enabledPlugins` in
Copilot's managed settings.
