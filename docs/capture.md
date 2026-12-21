# Capture sessions

Seshi captures coding-agent sessions in real time. Agent hooks forward each turn to Seshi, a background uploader sends new records to your team's server (or runs the pipeline and writes directly to the bucket in serverless mode), a periodic sweep catches anything hooks missed, and a status line indicates whether the active session is being captured. You can disable capture globally, per repository, per folder, or for a single session; turning capture off for a session retracts it from the store.

```
agent turn ──▶ seshi hook ──▶ spool ──▶ seshi daemon (uploader) ──POST /v1/sessions──▶ server
                 │ rules                    │ sweep of the agents' folders
                 ▼                          ▼
            state file  ◀────────────  upload positions, secrets, problems
                 ▲
            seshi statusline (local only)
```

## Installing

First sign in to your team's server (`seshi login`, see [Signing in](cli.md#signing-in)) or configure serverless mode (`seshi init --serverless`, see [Serverless mode](serverless.md)). Then install hooks for your agents:

```sh
seshi capture install            # Install hooks for every detected agent
seshi capture install claude-code codex
seshi capture install pi opencode
seshi capture install --service  # Keep the uploader running between sessions
```

Seshi detects installed agents from their settings directories (`~/.claude`, `~/.codex`, and so on). Claude Code is also detected when `claude` is on `PATH`, so `install` creates its settings file even if Claude Code has never been launched.

### Supported agents

