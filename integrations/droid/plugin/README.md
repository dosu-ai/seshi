# seshi's Factory Droid plugin

The hooks and `/session-capture` skill `seshi capture install droid` writes, packaged as a Droid
plugin, so an org can roll capture out through its managed settings instead of each person
running the installer. `seshi` must be on the PATH Droid runs hooks with. Use the plugin or the
installer, not both: Droid runs a plugin's copy of a hook beside the settings' copy.

- `hooks/hooks.json`: `seshi hook droid <event>` on each event install writes.
- `skills/session-capture/SKILL.md`: `/session-capture off|on|status|share|unshare`.
- The status line is not part of a plugin; `seshi capture install droid` or managed settings set it.

`src/capture.test.ts` checks these files match what the installer writes.

## Installing

```
droid plugin marketplace add https://github.com/dosu-ai/seshi
droid plugin install seshi@seshi
```

Droid reads the repository's `.factory-plugin/marketplace.json`, not Claude Code's. For everyone
in an org, add to the org-managed settings:

```json
{
  "extraKnownMarketplaces": { "seshi": { "source": { "source": "github", "repo": "dosu-ai/seshi" } } },
  "enabledPlugins": { "seshi@seshi": true }
}
```
