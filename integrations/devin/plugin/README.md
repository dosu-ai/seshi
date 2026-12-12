# seshi's Devin plugin

The hooks and `session-capture` skill `seshi capture install devin` writes, packaged as a Devin
plugin, so an org can roll capture out through its required plugins instead of each person running
the installer. `seshi` must be on the PATH Devin runs hooks with. Use the plugin or the installer,
not both.

- `hooks.json`: `seshi hook devin <event>` on each event install writes.
- `skills/session-capture/SKILL.md`: `/seshi:session-capture off|on|status|share|unshare`.

`src/capture.test.ts` checks these files match what the installer writes.

## Installing

```
devin plugins install dosu-ai/seshi#integrations/devin/plugin
```

`--local` installs it on this machine only. Without it, the plugin also goes to your Devin Cloud
sessions, where its hooks fail harmlessly: the cloud machine has no seshi. Devin Cloud sessions are
captured by the server's [`devin-cloud` source](../../../docs/devin-cloud.md) instead.

For everyone in an org, an admin with the Manage plugins permission adds the repository under
Customize, Plugins, Add plugin, From repository, which puts it in the org's `requiredPlugins`.
