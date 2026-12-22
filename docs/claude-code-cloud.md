# Claude Code cloud sessions

Claude Code cloud sessions run on claude.ai/code, through `claude --cloud`, or as routines. Each one runs in a temporary VM that your laptop's hooks can't reach, and its files are deleted with the VM. To capture these sessions, Seshi has to run inside the VM.

There are two ways to put it there. Both need you to [prepare the cloud environment](#prepare-each-cloud-environment).

| | For your whole organization | For one repository |
| --- | --- | --- |
| How | Turn on Seshi's plugin in Claude's managed settings | Commit Seshi's hooks to the repository |
| Who can set it up | An organization Owner | Anyone who can commit |
| Sessions with several repositories | Yes | No |
| Threads in Claude's projects | Yes | No |
| [Claude Tag](https://claude.com/docs/claude-tag/overview) sessions | No | Yes |

You can use both. If a repository's own hooks sign in, they capture the session and the plugin steps aside, so nothing is uploaded twice.

Neither one can break a cloud session. If a step fails, it writes an error and the session carries on without capture, so [check that it works](#check-that-it-works) after you set it up.

## Capture for the whole organization

An Owner adds this under [**Organization settings > Claude Code > Managed settings**](https://claude.ai/admin-settings/claude-code):

```json
{
  "extraKnownMarketplaces": {
    "seshi": {
      "source": { "source": "github", "repo": "dosu-ai/seshi", "ref": "vX.Y.Z" }
    }
  },
  "enabledPlugins": {
    "seshi@seshi": true
  },
  "env": {
    "CLOUD_SESHI_SERVER": "https://seshi.acme.com"
  }
}
```

Merge it with what is already there. If your Enterprise plan has settings for each group, add it to every group and to **Everyone else**. Don't put a token in managed settings.

| Setting | What to put |
| --- | --- |
| `ref` | A [release tag](https://github.com/dosu-ai/seshi/releases) you have reviewed, or a full commit SHA (Claude Code 2.1.324 or later). To upgrade, change it. Without it, you get whatever is on the main branch |
| `CLOUD_SESHI_SERVER` | Your server's address. Without it, the plugin does nothing in the cloud |
| `CLOUD_SESHI_VERSION` | Optional. The exact version to install from npm, as `X.Y.Z`. By default, it is the version of the tag in `ref`. Don't set one before `0.58.0`. Those don't check each repository when a session has several |

You don't need `"autoUpdate": true` with a pinned `ref`. If you add it without one, Claude Code installs new versions that nobody has reviewed.

Next, [prepare each cloud environment](#prepare-each-cloud-environment). Then set the two variables in step 3, or a session can start before the plugin arrives and go uncaptured.

### What happens on laptops

Managed settings reach your team's laptops too.

- **With Seshi installed,** the plugin captures sessions there as well. If you also ran `seshi capture install`, both sets of hooks run, and each session is still uploaded once.
- **Without Seshi installed,** Claude Code reports `seshi: not found` at each hook. Install Seshi with [Fleet deployment](fleet.md), or turn the plugin on only for groups that have it.
- **On Windows without Git Bash,** Claude Code reports an error when a session starts, because the cloud setup step needs `sh`. Capture still works.

The variables start with `CLOUD_SESHI_` because a `SESHI_SERVER` here would override every laptop's own server.

## Capture for one repository

Run this in the repository, then commit the result:

```sh
seshi capture install claude-code --cloud --server https://seshi.acme.com
git add .claude && git commit -m "chore: capture Claude Code cloud sessions"
```

This adds `.claude/seshi-cloud.sh`, and hooks in `.claude/settings.json` beside any you already have. On a laptop the script stops at once. In the cloud it installs the version of Seshi that generated it, signs in, and captures the session. It keeps its settings apart from any other Seshi on the VM.

- **To upgrade,** run the command again and commit. Do this if an old script leaves `/session-capture off` with no effect in the cloud.
- **To remove it,** run `seshi capture uninstall claude-code --cloud`.

## Prepare each cloud environment

Do this for every environment whose sessions you want, in its settings on claude.ai/code. An Owner edits shared environments on the **Cloud environments** admin page.

### 1. Allow the network

Set network access to **Limited**. Add your server's host, such as `seshi.acme.com`, under **Allowed domains**, and turn on **Allow package managers** so that Seshi can be installed from npm. **Full** access also works.

### 2. Add your token as a network secret

Add a network secret for your server's host, with the header `Authorization`, the prefix `Bearer`, and a Seshi token. Claude's proxy adds it to requests to that host, so sessions never see the token. An environment variable would show it to everyone who uses the environment.

Every session in the environment can use the token through the proxy, so give it as little access as you can.

**For your own environment,** create a device token. Sessions are stored as yours, and the token can read only yours:

```sh
seshi tokens create device --owner alice@acme.com --expires 365d
```

**For a shared environment,** add a source to your server's config and restart the server:

```toml
[[sources]]
id = "claude-cloud"
type = "otlp"
```

Then create a token that can only write to it:

```sh
seshi tokens create service --service claude-cloud --scope sessions:write --label "Claude cloud environments"
```

Sessions are stored under `svc:claude-cloud`, with that source's `visibility` and `filter`. The token can read only what was uploaded under that name, so create one source and token for each environment you want to keep apart.

> [!CAUTION]
> Always include `--scope sessions:write`. Without it, a service token can read every session in your organization, and so could anyone in the environment.

### 3. Make sessions wait for the plugin

Skip this step if you only use hooks committed to a repository. Otherwise, add these to the environment's own variables, not to managed settings:

```sh
CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1
CLAUDE_CODE_SYNC_PLUGIN_INSTALL_TIMEOUT_MS=60000
```

If the plugin takes longer than the minute this allows, the session starts without it and isn't captured.

> [!NOTE]
> Network secrets exist only in environments that Anthropic hosts. Neither method can sign in from a [self-hosted environment](https://code.claude.com/docs/en/self-hosted-environments).

## Check that it works

Start a cloud session in the environment, and send Claude this:

```text
Check that seshi captures this session. Run this and show me the raw output:
claude --version; env | grep -E 'SYNC_PLUGIN|CLOUD_SESHI'; cat ~/.local/state/seshi/cloud-setup.log; seshi capture status
```

You should see:

- The two `CLAUDE_CODE_SYNC_PLUGIN_INSTALL` variables, and `CLOUD_SESHI_SERVER` with your server.
- `signed in to <your server> with seshi X.Y.Z`.
- `Session Capture: capturing`, with your server after `uploads go to:`.

If you committed hooks to a repository, only the last one appears.

Two lines look wrong but are normal here. `claude-code not installed` appears because the hooks come from the plugin or the repository. `uploader: not running · 0 queued` appears until the first turn ends.

Send one more message, then run `seshi capture status` again. The session is now listed under `recent sessions:`. To confirm that it is stored, an admin can run `seshi sessions ls --all --owner <owner>`, where the owner is `alice@acme.com` or `svc:claude-cloud`.

### If something is missing

| What you see | Why | What to do |
| --- | --- | --- |
| No `SYNC_PLUGIN` variables | Step 3 is missing, or the session runs in another environment | Check the environment. A project's threads use the project's environment |
| No `CLOUD_SESHI_SERVER` | Managed settings don't have it, or don't reach this person | Add it for every group |
| No `cloud-setup.log` | Setup is still running, or failed | Wait three minutes, which is the longest it can take, and send the prompt again. If it is still missing, check the variables and start a new session. Setup runs only when a session starts |
| `could not install` | The VM can't reach npm, and it has no Seshi of its own | Turn on **Allow package managers** in step 1 |
| `could not sign in` | The host isn't allowed, or the network secret is missing or wrong | Check steps 1 and 2 |
| The chip under the prompt says `sign in` | The same, or `CLOUD_SESHI_SERVER` isn't set | Click it. It tries to sign in again, and says what to fix if it can't |

After you fix the allowed domains or the network secret, click the chip again in the same session. Once it signs in, whatever was waiting uploads.

## Sessions with several repositories

These sessions start in the folder that holds every clone, and only the plugin can capture them. Seshi checks each repository in that folder. If any one of them is on an exclude list, nothing from the session is uploaded.

- The check runs only on the VM. These uploads don't name a repository, so the server can't check again.
- If you set `capture.remotes`, Seshi doesn't capture these sessions, because the folder they start in isn't one of your repositories.

## Threads in Claude's projects

Only the plugin can capture a project's threads, because repository hooks don't load there. In the project's settings on claude.ai, choose the environment you prepared. A project always uses its own environment, not the last one you used on claude.ai/code. A thread in a project with no repository is stored without a repository name.

If your Enterprise plan also collects threads through the [Compliance API](claude-compliance.md), a thread that the plugin captures is stored twice. The Compliance API can leave out project threads, but only all of them. Remove `claude_projects` from `product_surfaces` once *every* project with threads uses an environment you prepared, and keep it until then. An empty `product_surfaces` reads every product.