| Agent | Installed files | Events |
| --- | --- | --- |
| **Claude Code** | Hooks, status line, and `/session-capture` skill in `~/.claude/settings.json` and `~/.claude/skills/session-capture/` (relocated by `CLAUDE_CONFIG_DIR`) | `SessionStart`, `Stop`, `SubagentStop`, `PreCompact`, `SessionEnd` |
| **Codex** | `notify` in `~/.codex/config.toml` (relocated by `CODEX_HOME`; existing `notify` programs continue to run after Seshi's); `SessionStart` and `UserPromptSubmit` hooks in `~/.codex/hooks.json` for the startup notice and `$session-capture`; `$session-capture` skill in `~/.agents/skills/session-capture/` | `notify`, plus sweep of `~/.codex/sessions`; `SessionStart` and `UserPromptSubmit` handle only the notice and `$session-capture`. The Codex plugin captures on `Stop`, `SubagentStop`, and `SessionEnd` instead |
| **Copilot CLI** *(preview)* | Dedicated hook file `~/.copilot/hooks/seshi.json`; status line in `~/.copilot/settings.json`; `/session-capture` skill in `~/.copilot/skills/` (relocated by `COPILOT_HOME`) | `Stop`, `SubagentStop`, `PreCompact`, `SessionEnd`, plus sweep of `~/.copilot/session-state` (shared with the GitHub Copilot app) |
| **Factory Droid CLI** *(preview)* | Hooks in `~/.factory/settings.local.json` (which Droid executes alongside `hooks.json` and `settings.json`, avoiding `hooks.json` shadowing `settings.json`); status line in `~/.factory/settings.json`; `/session-capture` skill in `~/.factory/skills/` | `SessionStart`, `Stop`, `SubagentStop` (for a subagent's own session, since Droid 1.29), `PreCompact`, `SessionEnd`, plus sweep of `~/.factory/sessions` |
| **Antigravity** *(preview)* | `seshi` group in `~/.gemini/config/hooks.json` (read by the CLI, app, and IDE); status line in `~/.gemini/antigravity-cli/settings.json`; `/session-capture` skill in `~/.gemini/config/skills/` | `Stop`; `PreInvocation` executes `/session-capture` (`off`, `on`, `status`, `share`, `unshare`) before the model sees it; plus sweep of each surface's `brain/` directory (since there is no session-end event) |
| **Devin CLI** *(preview)* | Hooks in `~/.config/devin/config.json` and `/session-capture` skill in `~/.config/devin/skills/` (relocated by `XDG_CONFIG_HOME`; `%APPDATA%\devin` on Windows). Because Devin hooks pass only the session name, Seshi reads sessions from `~/.local/share/devin/cli/sessions.db` (`DEVIN_SESSIONS_DIR` relocates it to `<dir>/cli/`; the background sweep follows `DEVIN_SESSIONS_DIR` only when set in the uploader's environment, and a relative path also requires `DEVIN_PROJECT_DIR`, though hooks still capture those sessions) as ATIF with each subagent conversation, storing them as `<name>.<install-id>` (e.g., `dawn-lilac.3fa2c1d0`) since Devin names repeat across installs | `SessionStart` (records the run's `DEVIN_TRACEPARENT`), `UserPromptSubmit` (`/session-capture`), `Stop`, `PreCompact`, `SessionEnd`, plus database sweep for missed turns. Devin does not display hook output, so no startup notice appears; use `/session-capture status`. Devin Cloud sessions are read by a server source instead ([Devin Cloud sync](devin-cloud.md)) |
| **xAI's grok CLI** *(preview)* | Dedicated hook file `~/.grok/hooks/seshi.json`; status line in `[ui.status_line]` of `~/.grok/config.toml` (an existing one runs first, and one that is off comes back on uninstall; grok's built-in row is left unchanged); `/session-capture` skill in `~/.grok/skills/` (relocated by `GROK_HOME`). Commands grok runs see `GROK_SESSION_ID`, so `--session` finds the session | `Stop`, `StopCancelled` (a turn that did not complete), `SubagentStop` (a subagent's own session, linked to the session whose folder records it), `PreCompact`, `SessionEnd`, plus sweep of `~/.grok/sessions` |
| **Grok Build, formerly Cursor** *(editor and CLI)* | Hooks in `~/.cursor/hooks.json`; Grok Build CLI status line in `~/.cursor/cli-config.json`; `/session-capture` skill in `~/.cursor/skills/session-capture/`; prompts to install the status bar extension ([The Grok Build status bar](#the-grok-build-status-bar)) | `stop` (also for token usage, [Token usage in Grok Build](#token-usage-in-grok-build)), `sessionEnd`; `postToolUse`, `postToolUseFailure`, and `beforeReadFile` for tool results ([Tool results in Grok Build](#tool-results-in-grok-build)); `beforeSubmitPrompt` for `/session-capture` and tracking the last prompted chat |
| **pi** | Extension `~/.pi/agent/extensions/seshi.ts` (relocated by `PI_CODING_AGENT_DIR`) | `agent_end` (`Stop`), `session_shutdown` (`SessionEnd`, not triggered by `/reload`); built-in `/session-capture` command (`off`, `on`, `status`, `share`, `unshare`); plus sweep of `~/.pi/agent/sessions` (or the folder specified by `PI_CODING_AGENT_SESSION_DIR` or `sessionDir` in pi settings) |
| **Oh My Pi** *(preview)* | Extension `~/.omp/agent/extensions/seshi.ts` (`PI_CONFIG_DIR` renames `.omp`; a profile, `OMP_PROFILE` or else `PI_PROFILE`, moves it to `~/.omp/profiles/<name>/agent`) | Same as pi, plus sweep of the agent folder's `sessions/` (on macOS and Linux, `$XDG_DATA_HOME/omp/sessions` once `omp config init-xdg` has made it), or of `PI_CODING_AGENT_SESSION_DIR`, with subagents' sessions up to eight generations down |
| **Amp** *(preview)* | Plugin `~/.config/amp/plugins/seshi.ts` (relocated by `XDG_CONFIG_HOME`); restart Amp after installing so it loads | `agent.end` (`Stop`) exports the whole thread with `amp threads export` and stores it as ATIF with the thread ID as the session ID, converted the same way as `scripts/import-amp.ts`; `session.start` (`SessionStart`) for the startup notice. There is no `/session-capture` command; use `seshi capture pause`. Threads started on the web or another machine are left to [the sync script](amp.md) |
| **OpenCode** *(1.x and 2.x)* | Plugin `~/.config/opencode/plugins/seshi.js`; TUI plugin `~/.config/opencode/seshi/tui.js` registered in `tui.json`'s `plugin` list (1.x) and folder registered in `cli.json`'s `plugins` list (2.x); `/session-capture` command `~/.config/opencode/command/session-capture.md` (relocated by `XDG_CONFIG_HOME`) | 1.x: `session.idle` (`Stop`) with full session. 2.x: `experimental.idle` hook, or end of a failed or interrupted run (`Stop`), passing the session ID. `session.created` (`SessionStart`) for the startup notice; `/session-capture` (`off`, `on`, `status`, `share`, `unshare`) |

Grok Build's CLI (formerly Cursor CLI, agent `cursor`) and the grok CLI (xAI's `grok` command, agent `grok`) are separate programs, captured separately.

Devin, Grok Build's editor, the grok CLI, and Copilot can also invoke Claude Code's hooks during their own sessions. Seshi ignores those calls so they are not recorded under Claude Code, and logs the reason in `capture.log` (for example, `claude-code Stop: ignored a call from Devin (DEVIN_PROJECT_DIR is set)`). The grok CLI also runs `~/.cursor/hooks.json` when its `cursor_hook_entries` setting is on; Seshi's Cursor hooks ignore those calls the same way, and Seshi's grok hooks capture the session. grok then reports a hook load error for Seshi's `beforeReadFile` hook, which it cannot yet run in Cursor's format; the error is harmless.

### pi, OpenCode, and Amp extensions

Neither pi, OpenCode, nor Amp supports shell hooks; each loads code at startup. Seshi installs a managed file that each agent loads, which invokes `seshi hook pi|opencode|amp <event>` with a JSON payload on stdin so rules, spooling, and uploading work identically to shell-hook agents.

- **Managed files:** `install` writes each file completely (overwriting local edits on subsequent installs), and `uninstall` removes it. If a non-Seshi file already exists at the same path, Seshi leaves it unchanged and does not capture that agent.
- **Restarting and disabled flags:** Restart pi (or run `/reload`) and restart OpenCode after installing. Launching pi with `--no-extensions` or `--no-session`, or OpenCode with `--pure`, disables capture.
- **pi transcripts:** pi writes append-only JSONL session files with the working directory on the first line, enabling incremental chunk uploads, background sweeps, and `seshi upload --since`.
- **Oh My Pi:** This fork of pi loads the same extension from its own folder and is captured as `omp`, with its subagents' files in their parent's folder. Its files start with a title line; older ones (before June 2026) do not, and are known by the folder Oh My Pi keeps them in. In a session folder pi and Oh My Pi share (`PI_CODING_AGENT_SESSION_DIR`), the sweeps and `seshi upload` take files with the title line as `omp`'s and the rest as `pi`'s, even when the folder is inside `.omp`. A file an agent's hooks hand over is that agent's wherever it is, so the same file may be captured under both names. Turning capture off for such a file under either name turns it off under both, its subagents included. With `PI_CODING_AGENT_DIR` set, Oh My Pi uses pi's folder and runs pi's extension instead, so its sessions there are captured as `pi`: by its hooks, pi's sweep (its subagents by the hooks alone) and `seshi upload`. The `omp` format is new in this release: a server from an earlier release refuses `omp` sessions (`unsupported_agent`), so upgrade the server before capturing Oh My Pi.

#### How OpenCode sessions are read

OpenCode stores sessions in a SQLite database rather than flat files. Seshi exports each captured OpenCode session in 1.x's `opencode export` shape (`{info, messages}`) to `transcripts/opencode/<id>.json` and uploads it whole on each update. The same two plugin files support both OpenCode 1.x and 2.x (each exports one default object: 1.x reads `server` or `tui`; 2.x reads `setup`):

- **OpenCode 1.x:** After each turn, the plugin fetches the full session through OpenCode's client and passes it to Seshi.
- **OpenCode 2.x:** Plugins cannot read a full session directly, so the hook (`experimental.idle` from 2.2.1; before that, and on failed or interrupted runs, when the run ends) passes the session ID and Seshi reads the session directly from OpenCode's database.
- **Session lifecycle and subagents:** OpenCode has no session-end event, so sessions close once the uploader sees them go idle. Subagent sessions (OpenCode's task tool) are captured as separate sessions linked to their parent ID.

#### Sweeping OpenCode's database

The background sweep and `seshi upload --since` read OpenCode's database read-only to capture sessions the plugin never saw (prior to `install`, or runs without the plugin) and any missed turns:

- **Database paths:** Reads `opencode.db` in OpenCode's data directory (relocated by `XDG_DATA_HOME`) and each sibling `opencode-<channel>.db` used by 2.x release channels, or exclusively the file named by `OPENCODE_DB` (a 2.x plugin also passes its release channel so hooks read that channel's database).
- **Deduplication:** Writes `transcripts/opencode/<id>.json` only when missing or older than the database with meaningful content changes. Reordered keys, newer `time.updated`, post-turn computed totals (`cost`, `tokens`, `summary`), and 1.x per-prompt file change diffs do not trigger re-upload; a new title does. The uploader sweep also catches up already-known sessions regardless of start age if a hook failed to read a turn.
- **Schema detection:** Seshi identifies 1.x databases from tables `session`, `message`, and `part`, and 2.x databases from `session_v2` and `session_message` (plus `session_part` from 2.2.2). Because OpenCode 2.x copies 1.x sessions once while retaining only each message's last usage step, sessions present in both tables are read from 1.x with only subsequent 2.x messages appended from 2.x. Seshi never launches OpenCode; unrecognized database schemas (such as early 2.x previews) are skipped, and `seshi upload --since` reports why.

#### OpenCode TUI plugin registration

Capture works without the TUI plugin; the TUI plugin is only required for the status indicator and model-free `/session-capture` commands.

- **OpenCode 1.x (`tui.json`):** `install` adds Seshi's TUI plugin to the `plugin` list in `tui.json`, preserving all other entries and settings. `uninstall` removes only Seshi's entry (and removes the file if only `$schema` remains). OpenCode also supports `tui.jsonc`; if `tui.json` contains comments, Seshi leaves it unchanged so comments are not stripped, and `install` and `capture status` print the entry to add manually.
- **OpenCode 2.x (`cli.json`):** OpenCode 2.x reads `plugins` in `cli.json` and loads local plugins by directory (loading `tui.js` inside it). `install` registers `~/.config/opencode/seshi` and replaces the file path entry that 2.x copies over from `tui.json` (which 2.x cannot load). Because 2.x generates `cli.json` on first launch (and Seshi avoids creating it prematurely so 2.x still migrates `tui.json`), run `seshi capture install opencode` again after launching OpenCode 2.x for the first time (`capture status` reminds you until then). Seshi acquires OpenCode 2.x's lock on `cli.json` before modifying it; if OpenCode holds the lock for more than a few seconds, `install` leaves the file untouched and asks you to re-run.

### Merging, wrappers, and background services

- **Safe merging and uninstall:** `install` preserves existing hooks and is idempotent. In Claude Code settings, Devin's `config.json`, and Droid's `settings.local.json`, non-list hook entries stop `install` with an error rather than overwriting them. Existing status lines in Claude Code or Grok Build CLI are preserved by moving them to `~/.claude/seshi-statusline.json` (or `~/.cursor/seshi-statusline.json`) and configuring `seshi statusline --chain <file>`, which runs the original command first and appends Seshi's status. Non-Seshi skills named `seshi` are left unchanged. `seshi capture uninstall` removes only Seshi's entries and restores chained status lines; already-uploaded sessions remain in the store.
- **How the `/session-capture` skill identifies the active session:** The skill is identical across agents (Grok Build also loads Claude Code and Codex skill folders, so it may appear multiple times) and passes `--agent`. Seshi identifies the current session via `SESHI_SESSION_ID` in Claude Code and Droid (set by `SessionStart`), `CODEX_THREAD_ID` in Codex, `COPILOT_AGENT_SESSION_ID` in Copilot CLI, `GROK_SESSION_ID` in the grok CLI, recorded `DEVIN_TRACEPARENT` in Devin CLI (from `SessionStart`), or, in Grok Build's editor and CLI, the single Grok Build session seen in the current folder in the past 24 hours.
- **Custom command wrappers:** Hooks invoke the compiled binary by absolute path, or `seshi` from the agent's `PATH`. Use `--command <program>` to install through a wrapper. Reinstalls recognize the specified command, previously recorded commands, the skill's command, standard launchers such as `npx -y seshi`, and wrappers shared across all capture events plus the status line or Codex notifier. If an unfamiliar command replaced a capture hook, Seshi asks who owns it: run `seshi capture uninstall <agent> --command <program>` for a Seshi wrapper or `seshi capture uninstall <agent> --keep-command <program>` for another tool, then reinstall.
- **Plugins and fleet deployment:** Some agents have a plugin bundling the same hooks and skill in `integrations/<agent>/plugin/`, for distribution through the agent's plugin marketplace or managed settings instead of `install`. Each plugin's README explains how to install it and require it for everyone. Use either a plugin or `install` for an agent, not both: a plugin sets no status line and does not install Seshi. For fleet-wide multi-user setup, see [Fleet management](fleet.md) (`seshi managed reconcile` runs `install` as each user at login).
- **Persistent uploader service (`--service`):** Installs a launchd agent (macOS), systemd user unit (Linux), or Task Scheduler task (Windows) running `seshi daemon --keep-alive`. If a hook-started uploader is active, the service waits for it to stop before taking over. Because background services do not inherit your shell environment, launchd and systemd units carry the variables that relocate Seshi's folders and the agents' session stores (`XDG_STATE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `DEVIN_SESSIONS_DIR`, `OPENCODE_DB`, `GROK_HOME`, and Oh My Pi's `PI_CONFIG_DIR`, `OMP_PROFILE` and `PI_PROFILE`), so the service uses the same capture folder, CLI config, and agent folders as the hooks. `install` warns about any `SESHI_*` environment variables it detects (move them to your CLI config instead) and, on Windows, relocated agent directories that Task Scheduler cannot propagate.

## Docker Sandboxes

For Claude Code and Codex running inside [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) (`sbx`), use the [Docker Sandboxes kit](../deploy/sandbox/README.md) (`deploy/sandbox/`). The kit installs capture hooks on sandbox creation, signs in with a device token on boot or via `seshi-sandbox login`, adds the network rule for your Seshi server, and `seshi-sandbox flush` sends what is queued before you remove the sandbox ([Removing a sandbox](../deploy/sandbox/README.md#removing-a-sandbox)).

## The GitHub Copilot app

The GitHub Copilot app stores conversations in the same directory as Copilot CLI (`~/.copilot/session-state`) and runs the same hook file, so `seshi capture install copilot-cli` captures both.

Observed behavior (tested on version 1.6.1 on macOS):

- **No status indicator:** The app has no status line and does not display hook output in chat. Run `/session-capture status` in the chat to check capture state.
- **Session completion:** Archiving or deleting a chat triggers `SessionEnd`; quitting the app does not. Each reply's `Stop` hook uploads progress so far, and the background sweep catches anything remaining.
- **Worktrees and non-repo chats:** The app creates git worktrees under `~/.copilot/repos/copilot-worktrees/<repo>/<branch>` (even when `COPILOT_HOME` relocates other files) and runs chats without a repository in `~/.copilot/chats/`. Listing a folder in `capture.exclude` also excludes matching folders inside its repository's worktrees ([CLI config](config.md#the-clis-config)).
- **Deleting chats:** Deleting a chat in the app does not delete Seshi's copy. Run `/session-capture off` while the chat is open to retract it ([Retraction](#retraction)), or delete it afterward with `seshi sessions rm copilot-cli <id>` (find the ID with `seshi sessions ls`).
- **Cloud delegation:** Tasks handed off to GitHub's cloud agent execute on GitHub and are not captured.

## Claude Code cloud sessions

Claude Code cloud sessions (`claude.ai/code`, `claude --cloud`, and cloud routines) run in ephemeral VMs unreachable by laptop hooks, and VM files are discarded once reclaimed. Seshi supports two capture methods, both requiring the same [cloud environment setup](#in-each-cloud-environment):

- **Organization-wide (server-managed settings):** Enable Seshi's Claude Code plugin once in Claude's server-managed settings ([below](#for-the-whole-organization-server-managed-settings)). Covers all org cloud sessions, including multi-repository sessions and [threads in Claude's projects](#threads-in-claudes-projects), with no repository changes.
- **Per-repository (committed hooks):** Commit Seshi hooks to an individual repository ([below](#for-one-repository-committed-hooks)). Required for [Claude Tag](https://claude.com/docs/claude-tag/overview) sessions, which do not receive server-managed settings (unless you use the [Compliance API sync](claude-compliance.md)).

Both methods can coexist without duplicate uploads. Once a repository's committed hooks sign in on the VM, they handle capture and the plugin's hooks (and any other Seshi instance on the VM) stand down. Until then (or if `allowManagedHooksOnly` blocks repository hooks, or repository sign-in fails), the plugin captures the session.

Neither method fails a cloud session: failing steps write errors to stderr and exit `0`. Because hook output appears only in Claude Code debug logs, use [Check that it works](#check-that-it-works) to verify capture.

### For the whole organization: server-managed settings

An organization Owner adds the following configuration under [**Organization settings > Claude Code > Managed settings**](https://claude.ai/admin-settings/claude-code) ([server-managed settings](https://code.claude.com/docs/en/server-managed-settings)), setting `CLOUD_SESHI_SERVER` to your server URL and `ref` to a reviewed release tag (`vX.Y.Z`) or full commit SHA:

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

Merge these keys into any existing configuration. For Enterprise group configurations, add them to each group and to **Everyone else**. Claude Code registers the `seshi` marketplace (`.claude-plugin/marketplace.json`) at `ref`, installs the plugin at cloud session startup, and exports `env` to every command it executes. No secrets belong in managed settings.

- **`ref`:** Git reference from which the marketplace and plugin are loaded. Full commit SHAs are immutable (requires Claude Code v2.1.324 or later); Seshi release tags are not moved after release. To upgrade, review the new release and update `ref`. Omitting `ref` tracks the repository's default branch, and adding `"autoUpdate": true` beside `source` causes Claude Code to refresh in the background (minutes after a session's first message) and auto-update whenever `version` changes without manual review. A pinned `ref` does not need `autoUpdate`.
- **`env.CLOUD_SESHI_SERVER`:** Server URL for cloud uploads. Without it, the plugin performs no cloud setup.
- **`env.CLOUD_SESHI_VERSION` (optional):** Exact `@dosu/seshi` semver to install (`X.Y.Z` only, with no tag, URL, or alias). Defaults to the release version embedded in `hooks/capture.sh` (so tag `vX.Y.Z` installs `X.Y.Z`, and `main` installs the latest release). npm verifies published registry integrity hashes, and published versions are immutable. Pinning a version older than the plugin's may omit cloud capture features (such as deferring to repository hooks or multi-clone evaluation).

> [!NOTE]
> **Why these variables do not start with `SESHI_`:** Managed settings propagate to developer laptops as well. A `SESHI_SERVER` variable would override laptop settings (and error alongside `[serverless]`), and Seshi rejects unknown `SESHI_*` variables. On laptops, the plugin runs `seshi hook claude-code <event>`, so machines without `seshi` installed report `seshi: not found` on each hook event (install via [Fleet management](fleet.md) or roll out the plugin to a group with `seshi` installed). The cloud setup hook is a no-op outside cloud sessions; on Windows without Git Bash (where Claude Code runs hooks in PowerShell), missing `sh` reports a SessionStart hook error while capture continues normally.

On laptops that already have hooks installed in `~/.claude/settings.json`, both hook sets run (adding one short process per event), but each session is still uploaded only once because hooks only notify the uploader of transcript changes.

**Cloud startup sequence:** On a cloud VM, `SessionStart` launches `seshi hook claude-code SessionStart` and `hooks/capture.sh` simultaneously. `capture.sh` installs the target Seshi version (unless that exact version is already on `PATH`; another version installed by a setup script is replaced, and if it remains earlier on `PATH` sign-in is skipped; if npm is blocked, it signs in whichever `seshi` is present on the VM), signs in with `seshi login --server <server> --proxy-auth`, and runs `seshi hook claude-code SessionStart` if `seshi` was not yet installed for the first hook. Until installation completes, the first hook reports `seshi: not found`. If sign-in fails, nothing is uploaded.

> [!IMPORTANT]
> Claude Code installs managed-settings plugins in the background, so a cloud session can start before the plugin reaches the VM, skipping `SessionStart` and capturing nothing. Add the environment variables in [step 3 below](#in-each-cloud-environment) inside the cloud environment's own variables (not in managed settings `env`) so sessions wait for installation before running `SessionStart`.

### For one repository: committed hooks

For single-repository cloud sessions, commit Seshi's cloud hooks directly to the repository:

```sh
seshi capture install claude-code --cloud --server https://seshi.acme.com   # Run inside the repository
git add .claude && git commit -m "chore: capture Claude Code cloud sessions"
```

This creates `.claude/seshi-cloud.sh` and adds event hooks to `.claude/settings.json` while preserving existing repository hooks. On laptops, the script exits immediately unless `CLAUDE_CODE_REMOTE` is `true`.

In a cloud session, `SessionStart` installs the generating Seshi version into an isolated directory (or uses a matching `seshi` on `PATH` when npm is blocked), signs in with `seshi login --proxy-auth`, and routes every hook event to `hook claude-code`. It uses dedicated per-server state and config folders (`~/.config/seshi-cloud-<host>-<hash>` and `~/.local/state/seshi-cloud-<host>-<hash>`, hashed from the full server URL), isolating uploads from any other Seshi installation on the VM and uploading exclusively to the configured server. Failed sign-in captures nothing. After sign-in, it prepends a `seshi` wrapper to `PATH` via `CLAUDE_ENV_FILE` so `/session-capture off` and `seshi capture status` reach its uploader.

Remove both files with `seshi capture uninstall claude-code --cloud`.

> [!NOTE]
> Scripts generated by older Seshi versions install `seshi` only when none is present on the VM and leave CLI commands pointed at default directories (preventing `/session-capture off` from reaching the cloud uploader). Re-run `seshi capture install claude-code --cloud` and commit the updated script to upgrade.

Per-repository hooks are not loaded in multi-repository sessions on Anthropic-hosted environments or in threads in Claude's projects ([Settings in cloud sessions](https://code.claude.com/docs/en/settings#settings-in-cloud-sessions)). Use the organization-wide plugin for both.

### Sessions with several repositories

A multi-repository cloud session starts in the parent directory containing each clone, which is not itself a git repository. Seshi evaluates every git repository inside that folder (matching multi-folder session behavior): if any repository matches `capture.exclude` or the server's `[capture] exclude`, the entire session is excluded and nothing is uploaded.

If `capture.remotes` is set, multi-repository sessions are not captured because the starting directory is not an organization repository. Because uploads carry no `repo` field, the server's exclusion check cannot run; exclusions are enforced on the VM before upload.

### Threads in Claude's projects

Threads in Claude's projects are cloud sessions captured by the plugin once the project uses a cloud environment configured per [In each cloud environment](#in-each-cloud-environment). Select that environment in the project's settings on claude.ai (threads run in the project's assigned environment, not the last environment used at `claude.ai/code`).

Repository hooks do not load in project threads, so the plugin is the only in-VM capture method. Claude Enterprise organizations can also collect threads via the [Compliance API sync](claude-compliance.md), which filters by product rather than project: omit `claude_projects` from `product_surfaces` only when *every* project with threads uses a plugin-configured environment; otherwise keep `claude_projects` (configured projects will store threads twice; leaving `product_surfaces` empty reads all products).

A thread in a project with no repository runs in `/home/user` and uploads without a repository name.

### In each cloud environment

Never store tokens in repositories or managed settings. Configure each cloud environment in claude.ai/code environment settings (an Owner edits shared environments on the **Cloud environments** admin page):

1. **Network access:** Set to **Limited** with your server host (`seshi.acme.com`) under Allowed domains and **Allow package managers** enabled so `SessionStart` can install Seshi from npm (or set to **Full**).
2. **Network secret:** Add a network secret for your server's host with header `Authorization`, prefix `Bearer`, and a write-scoped Seshi token. The environment proxy injects this header on requests to that host. Sessions never see the token, and `seshi login --proxy-auth` stores no credentials locally (unlike environment variables, which every environment user can read). Because every session in the environment can call the server through the proxy, restrict token scope:
   - **Personal environment:** Create a device token with `seshi tokens create device --owner alice@acme.com --expires 365d`. Uploads attribute to Alice and can read only Alice's sessions.
   - **Shared environment:** Create a write-only service token tied to an `otlp` source. Add the source to your server config and restart:

     ```toml
     [[sources]]
     id = "claude-cloud"
     type = "otlp"
     ```

     Then mint the token:

     ```sh
     seshi tokens create service --service claude-cloud --scope sessions:write --label "Claude cloud environments"
     ```

     Sessions belong to `svc:claude-cloud` using that source's `visibility` and `filter`, and can read only sessions uploaded under `svc:claude-cloud` (create a separate source and token per shared environment to isolate them).

   > [!CAUTION]
   > Never place a service token created *without* `--scope sessions:write` into a cloud environment: an unscoped service token can read every session in your organization.

3. **Environment variables (plugin only):** Add these two variables so each session waits for plugin installation before starting its first turn and runs `SessionStart`:

   ```sh
   CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1
   CLAUDE_CODE_SYNC_PLUGIN_INSTALL_TIMEOUT_MS=60000
   ```

   The timeout bounds marketplace registration; if exceeded after one minute, the session proceeds without the plugin and is not captured. Committed repository hooks do not need these variables because Claude Code loads repository settings synchronously at startup.

> [!NOTE]
> Network secrets are available only in Anthropic-hosted cloud environments. Neither capture method can authenticate from [self-hosted environments](https://code.claude.com/docs/en/self-hosted-environments).

### Check that it works

Start a cloud session in the configured environment (or a project thread) and send Claude this prompt:

```text
Check that seshi captures this session. Run this and show me the raw output:
claude --version; env | grep -E 'SYNC_PLUGIN|CLOUD_SESHI'; cat ~/.local/state/seshi/cloud-setup.log; seshi capture status
```

A working setup outputs:

- `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1`, `CLAUDE_CODE_SYNC_PLUGIN_INSTALL_TIMEOUT_MS=60000`, and `CLOUD_SESHI_SERVER=<your server>` (plugin only; committed hooks set none of these).
- `signed in to <your server> with seshi X.Y.Z` from `cloud-setup.log` (the per-repository script logs to stderr only).
- `Session Capture: capturing` with `uploads go to:` showing your server URL.

Two lines look alarming but are normal in cloud sessions: `claude-code not installed` (because hooks come from the plugin or repository rather than `~/.claude/settings.json`) and `uploader: not running · 0 queued` (the uploader starts after the first turn completes).

**Troubleshooting missing output** (for committed hooks, check `seshi capture status` alone):

- **Missing `SYNC_PLUGIN` variables:** Step 3 is missing from the environment, or the session is running in a different environment (threads use their project's assigned environment).
- **Missing `CLOUD_SESHI_SERVER`:** Managed settings are missing the variable or do not apply to this user (for Enterprise groups, configure each group).
- **Missing `cloud-setup.log`:** Setup is still running or never ran. The first turn does not block on installation, which can take up to three minutes (the hook timeout). Re-run the prompt after three minutes; if the log is still absent, setup failed or timed out. Subsequent messages will not re-trigger `SessionStart`. Verify the environment variables above and start a new session.
- **`could not sign in` in `cloud-setup.log`:** The server host is missing from Allowed domains, or the network secret is missing or invalid.

Send one more message so a turn completes, then run `seshi capture status` again. The session should appear under `recent sessions:` as `claude-code:<id>` (not listed before the first turn ends because `SessionStart` records nothing). Finally, verify from an admin machine with `seshi sessions ls --all --owner <token-owner>` (`alice@acme.com` or `svc:claude-cloud`) to confirm `claude-code/<id>` is stored.

## Cursor Cloud agents

Seshi does not capture Cursor Cloud agents through hooks because cloud VMs write no local transcript file and committed hooks would require installing Seshi and managing secrets in every repository. Instead, configure a [Cursor Cloud source](cursor-cloud.md) so the server polls Cursor's Cloud Agents API directly with no repository or VM modifications.

Earlier Seshi versions supported committed cloud-agent hooks (`seshi capture install cursor --project`). If a repository contains them, remove `.cursor/seshi-cloud.sh`, its two steps in `.cursor/environment.json`, and the `seshi hook cursor ... --cloud` entries in `.cursor/hooks.json`. Off a cloud VM these hooks exit harmlessly (and current Seshi ignores `--cloud`). On a cloud VM they continue uploading under `cursor-cloud` via the older binary. Revoke the token immediately with `seshi tokens revoke --owner cursor-cloud`, then delete the files.

## Tool results in Grok Build

Grok Build's transcript records each tool call without its return value. To capture tool results, Seshi installs three additional hooks that run on every tool call:

| Hook | Captured data |
| --- | --- |
| `postToolUse` | Tool output: shell command output (`tool_output.output`; non-zero exit code marks an error), MCP tool text, or Grok Build's raw JSON for other tools (`{"file_path":...,"success":true}` for edits, `{"pattern":...,"success":true}` for Grep/Glob without match content, and subagent ID/status for Task) |
| `postToolUseFailure` | Error message for failed calls (non-zero command exit, file not found), recorded as an error |
| `beforeReadFile` | Contents of files read by the agent (since Read's `postToolUse` returns only `{"file_path":...,"content_length":...}`), up to Grok Build's 100,000-character limit. Prints nothing so it never blocks a read |

### Overhead and local storage

- **Execution cost:** Each tool call invokes `seshi hook cursor <event>` once (twice for file reads), evaluates capture rules, and writes a single file capped at 32,000 characters without network calls or starting the uploader. Measured on an Apple Silicon Mac using the compiled binary: 16 ms for a short result and 31 ms for a 1.4 MB result (`seshi --version` alone takes 20 ms). Grok Build waits for the hook before continuing.
- **Storage and cleanup:**
  - Results are written to `kept/cursor/<conversation>/results/` (readable only by your user) exclusively for captured sessions. Disabled (`/session-capture off`), paused, or excluded sessions store nothing.
  - Disabling a session or matching a new exclusion rule deletes kept results on the next tool call or sweep.
  - Commands and MCP arguments are stored only as digests for matching, and results are removed once merged into the upload file.
  - Results exceeding 32,000 characters keep their head and tail separated by `[… N characters cut by seshi …]` (the normalizer keeps the rest whole, up to `limits.max_tool_chars`, across all agents).
  - Conversations absent from `state.json` (such as Task subagents with separate conversation IDs) are deleted one day after their last result.

### Composition, matching, and limitations

Before uploading a Grok Build session, the uploader updates `kept/cursor/<conversation>/transcript.jsonl` and uploads it instead of the raw transcript. It preserves complete transcript lines, adds `tool_use_id` to answered tool calls, and appends one `{"role":"user","message":{"content":[{"type":"tool_result",...}]}}` line per result in Grok Build's native format (so the normalizer, redaction, and `seshi normalize` handle them directly). Upload offsets track this composed file; sessions uploaded prior to tool-result capture resume without a resend because initial bytes match the raw transcript up to the first result.

- **Matching calls to results:**
  - Grok Build transcript calls have no IDs, and hook tool names or inputs often differ from transcript entries (`StrReplace` fires Read and Write under one ID; MCP calls appear as `MCP:<tool>` in hooks vs. `CallDynamicTool` with `toolName` in transcripts; `Glob` appears as `Grep` with an empty pattern).
  - Hooks for a single call share a `tool_use_id`. Each call claims the first matching result in arrival order by tool type and command, path, pattern, or MCP arguments when both sides provide them (relative model paths match absolute hook paths).
  - Because Grok Build runs hooks before writing the transcript line, parallel tool calls on a single line match regardless of completion order.
- **Unmatched calls and late results:** Calls with no result (tools without hooks such as `GetDynamicTools`, or failed hooks) upload without one. Unclaimed results are discarded once a later result is claimed or after one minute. Late results arriving after their call was uploaded (for example, a timed-out hook) are discarded so stored server prefixes never mutate.
- **Re-uploads and transcript rewrites:** Composition is append-only, so resends (`seshi capture resend`) include each result exactly once. If Grok Build rewrites the transcript prefix, Seshi recomposes from the beginning using only unclaimed results. Unchanged sessions skip recomposition.
- **Redaction:** Composed lines go through standard pre-upload and server-side redaction; secrets in results are redacted, and calls reading sensitive files or running secret commands keep their call while withholding their result via the matched call ID.
- **Not captured:** Grep and Glob match results (not provided by hooks), Grok Build subagent transcripts and results, and tools that emit no hooks.
- **Oversized file reads:** When Grok Build refuses a Read as too large, hooks still report success with the first 100,000 characters while the model receives an error; Seshi retains that text.

> [!NOTE]
> **Why Seshi does not read `state.vscdb`:** Grok Build's local database (`~/Library/Application Support/Cursor/User/globalStorage/state.vscdb` on macOS) stores `toolFormerData.result` in `bubbleId:<conversation>:<bubble>` rows for IDE conversations only (not CLI or cloud). It contains shell and MCP results (JSON inside JSON strings), but only `{"totalLinesInFile":N}` for file reads; reading with `immutable=1` misses write-ahead log entries while `mode=ro` reads live data. Because it cannot recover file reads, CLI sessions, or cloud sessions, Seshi does not read it.

## Token usage in Grok Build

Grok Build's transcript records no tokens, but its `stop` hook reports what each generation (one prompt's turn) used: `input_tokens` (which includes the cache reads and writes), `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, and the `model`. Seshi's `stop` hook keeps those counts beside the session in `kept/cursor/<conversation>/results/`, with the transcript's size when the hook ran, and only for captured sessions.

When the uploader composes the session's upload file ([Composition, matching, and limitations](#composition-matching-and-limitations)), it adds one `{"type":"seshi_cursor_usage",...}` line right after the lines the transcript held when `stop` ran, so the usage goes up with its turn. The normalizer makes each such line one LLM call, named by every assistant and reasoning record of its turn; generations of one turn are added up. A model name ending in an effort (`claude-opus-5-5-medium`) is stored as the model the price table names (`claude-opus-5-5`) with the effort as its `reasoning_effort` parameter, so the call is priced. `auto` and other names the table lacks are kept as given and left unpriced.

- **Not captured:** non-interactive Grok Build CLI runs (`agent -p`), which fire no `stop` hook; subagent tokens, which the parent's `stop` does not count; versions of Grok Build whose `stop` sends no token counts. Those sessions upload without LLM calls, as before.
- **Redaction:** usage lines hold only counts, the generation ID, and the model, and are kept whole by `redact_tool_calls`.
- **Chunks:** a turn uploaded before its `stop` hook ran (an upload mid-turn) gets its usage in the next chunk, where only the turn's records in that chunk name the call; if none are there, the call is dropped.

## What is captured

A single decision function evaluates every session consistently across hooks, background sweeps, the status line, and `seshi upload`:

1. **Shared rules (deny-only, always take precedence):**
   - The organization's exclude list (`[capture] exclude` on the server, downloaded by the uploader; see [below](#the-orgs-exclude-list-on-a-laptop)) combined with local `capture.exclude`.
   - Managed CLI configuration's `capture.remotes` (allowlist of matching git remotes).
   - A repository's committed `.seshi/config.toml` setting `capture = false`.

   Shared rules are evaluated across *every* directory a session touched:
   - **Directory coverage:** Checks both directories reported by hooks and directories recorded in transcripts (such as each Codex turn) before sending additional data (folder rules evaluate against the last directory). Subagents inherit their parent's (and ancestors') directories; Seshi reads the parent log if no local state exists.
   - **Exclusion behavior:** A session that worked in an excluded repository (such as a nested repo or `--add-dir`) is not uploaded, and an active session stops uploading as soon as it enters an excluded repository. Previously uploaded content stays stored (rule changes do not retract).
   - **Permanent `excluded` state:** Any session stopped by an exclude entry is permanently marked `excluded` in `state.json` and is not automatically uploaded even if its remote or the exclude list later changes. Run `seshi capture resend --session <id>` to re-evaluate and send it once no entry matches.
2. **Active pause (`seshi capture pause 2h`, or until `seshi capture resume`):**
   Freezes all running or seen sessions at their current byte offset. They keep what was already uploaded and never upload again, not even after the pause expires or `resume` runs. Sessions started during a pause are never captured, even if first seen afterward. Nothing is retracted. New sessions started after the pause ends or after `resume` capture normally. To unfreeze and upload a paused session completely (including turns written during the pause), run `seshi capture on --session <id>`. (Sessions explicitly turned on during a pause are not stopped by that pause.)
3. **Personal rules (most specific wins):**
   Session-level toggle → longest matching folder rule (`[[capture.paths]]`) → global `capture.enabled` (enabled by default once capture is installed).

Captured sessions running in a location listed in `capture.redact_tool_calls` are uploaded with tool calls redacted ([Tool calls redacted](#tool-calls-redacted)).

A session can be manually enabled inside a personally disabled folder, but never inside a team-excluded repository. Sessions with an unknown working directory are not captured because repository rules cannot be checked. For example, Grok Build transcripts omit working directories (so sweeps only capture conversations seen by a hook), and default Antigravity app chats with no project have no directory and are not captured. See [CLI configuration](config.md#the-clis-config).

**Held sessions:** If a session's folder no longer reads as the repository Seshi saw it in (for example, a worktree removed before upload, or another checkout at the same path), the rest of the session is held until the folder is that repository again; `seshi capture status` lists sessions held with turns not yet uploaded, and the uploader logs each once a run. Recreating the worktree from the same checkout resumes it; a fresh clone at that path does not. `seshi capture resend --session [<id>] --release` accepts where its folders are now: Seshi records them as they read now for the session and the rest of its conversation (parents and subagents), names the other sessions this releases, and the current rules decide whether each is captured there. A folder that is no longer in any repository loses its record instead, so a repository created there later does not hold it again. A held session the exclude list kept out stays held, and so do its subagents, even when another session of its conversation is released: neither `--release` nor a plain `resend --session` takes its exclusion back until its folders, its parents' included, are those repositories again. So does a session a repository's own `capture = false` kept out in a folder that no longer reads as that repository, or one a `[[capture.paths]]` rule kept out through a worktree's checkout or a link while that rule stands, unless it was captured since: `--release` leaves it held, by name too. For these, and for a subagent held through one, `seshi capture status` says why instead of pointing to `--release`. A plain `resend --session` does not release a held session, and new sessions are captured as usual.

Seshi identifies a repository by its path, its git folder's inode, and the inode and creation time of the `description` file git writes there once (its modification time where the system reports no creation times), not by its device number, which Docker overlays, recreated devcontainers, network mounts, and WSL drives can change. A git folder without that file goes by its own creation time, which is reliable only where the filesystem and system keep creation times.

```sh
seshi capture off --session         # Turn off this session (from inside the agent: /session-capture)
seshi capture off --session <id> --agent codex
seshi capture off --path ~/clients/acme
seshi capture off                   # Turn off capture globally for this user
seshi capture pause 2h              # Freeze active sessions and skip new sessions for 2 hours
seshi capture on --session <id>     # Unfreeze and upload a paused session in full
seshi capture status                # Show active rules and why they apply here
```

**Pause vs. turn off:** Turning a session off retracts its stored copy from the server; pausing keeps what is already uploaded and prevents further uploads. `state.json` records a `frozen` offset for each paused session, capping every subsequent send, including a full resend triggered by a `409`, a moved transcript, or a `replace`.

In Claude Code, `/session-capture off`, `/session-capture on`, and `/session-capture status` operate on the current session using `SESHI_SESSION_ID` (exported by `SessionStart`). Outside Claude Code, `--session` without an ID targets the single session seen in the current directory in the past 24 hours; if multiple sessions ran there, Seshi lists them and prompts you to specify `--session <id>` (subagents are excluded because their parent's toggle governs them).

### Sharing a session

When your server defaults new sessions to private (`default_visibility = "owner"`, or when a token or repository configures `visibility = "owner"`), share or unshare individual sessions from the machine that uploaded them:

```sh
seshi share                         # Share this session (inside an agent: /session-capture share)
seshi unshare                       # Make it owner-only again
seshi share --session <id> --agent codex
seshi share claude-code <id>        # Share any of your sessions by stored name (or claude-code/<id>)
```

Without a session ID, `share` resolves the session identically to `capture off --session`, applying to the stored ID (including `<id>~<n>` after toggling off and on) and its subagent sessions. It uses the uploader's existing device token without requiring additional login, and the token still cannot read session traces (`share` returns only metadata).

If a session has not uploaded yet (before its first turn finishes) or capture is off, `share` returns an error (including for explicitly named IDs). `--session` accepts either a raw ID or the `claude-code/<id>` format printed by `sessions ls`. Internally, `share` runs `seshi sessions visibility <format> <id> org|owner` (admins can share any user's session with `--owner <id>`).

Inside any live-captured agent, `/session-capture share` and `/session-capture unshare` (`$session-capture ...` in Codex) toggle visibility for the active session:
- **Claude Code:** The skill runs `seshi share --session`.
- **Codex and Grok Build:** Typed as a standalone message, the prompt hook runs before the model sees it and outside the agent sandbox (Codex's sandbox blocks network access by default). Codex grants its prompt hook a 20-second timeout; if you have an older 5-second install, re-run `seshi capture install codex`.
- **pi and OpenCode:** Handled directly by Seshi's extension and plugins ([The status line](#the-status-line)).

Output displays `Session Capture ✓ · shared this session: visibility is org, so every member may read it` (using `✓` rather than `◉` because visibility does not indicate capture status), or an unmarked message explaining why sharing failed or which subagent sessions could not be updated.

### Tool calls redacted

For repositories or folders whose code should not be stored while still capturing engineering workflow, list the location in the server's `[capture] redact_tool_calls` ([Tool-call redaction list](config.md#the-orgs-tool-call-redaction-list-capture-redact_tool_calls)) instead of the exclude list. The uploader downloads this list alongside the exclude list (`GET /v1/capture/rules`, cached in `capture-rules.json`; see [below](#the-orgs-exclude-list-on-a-laptop)) and merges it additively with local `capture.redact_tool_calls`.

Sessions in listed locations have every tool call's input and output strings replaced with `[redacted:tool-call]` locally on the laptop, before other redaction passes and before any bytes are transmitted:

| Session component | Uploaded behavior |
| --- | --- |
| User prompts | Uploaded as written, then redacted normally |
| Agent replies and reasoning | Uploaded as written, then redacted normally |
| Tool call name, ID, and order | Preserved |
| Call failure indicators (`is_error`, `isError`, status) | Preserved |
| Tool call input | Keys, numbers, and booleans preserved; every string replaced |
| Tool call result (including duplicates such as Claude Code `toolUseResult` and Grok Build hook results) | Every string replaced; unstructured outputs replaced completely (including keys and numbers) |
| User-run command output (Claude Code `!`, Codex `<user_shell_command>`, pi `bashExecution`; command itself kept), background task output (`<task-notification>`), injected tool/plugin text (skill bodies, OpenCode synthetic parts, pi extension messages, the grok CLI's notes and the rest of a prompt's text block after the first `<system-reminder>`, since tool output can quote a closing tag), the contents of files attached to a prompt (the grok CLI; the file's name is kept) | Replaced |
| Compaction summaries (Claude Code, Codex, pi) | Replaced |
| Subagent sessions (Claude Code, Codex) | Not uploaded (their parent tool call retains its name, ID, and failure state) |
| Unrecognized record types or fields | Replaced (fail-closed) |

Each supported agent (Claude Code, Codex, Grok Build, the grok CLI, Devin CLI, Factory Droid, OpenCode, pi) has a format-specific redaction pass with no generic fallback. Unrecognized structures are blanked rather than passed through so format updates never leak tool output. Agents without a dedicated pass upload nothing from listed locations (`seshi capture status` reports `tool_calls_not_redactable`).

> [!WARNING]
> Tool-call redaction does not prevent an agent from quoting tool results in its own replies (such as a row count, stack trace, or described diff) or a user from pasting code into prompts. Standard redaction patterns still scan that text. The rule applies at upload time only: previously uploaded sessions or chunks are unaffected.

Because replacing strings alters line lengths, the uploader tracks raw local file offsets separately from server redacted-byte offsets (just like standard pre-redaction); full resends (`seshi capture resend`, `replace`) reproduce identical redacted bytes. `seshi capture status` displays the matching rule and source (e.g., `tool calls: redacted, the org redacts tool calls in acme/research (https://seshi.acme.dev's [capture] redact_tool_calls)` or `(capture.redact_tool_calls)`; in `--json`, `redact_tool_calls` contains the reason and `redacted` is `{ entry, from: "server" | "config", server? }`).

**Server backstop:** The server also applies `[capture] redact_tool_calls` to server-side sources (such as Cursor Cloud; see [Cursor Cloud tool-call redaction](cursor-cloud.md#the-orgs-tool-call-redaction-list)) and as a backstop to any upload whose `repo` matches (for laptops running an older Seshi version or stale rule cache). On normalized records, the server blanks tool arguments and results, inline command/background-task outputs, the grok CLI's notes (and, as it sees a prompt's blocks joined, the rest of the prompt after the first note), and all text in subagent sessions (typically leaving too little to store). Sensitive-file and secret-command checks evaluate arguments *before* blanking so withheld calls still record `[redacted:sensitive-file]` or `[redacted:secret-output]`. Structures identifiable only in raw logs (such as compaction summaries) cannot be distinguished post-normalization and pass through from older laptops unchanged.

### Content an agent or a plugin adds

Agents and plugins frequently inject text into user turns that the user did not type (such as file contents for `@` mentions, repository rules, or memory digests). Because the model receives this context, Seshi stores it tagged with `synthetic: true` on the user record so readers can distinguish it from human input (OpenCode marks these parts `synthetic`; pi records extension context as `custom_message` entries).

Integrators that inject content they do not want captured can set `session_capture.omit = true` in the agent's metadata (OpenCode part `metadata`, or pi `custom_message` `details`). For example, in OpenCode:

```json
{ "type": "text", "synthetic": true, "text": "…", "metadata": { "session_capture": { "omit": true } } }
```

Seshi drops the text before redaction, so it reaches neither the server nor the store, and replaces it with an empty user record carrying `omitted: 1`. This works identically across live capture, `seshi upload`, `seshi normalize`, S3 sources, server mode, and serverless mode.

- **Strict validation:** Applies only when the value is boolean `true` and only on user-side input or injected context. It is ignored on model output and tool results so models cannot hide their own responses and tool outputs are never lost.
- **Agent support:** Claude Code, Codex, and Grok Build do not attach part-level metadata, so this flag does not apply to them. See [Formats](formats.md#content-an-agent-or-a-plugin-adds) for per-format details.
- **Previously stored sessions:** Sessions captured before Seshi supported this flag retain the injected text until resent. Format updates mark them stale so the uploader resends them within 24 hours (run `seshi capture resend` to update immediately).

## The status line

```
Session Capture ◉
Session Capture ◉ · 3 queued
Session Capture ◉ · sign in
Session Capture ◉ · upload failing
Session Capture ◉ · needs review key
Session Capture ⏸
```

`◉` indicates the session is being captured; `⏸` indicates it is not (turned off, frozen by a pause, paused, or excluded). Up to two actionable issues follow the `·` separator. The status line reads only local files and makes no network requests.

A normal turn shows just `Session Capture ◉`. The status line (including `seshi statusline --json`) shows `3 queued` only once a hook entry has waited five minutes or the uploader has had work left over for five minutes straight, including retries. The number is the full count of hook entries waiting for pickup plus sessions still waiting to upload or retract, not the number of open sessions. `seshi capture status` shows that count right away. Other problems, like `sign in` and `upload failing`, appear as soon as they are reported.

**Behavior by agent:**

- **Claude Code and Grok Build CLI:** Render the status line natively (Grok Build CLI invokes it with `--agent cursor`).
- **Codex:** Codex's status line accepts only built-in items, so `SessionStart` displays a one-time notice when a session starts or resumes (`Session Capture ◉ · this session is uploaded to your team's session store as you work; $session-capture off stops it`, or `Session Capture ⏸ · <why not>`). Codex prompts you to trust a new hook on first run. Because Codex's sandbox blocks writes to Seshi's state folder (and network access by default), typing `$session-capture [off|on|status|share|unshare]` as a standalone message is handled by `UserPromptSubmit` outside the sandbox before the model sees it, displaying the result as a notice.
- **Grok Build editor:** Lacks a native status line and displays hook output only when a prompt is intercepted. Typing `/session-capture [off|on|status|share|unshare]` alone triggers `beforeSubmitPrompt`, which cancels the prompt so the model never runs and displays the response in place; all other prompts pass through.
- **Other agents:** The skill executes `seshi capture off|on` (requesting sandbox escape when needed). In all agents, both the skill and `seshi capture status` report detailed rule decisions, queue state, and recent errors.
- **pi:** Seshi's extension renders `seshi statusline --agent pi` in pi's footer, or `--agent omp` in Oh My Pi's (refreshed at session start and after each agent run) and registers `/session-capture off|on|status|share|unshare` as a native pi command (displays a notification and bypasses the model; unrecognized arguments make no changes and report an error).
- **OpenCode (1.x and 2.x):** Displays the startup notice as a toast, and passes its own session ID directly (ignoring any inherited `SESHI_SESSION_ID`, as pi also does):
  - **Status indicator:** On 1.x, the TUI plugin renders `seshi statusline --agent opencode` (up to the first `·`) on the right side of the prompt (`◉`, or `⏸` in the theme's warning color), refreshing on view focus and after each turn. OpenCode 2.x places the same status in the prompt footer.
  - **TUI slash command:** Submitting `/session-capture [off|on|status|share|unshare]` in the 1.x TUI clears the prompt, shows a toast, and sends nothing to the model. OpenCode 2.x handles `/session-capture` identically as a native slash command with toasts.
  - **Fallback command routing:** Other arguments, and invocations without the TUI plugin (`opencode run --command session-capture`, the web UI, or the home screen before a session exists), route to the command file. In both 1.x and 2.x, Seshi's server plugin executes the command first and replaces the prompt with the result plus a request for a one-line acknowledgement so the model's reply is minimal.
  - **Paused 1.x sessions:** Once Seshi reports that a 1.x session is not captured (at start or via `/session-capture`), the server plugin stops reading turns until the status line reports capture is active again (`/session-capture on` or `seshi capture on --session`).
- **Claude desktop app (Code tab):** Displays a clickable status chip in the prompt footer (plus `/session-capture [on|off|status]`). Clicking it toggles capture, or signs you in while it says `sign in`. Requires installing the Claude Code plugin (`/plugin install seshi --marketplace dosu-ai/seshi`), not just `seshi capture install`; see [The desktop chip](../integrations/claude-code/plugin/README.md#the-desktop-chip).

### The Grok Build status bar

Grok Build editor windows have no built-in status line. Install the **seshi Session Capture** extension (`dosu.seshi-cursor`; [source](../integrations/cursor/extension/)) by downloading the `.vsix` attached to each Seshi release and selecting **Install from VSIX…** in Grok Build's Extensions view (not yet published on Open VSX). It displays capture status in the status bar (colored when action is needed); clicking toggles capture for the open chat or explains the governing team rule.

- **Active chat detection:** Because Grok Build exposes no public API for the focused chat, the extension calls an undocumented command (`composer.getOrderedSelectedComposerIds`) and matches it against active chat tabs in order. If unavailable (a brand-new tab before ID assignment, or after a Grok Build change), it falls back to the last chat you sent a message in (recorded per folder under `recent/` by `beforeSubmitPrompt`), and clicking prompts you to select a chat. Disabling **seshi.useCursorInternals** uses the fallback exclusively.
- **Commands executed:** Runs `seshi statusline --agent cursor --json --folder <workspace folder>...` with `--session <focused chat>` and `--selected <open chats>`, and `seshi capture off|on --session <id> --agent cursor`. Never reads Seshi's state files directly. Resolves the binary from **seshi.command**, then the command in `~/.cursor/hooks.json`, then `seshi` on `PATH`.
- **Refresh schedule:** Updates on state, recorded-prompt, or CLI config changes; on tab or window focus changes; every 2 seconds for open chats while focused; and every 30 seconds as a fallback.
- **Supported surfaces:** Editor windows only. The Agents Window does not render extension status bar items, and Grok Build CLI uses its own status line (above). `/session-capture` works in all surfaces.

## The uploader

Hooks append a small metadata file per event to `spool/` and exit `0` silently within a few milliseconds (Grok Build's tool-result hooks write to `kept/` instead and do not start the uploader; see [Tool results in Grok Build](#tool-results-in-grok-build)).

- **Daemon lifecycle:** One `seshi daemon` process runs per machine. Hooks start it on demand, and it exits after 5 minutes of inactivity. When uploads or retractions are waiting to retry (server outage or offline), it remains active and retries for up to 30 minutes after the last successful upload or retraction before exiting with offsets preserved until the next hook or `--service` restarts it.
- **Live config reload:** When `seshi login`, `seshi logout`, `seshi init`, or `seshi capture install` modifies the CLI config, logins, or credentials file, the running uploader reloads within a few seconds so queued sessions flush to the new target without a restart. The daemon's own token renewals do not trigger reloads, and unreadable configs (syntax errors or partial writes) leave existing settings active while logging the reason.
- **Incremental uploads:** Sends the entire transcript until the server stores a trace (short sessions skipped by the session filter remain local and re-send whole once they grow; sessions whose first upload was dropped by model review leave a server stub, so later turns upload as chunks without re-sending dropped text). Once a trace exists, only new complete lines upload as chunks at the server's offset; chunks bypass the session filter so agent-only tails are never dropped.
- **Git and agent metadata:** Each upload includes metadata read directly from `.git` without spawning `git`: remote URL (`origin` or first remote, lowercased with credentials stripped, e.g., `github.com/acme/app`), `HEAD` commit at hook time (or upload time for swept sessions), repo-relative directory (never absolute paths), repository directory name as `project`, branch, and Seshi version/platform. For Grok Build (whose transcripts omit version and model), hooks record `cursor_version` and `model` from hook payloads.
- **Background sweep:** Every 15 minutes, sweeps agent transcript folders for sessions missed by hooks, never reaching earlier than when capture was installed.
- **Credentials:** Uploads authenticate with credentials stored by `seshi login` (device token for IdP, or org key plus username). In serverless mode, the uploader executes the pipeline locally and writes to the bucket using the key stored by `seshi init --serverless` ([Uploads that wait](#uploads-that-wait)).

### Server response handling

| HTTP response | Uploader action |
| --- | --- |
| `409 offset_mismatch` | Resends from the offset returned by the server (full log if `0`) |
| `409 conflict` | Resends the full session with `replace` (triggered when rules or normalizers change) |
| `403 excluded` | Permanently marks the session `excluded` (org exclude list) and stops uploading; run `seshi capture resend --session <id>` after the list changes |
| Other `403` or `422` | Pauses this session until its transcript changes |
| All other errors | Retries with exponential backoff |

### Stale session rebuilds

Because the server never stores raw transcripts, format-normalizer improvements cannot rebuild already-stored sessions server-side; instead, the originating laptop resends them. At most once per hour, the uploader queries `GET /v1/sessions/stale` for your sessions built by an older normalizer version and resends each locally available transcript whole with `rebuild`, causing the server to re-normalize, re-review, and replace the stored trace.

To avoid thundering herds after a normalizer release, each stale session waits a random delay up to 24 hours, and each uploader pass sends at most two rebuilds while normal live turns continue uninterrupted (`seshi capture resend` bypasses this delay). Each session is rebuilt at most once per normalizer version, even if the server continues listing it (for example, if model review dropped the rebuild). Disabled sessions and sessions whose local transcripts were deleted are skipped.

### The org's exclude list on a laptop

The organization's exclude list is configured on the server (`[capture] exclude`, see [Organization exclude list](config.md#the-orgs-exclude-list-capture-exclude)). Before uploading, the uploader fetches `GET /v1/capture/rules` and saves the result with its `ETag` in `capture-rules.json`, polling every 5 minutes (`304` when unchanged). Hooks, the status line, and `seshi capture status` read only this local file.

The effective list combines server entries followed by local `capture.exclude`: a local config can add exclusions, but never override org entries. `capture-rules.json` stores paths pre-resolved for this machine (`~` expanded, symlinks resolved) so hooks avoid re-parsing. `seshi capture status` reports the deciding rule and source (`the org excludes acme/payroll (https://seshi.acme.dev's [capture] exclude)` or `(capture.exclude)`; in `--json`, `excluded: { entry, from: "server" | "config", server? }`, state `not sent`). The same response carries `[capture] redact_tool_calls` ([Tool calls redacted](#tool-calls-redacted)); older servers omit it.

- **Before the first fetch:** The uploader transmits nothing to a server until it successfully fetches that server's capture rules, retrying with backoff while displaying `upload failing` in the status line. Switching servers via `seshi login` requires fetching the new server's rules first while hooks continue applying the prior copy.
- **Fetch or disk errors:** If a subsequent refresh fails, the cached copy stays in effect. If `capture-rules.json` cannot be written (full disk or permission error), uploads pause and the uploader logs the error.
- **Older servers (`404`):** Servers predating `/v1/capture/rules` return `404`; Seshi falls back to local `capture.exclude` and re-checks every 5 minutes to pick up rules after a server upgrade.
- **Rule updates:** Newly excluded locations stop uploading on the next fetch (previously uploaded chunks stay stored). Removing an entry does not automatically upload previously `excluded` sessions, matching [Cursor Cloud exclude behavior](cursor-cloud.md#the-orgs-exclude-list). Use `seshi capture resend --session <id>` to upload an individual session by name (`resend --all` skips excluded sessions).

In serverless mode, `[capture] exclude` is read from the bucket's shared settings and local `serverless.config` whenever the bucket is opened, and cached locally in the same way.

### Labels

A session's [labels](config.md#labels) are resolved once when Seshi first sees the session and persisted in `state.json`, so every subsequent upload sends identical labels even if the session changes directories or environment variables change:

- **Hook-captured sessions:** Resolved inside the first hook that sees the session, using the agent's environment for `{ env = "NAME" }` (the background daemon runs in its own environment and does not have agent variables). Subsequent hooks do not re-resolve labels.
- **Swept sessions:** Sessions discovered only by the sweep (or first seen before labels existed) are resolved by the uploader using its own environment and the transcript's directory. If a hook observes the session before its first upload, hook-resolved labels replace the swept ones.
- **Manual uploads (`seshi upload`):** Resolved from `seshi upload`'s environment and the transcript's directory; sessions already tracked in `state.json` retain their existing labels.

The server retains labels from the first upload that provides them. Subsequent uploads (even from another machine) do not overwrite them, though a `replace` can ([Server labels](server.md#labels)). Labels violating size or count limits are omitted without failing hooks; check `capture.log` ([Files](#files)) or `seshi doctor` for details.

### Uploads that wait

Certain conditions pause all uploads until resolved. Sessions remain safely queued in the spool with offsets preserved, and upload automatically once cleared. The status line displays the status keyword after `·`, and `seshi capture status`, `seshi upload`, and `seshi doctor` print remediation steps:

| Status keyword | Cause | Resolution |
| --- | --- | --- |
| `sign in` | Missing or rejected server credentials | Run `seshi login --server <url>`, or click the chip in the Claude desktop app. Uploads resume as soon as you are signed in |
| `needs review key` | Serverless mode: `review.required = true`, and no API key is configured for a policy's provider. Nothing uploads unreviewed | Run `seshi review key set <provider>`, or export the policy's environment variable (e.g., `ANTHROPIC_API_KEY`) where the uploader runs (note: `--service` uploaders do not inherit shell variables), then run `seshi doctor` |
| `needs update` | Serverless mode: bucket requires a newer Seshi version (`seshi admin layout --min-version`) | Upgrade Seshi ([Installation](install.md)) |
| `bad shared settings` | Serverless mode: shared settings in `config/` fail validation and no prior valid cached copy exists (uploading would bypass team redaction and review) | Run `seshi doctor` to see the error. Have an admin fix `config/` (`seshi admin config pull`, edit, `push`), upgrade Seshi, or fix local `serverless.config`; re-validation runs automatically after each change |
| `bucket refused` | Serverless mode: bucket key cannot write this owner's folder or read `config/`, bucket denied a write during upload (rotated/expired key or clock skew), missing layout marker, or failed storage test | Run `seshi doctor` to identify the failure. Verify key permissions and confirm `serverless.owner` matches the permitted folder (`seshi whoami`); run `seshi init --serverless` if no marker exists; ensure the store supports conditional writes ([Credentials](serverless.md#credentials)) |

`seshi upload` exits with code `3` for `needs review key`, `needs update`, and `bad shared settings`, and exits with code `5` for `sign in` and `bucket refused`. In serverless mode, a bucket write refusal on any single session pauses all uploads (`bucket refused`) because it reflects a key-level issue; against a server, a single-session `403` pauses only that session until its transcript changes.

### Redacting before upload

No matched secret leaves your laptop. Before sending each chunk, the uploader runs the tool-call redaction pass if the location is listed in `capture.redact_tool_calls` ([Tool calls redacted](#tool-calls-redacted)), then runs the built-in pack and your server's custom rule packs ([Redaction](redaction.md)): secrets become `[redacted:<rule>]`, and calls reading sensitive files (`.env`, private keys) or running secret commands keep the call while withholding the result, even across chunk boundaries. The server re-redacts everything regardless and never trusts client-side redaction alone.

The uploader fetches `GET /v1/redaction/rules` once per daemon run into `redaction-rules.json` using `ETag` (`304` when unchanged). Servers without the rules endpoint fall back to the built-in pack. If a fetch fails, cached rules are used; if no cached rules exist, uploads pause and retry until rules are fetched. Because redaction changes byte lengths, the uploader tracks local raw file offsets independently from server redacted-byte offsets. After server rules change, a full upload of an existing session may return `409 conflict` and automatically re-send with `replace`.

In serverless mode, redaction runs in-process using the bucket's shared settings and local packs without making an HTTP fetch.

## Retraction

Turning capture off for a session stops future uploads and deletes its stored copy. Each captured session generates a local random secret whose hash is uploaded with the session; turning the session off sends the secret so the server replaces the session with a `retracted` tombstone.

- **Queued retractions and re-enabling:** If the uploader is not running, the retraction queues in the spool. Re-enabling capture starts a fresh upload from the beginning under a new session ID (`<id>~1`), even while the retraction is still queued (a queued retraction is never canceled in case it already reached the server with a lost response).
- **Subagents:** Claude Code subagents (`agent-<id>`) follow their parent: disabling the parent retracts uploaded subagent sessions and blocks future ones unless a subagent was toggled individually. Devin's embedded subagent conversations always follow their parent.
- **Lost state and server restrictions:** If `state.json` is lost, the retraction secret is unrecoverable; delete the session with `seshi sessions rm` (with an IdP) or ask an admin. Servers can disable client retraction with `capture.allow_retract = false`.
- **Credential mismatch:** If the server holds no matching session for your current credential (for example, it was uploaded under a different username), `seshi capture status` and the status line report `retraction refused`; turning capture off again retries the request.

## Uploading by hand

Upload individual transcript files, directories, or historical agent sessions manually:

```sh
seshi upload ~/.claude/projects/-code-app/1f2e….jsonl
seshi upload ~/exports/              # Every transcript inside a directory
seshi upload --since 30d --dry-run   # Preview count, repos, and dates without sending
seshi upload --since 30d --private   # Backfill recent sessions as owner-only
seshi upload --since 2h --in ~/code/app   # Only sessions in that folder or below it
seshi upload --all --private         # Backfill every available past session (no date limit)
```

`seshi upload` uses the same capture rules, state tracking, and uploader as live hooks, so manually uploaded sessions can be retracted identically. `--since` discovers transcripts from installed agents plus OpenCode's database ([Installing](#installing)); `--all` includes every retained session with no date cutoff. If the background daemon is running, `seshi upload` delegates to it and waits up to two minutes. Newly added sessions resolve [labels](#labels) from `seshi upload`'s environment and the transcript's directory.

- **Throughput and controls:** Sessions upload sequentially (~1 minute per 1,000 sessions against an idle server), most recently active first, in batches of 10 with progress updates and a final per-session summary. Pass `--limit <n>` to cap newly uploaded sessions, `--private` to store sessions owner-only (share later with `seshi share`), or `--dry-run` to inspect locally without sending or mutating state. Pressing `Ctrl-C` stops cleanly after the active batch and discards unsent additions so the background uploader does not send them later.
- **Skipped sessions:** A session skipped by a rule or the global setting while its folder is in a repository is remembered as skipped, so turning capture on for it later does not send it automatically. A later `seshi upload` sends it (owner-only if the first run used `--private`), as does a hook or sweep that finds it on its own. A session skipped by the exclude list stays out, in a repository or not, until `seshi capture resend --session` requests it; for a chat stored only in its agent's database (OpenCode 2.x), `seshi upload --all --agent <agent>` then sends it if the capture rules allow. Other sessions skipped outside a repository are evaluated again on each run.
- **Interactive setup backfill (`seshi local capture --yes`):** On an interactive terminal, previews a 30-day dry run and prompts before uploading (up to 200 sessions, owner-only), then runs `seshi sessions recent` and a sample search. Use `--backfill <duration>` (non-interactive), `--backfill all` (no date cutoff or 200-session cap), or `--no-backfill` to skip. Without a terminal, prints instructions for running later.
- **Server backpressure (`429 ingest_busy`):** When the server is saturated (such as during concurrent team backfills; see [Limits](config.md#limits)), `seshi upload` logs the condition, waits for `Retry-After`, and continues as long as the server is not busy for 30 consecutive minutes. After 30 continuous minutes of backpressure, it exits and hands remaining sessions to the background uploader as `waiting` or `retrying`.

### Resending uploaded sessions

Force a full re-upload and re-review of previously uploaded sessions:

```sh
seshi capture resend --session 1f2e…   # One session (omit ID to target the active session)
seshi capture resend --all             # Every session uploaded from this machine
```

`seshi capture resend` marks matching sessions for full `rebuild` (re-normalizing and re-reviewing from the entire log even when no new turns exist) and wakes the uploader, displaying `resending` in `seshi capture status` until complete. Use this after a model-review provider outage to re-review skipped or dropped envelopes (dropped first uploads remain excluded and are never re-reviewed). Sessions that are turned off, never uploaded from this machine, or missing their local transcript are skipped and listed.

## Checking a session

Diagnose capture, upload, redaction, and storage state for one or more sessions:

```sh
seshi doctor --session            # Active session (or single session seen in this folder)
seshi doctor --session 1f2e… --deep
seshi doctor                      # All sessions seen in the past 24 hours (--since 7d for more)
```

Before checking individual sessions, a **Hooks** section warns if an agent's hooks are incomplete (for example, a Grok Build install predating tool-result hooks shows `hooks missing for postToolUse, postToolUseFailure, beforeReadFile`; run `seshi capture install <agent>` to add them without disrupting existing settings). `seshi capture status` displays the same warning.

`seshi doctor` compares all three views available on your laptop: the local transcript (the composed transcript for Grok Build), local capture state (rules, offsets, pause stops, toggles, retractions, pending rebuilds, spool entries, retries, and uploader log lines), and the stored copy on the server or serverless bucket. Each check reports `ok`, `warn`, `fail`, or `skip` with an actionable hint:

| Check | What it verifies |
| --- | --- |
| **Decision** | Current capture decision and the governing rule (informational) |
| **Transcript** | File exists, belongs to this session, and is at least as long as the uploaded offset |
| **Queue** | Pending spool entries, un-uploaded bytes, retries, refusals, and waiting retractions or rebuilds |
| **Server presence** | Stored when uploaded; absent or tombstoned when retracted; absent when filtered; stubbed when model review dropped the first upload (including after a resend returned `unchanged`) |
| **Retraction secret** | Local secret matches the hash stored with the session |
| **Offsets** | Stored log offset matches local sent offset (and any pause freeze offset); warns rather than fails while a review-dropped `replace` waits for transcript growth, or if a pause froze after an unacknowledged chunk |
| **Records, Prefix hash** | Re-normalized transcript up to the server's offset matches the stored record count and prefix hash (evaluated only under matching redaction rules; skipped after a redaction backfill, when records carry earlier rule markers, when a stub's dropped prefix used earlier rules, or when the server holds an unacknowledged chunk; warns while a dropped `replace` waits) |
| **Trace chain** | Every trace object is readable, continuations chain properly, and record totals match metadata |
| **Redaction residue** | No active redaction rule matches stored content; reports matching rule ID and record index without printing matched text |
| **Staleness** | Session was built by the current normalizer, or a rebuild is queued |
| **Change feed** | Latest trace (or tombstone) appears in the change feed |
| **Search** | *(With `--deep`)* Session is searchable by a word from its last record; deleted sessions are absent |

`seshi doctor` is strictly read-only (no uploads, state mutations, or spool writes) and exits with code `8` if any check fails. Against a server, dropped first-upload stubs are verified client-side only because servers never expose stubs; in serverless mode, `doctor` inspects the bucket directly.

### Exploring sessions in a browser

Launch a local web inspector for doctor checks and spend analytics:

```sh
seshi explore                     # Opens http://127.0.0.1:<port>/?token=… in your browser
seshi explore --no-open --since 30d --port 8765
```

`seshi explore` presents the same evidence and checks as `seshi doctor` for every session seen on this machine in the past 7 days (widen with `--since`). The session list displays each session's glyph (`◉`/`⏸`), reason, last response, and worst check with filters and background per-session verification. Opening a session shows:

- **Header:** Agent, ID, directory, capture status and reason, visibility, and storage location.
- **Checks:** Sorted with failures first, alongside remediation hints.
- **Pipeline:** Visual progression (`transcript bytes → records → redacted → sent → stored`) calling out gaps such as review-dropped prefixes, pause stops, filtered sessions, and withheld tool results.
- **Records:** Side-by-side comparison of the locally re-normalized, locally redacted transcript (showing `[redacted:<rule>]` markers) against stored server records, aligned by index with mismatches highlighted, dividers for server offset, pause stops, and dropped prefixes, and collapsible long records.
- **Timeline:** Chronological feed of spool entries, uploader logs, change entries, review decisions, toggles, pauses, retractions, and rebuilds.
- **Raw:** Full diagnostic evidence as JSON.

#### Insights tab (`#/insights`)

The **Insights** tab aggregates every session you have permission to read from the search index (not just sessions captured on this laptop, so counts differ from the Sessions tab). Over 7-, 30-, or 90-day windows filtered by agent and repository, it displays:

- **Totals:** Total spend (plus count of unpriced calls), sessions, model calls, and tokens.
- **Daily spend:** Stacked by the top four highest-spend models plus remaining models.
- **Model breakdown:** Spend, calls, and tokens for the top 20 models by spend.
- **Top sessions:** The 10 most expensive sessions (linking to session details when captured on this machine).
- **Repository breakdown:** Spend and session counts per repository.

Calls are bucketed by start time, falling back to end time (all that Claude Code transcripts record) or session start time (for legacy untimed Claude Code calls). Each panel runs a read-only `SELECT` via [`seshi sql`](search.md#sql), querying the local index in serverless mode or `POST /v1/sql` on a server (requires the `sql` scope), and includes a **SQL** button to inspect and copy the equivalent `seshi sql` command. Costs combine source-reported spend with list-price estimates ([Cost](cost.md)). If search is disabled or the `sql` scope is missing, the tab explains why.

> [!NOTE]
> **Local security model:** `seshi explore` is read-only. It performs no uploads, state writes, or spool mutations, and issues only GET requests (plus read-only `POST /v1/sql` for Insights). It binds exclusively to `127.0.0.1`, requires the printed URL token (removed from the address bar on load, so reloading requires the original URL), rejects mismatched `Host` headers, makes zero external network requests, never displays raw transcripts, and exposes only the hash of retraction secrets.

## Files

| Path | Description |
| --- | --- |
| `~/.local/state/seshi/` (`$XDG_STATE_HOME/seshi`; `%LOCALAPPDATA%\seshi` on Windows) | Capture state directory, readable only by your user |
| `state.json` | Toggles, active and historical pauses, frozen offsets, upload positions, retraction secrets, and errors |
| `spool/` | One small metadata file per hook event (paths and IDs only; never transcript text) |
| `uploader.json` | Active uploader PID and heartbeat (`uploader.json.takeover` appears briefly during stale-lock handoff so two daemons never run concurrently) |
| `rules.json` | Cached capture rules last loaded from the CLI config |
| `redaction-rules.json` | Cached server redaction rules and `ETag` |
| `capture-rules.json` | Cached server capture rules (org exclude and tool-call redaction lists), `ETag`, and source server ([The org's exclude list on a laptop](#the-orgs-exclude-list-on-a-laptop)) |
| `capture.log` | Error log for hooks and the uploader (hooks produce no stdout/stderr) |
| `kept/cursor/<conversation>/` | Grok Build captured tool results (`results/`) and composed upload transcript (`transcript.jsonl`, `compose.json`) ([Tool results in Grok Build](#tool-results-in-grok-build)); deleted when turned off or one day after leaving `state.json` |
| `transcripts/opencode/` | Exported OpenCode sessions (`<id>.json`) captured via plugin or database sweep; removed when turned off or when OpenCode capture is uninstalled |
| `serverless/<id>/` | Per-bucket serverless state: cached shared settings, storage test results, local drop/failure records, and daemon maintenance timestamps ([What a laptop writes and keeps](serverless.md#what-a-laptop-writes-and-keeps)) |

Set `SESHI_NO_UPLOADER=1` to make hooks write spool files without spawning the background uploader (useful in CI and tests).

## Not yet

- Cursor Cloud agents via hooks (use Cursor's API via a [Cursor Cloud source](cursor-cloud.md) instead).
- Grok Build subagents (`agent-transcripts/<id>/subagents/`) and their tool results.
- Backfilling tool results for pre-existing Grok Build sessions from `state.vscdb` ([Tool results in Grok Build](#tool-results-in-grok-build): shell and MCP results only, IDE sessions only).
- Session Capture status bar indicator in Grok Build's Agents Window (which does not display extension status bar items).
- A first-run capture notice inside Grok Build.
- Datadog Trajectory local files.
- Sweeping release-channel `opencode-<channel>.db` files automatically (2.x plugin handoffs read them; specify `OPENCODE_DB` to sweep one). OpenCode 2.x's `opencode session export` is not an upload format; Seshi distinguishes it from 1.x exports and skips it.
- OpenCode 2.x forks duplicate their source session's messages, causing shared messages to upload under both sessions.
- OpenClaw (built on pi): session files can be uploaded manually, but extension compatibility from pi's folder is unverified.
- Oh My Pi running pi's extension (`PI_CODING_AGENT_DIR` set) and writing to a session folder it shares with pi (`PI_CODING_AGENT_SESSION_DIR`): its hooks file each session as `pi`, but the sweep and `seshi upload` take a file there with Oh My Pi's title line as `omp`'s, since nothing in the file says which extension ran, so each session is filed under both.
- More than one Oh My Pi profile at a time: `install` and the service's sweep take the one `OMP_PROFILE` or `PI_PROFILE` names, so run `install` with it set for each profile `omp --profile` uses. Without the service, the uploader a named profile's hooks start sweeps the default folders, Oh My Pi's and pi's: the profile replaces `PI_CODING_AGENT_DIR` for what it runs.
