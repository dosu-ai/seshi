# Supported agents

`seshi capture install` sets up hooks for each coding agent it finds on your machine. This page lists what it installs for each one and how that agent behaves.

| Agent | Name in commands | Shows capture in | In-session command |
| --- | --- | --- | --- |
| [Claude Code](#claude-code) | `claude-code` | Status line, or a chip in the desktop app | `/session-capture` |
| [Codex](#codex) | `codex` | A notice when the session starts | `$session-capture` |
| [Copilot CLI and app](#copilot-cli-and-the-github-copilot-app) (preview) | `copilot-cli` | Status line in the CLI | `/session-capture` |
| [Factory Droid](#factory-droid) (preview) | `droid` | Status line | `/session-capture` |
| [Antigravity](#antigravity) (preview) | `antigravity` | Status line in the CLI | `/session-capture` |
| [Devin CLI](#devin-cli) (preview) | `devin` | `/session-capture status` | `/session-capture` |
| [Grok Build](grok-build.md), formerly Cursor | `cursor` | Status line in the CLI, status bar extension in the editor | `/session-capture` |
| [grok CLI](#grok-cli) (preview) | `grok` | Status line | `/session-capture` |
| [OpenCode](#opencode) 1.x and 2.x | `opencode` | Beside the prompt, and a notice at the start | `/session-capture` |
| [pi](#pi) | `pi` | Footer | `/session-capture` |
| [Oh My Pi](#oh-my-pi) (preview) | `omp` | Footer | `/session-capture` |
| [Amp](#amp) (preview) | `amp` | A notice when the thread starts | None. [Use the CLI](amp.md#capture-threads-as-you-work) |

Grok Build is Cursor's new name. It still keeps its settings in `~/.cursor`, and Seshi still calls it `cursor`. The grok CLI is a separate program, xAI's `grok` command.

In every agent but Amp, the in-session command takes `on`, `off`, `status`, `share`, or `unshare`. [Choose what to capture](capture-rules.md) explains each one.

## What install changes

`seshi capture install` adds its own entries to an agent's settings and keeps yours. You can run it again at any time.

- **Your status line stays.** If the agent already has one, Seshi runs yours first and adds its own after it. The grok CLI is the exception when it shows its built-in status row. Seshi leaves that alone and shows no status there.
- **Uninstall removes only Seshi's entries.** `seshi capture uninstall` also puts your status line back. Sessions you have uploaded stay in the store. A session that Seshi has already seen keeps uploading its new turns, so start a new one.
- **Settings Seshi can't merge stop the install.** You get an error, and the file is left as it was.
- **Files that aren't Seshi's are left alone.** For OpenCode, pi, and Amp, Seshi writes one file that it manages. If another file is already at that path, Seshi doesn't capture that agent.

### Keep the uploader running

By default, a hook starts the uploader, and it stops after five idle minutes. To keep it running between sessions, install it as a service:

```sh
seshi capture install --service
```

This adds a launchd agent on macOS, a systemd user unit on Linux, or a Task Scheduler task on Windows. The service doesn't read your shell's environment:

- On macOS and Linux, `install` copies the variables that move Seshi's or an agent's folders, such as `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, into the service.
- On Windows, Task Scheduler can't carry them, so `install` warns you if an agent's folder has moved.
- `install` also warns about `SESHI_*` variables. Put those settings in your [CLI config](config-cli.md) instead.

### Run Seshi through a wrapper

Hooks call the `seshi` binary by its full path, or `seshi` from the agent's `PATH`. To call it another way, name the program:

```sh
seshi capture install --command <program>
```

If Seshi finds a command it doesn't know where its own hook should be, it stops and asks whose it is. Run `seshi capture uninstall <agent> --command <program>` if it is a wrapper for Seshi, or `--keep-command <program>` if it belongs to another tool. Then install again.

### Use a plugin instead

Some agents also have a Seshi plugin, in `integrations/<agent>/plugin/`, with the same hooks and in-session command. An organization can require it through the agent's marketplace or managed settings. A plugin doesn't install Seshi itself, and it sets no status line. Use the plugin or `seshi capture install` for an agent, not both.

To set up a fleet of laptops, see [Fleet deployment](fleet.md).

### When one agent runs another's hooks

Devin, the grok CLI, Copilot, and the Grok Build editor can also run Claude Code's hooks. Seshi ignores those calls, so a session is never filed under the wrong agent, and writes the reason to `capture.log`.

## Claude Code

| | |
| --- | --- |
| Installed | Hooks and status line in `~/.claude/settings.json`, and the `/session-capture` skill in `~/.claude/skills/session-capture/` |
| Moved by | `CLAUDE_CONFIG_DIR` |
| Hooks | `SessionStart`, `Stop`, `SubagentStop`, `PreCompact`, `SessionEnd` |

Seshi also finds Claude Code when `claude` is on your `PATH`, even if you have never opened it.

In the Claude desktop app's Code tab, a chip under the prompt shows capture. Click it to turn capture on or off, or to sign in while it says `sign in`. The chip comes with the plugin, not with `seshi capture install`. Add it with `/plugin install seshi --marketplace dosu-ai/seshi` ([The desktop chip](../integrations/claude-code/plugin/README.md#the-desktop-chip)).

For sessions on claude.ai/code, see [Claude Code cloud sessions](claude-code-cloud.md).

## Codex

| | |
| --- | --- |
| Installed | `notify` in `~/.codex/config.toml`, hooks in `~/.codex/hooks.json`, and the `$session-capture` skill in `~/.agents/skills/session-capture/` |
| Moved by | `CODEX_HOME` |
| Captures on | `notify`, and a sweep of `~/.codex/sessions`. The Codex plugin uses `Stop`, `SubagentStop`, and `SessionEnd` |

- If you already have a `notify` program, it still runs, after Seshi's.
- Codex asks you to trust the new hooks the first time it runs them.
- Codex's status line only accepts its own items, so Seshi shows a notice when a session starts or resumes.
- Send `$session-capture off` as a message of its own. A hook answers it before the model sees it, outside Codex's sandbox, which would block the change.
- If sharing from Codex times out, run `seshi capture install codex` again. Older installs allowed 5 seconds, and new ones allow 20.

## Copilot CLI and the GitHub Copilot app

| | |
| --- | --- |
| Installed | Hooks in `~/.copilot/hooks/seshi.json`, status line in `~/.copilot/settings.json`, and the `/session-capture` skill in `~/.copilot/skills/` |
| Moved by | `COPILOT_HOME` |
| Hooks | `Stop`, `SubagentStop`, `PreCompact`, `SessionEnd`, and a sweep of `~/.copilot/session-state` |

The app and the CLI share the same folder and hooks, so `seshi capture install copilot-cli` captures both. We tested the app at version 1.6.1 on macOS, where it behaves a little differently:

- **No status line.** Run `/session-capture status` in the chat.
- **Quitting doesn't end a session.** Archiving or deleting the chat does. Each reply is uploaded as it finishes, so quitting loses nothing.
- **Chats run in folders of their own.** The app makes worktrees under `~/.copilot/repos/copilot-worktrees/`, and chats with no repository run in `~/.copilot/chats/`. If you exclude a folder inside a repository, the same folder in its worktrees is excluded too.
- **Deleting a chat doesn't delete Seshi's copy.** Run `/session-capture off` before you delete it, or [delete the stored copy](capture-rules.md#delete-a-session-without-its-secret) afterward.
- **Work handed to GitHub's cloud agent isn't captured.** It runs on GitHub.

## Factory Droid

| | |
| --- | --- |
| Installed | Hooks in `~/.factory/settings.local.json`, status line in `~/.factory/settings.json`, and the `/session-capture` skill in `~/.factory/skills/` |
| Hooks | `SessionStart`, `Stop`, `SubagentStop`, `PreCompact`, `SessionEnd`, and a sweep of `~/.factory/sessions` |

Subagents have sessions of their own from Droid 1.29.

## Antigravity

| | |
| --- | --- |
| Installed | A `seshi` group in `~/.gemini/config/hooks.json`, which the CLI, app, and IDE all read. Status line in `~/.gemini/antigravity-cli/settings.json`, and the `/session-capture` skill in `~/.gemini/config/skills/` |
| Hooks | `Stop`, `PreInvocation` for `/session-capture`, and a sweep of each product's `brain/` folder |

A chat in the Antigravity app that has no project has no folder, so Seshi can't check its rules and doesn't capture it.

## Devin CLI

| | |
| --- | --- |
| Installed | Hooks in `~/.config/devin/config.json`, and the `/session-capture` skill in `~/.config/devin/skills/`. On Windows, both are under `%APPDATA%\devin` |
| Moved by | `XDG_CONFIG_HOME` |
| Hooks | `SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact`, `SessionEnd`, and a sweep of Devin's database |

- Devin doesn't show hook output, so there is no notice when a session starts.
- Seshi reads sessions from Devin's database, `~/.local/share/devin/cli/sessions.db`. If you move it with `DEVIN_SESSIONS_DIR`, set that where the uploader runs too, or the sweep won't find it. A relative path also needs `DEVIN_PROJECT_DIR`.
- Devin reuses session names, so Seshi adds an ID for your install, as in `dawn-lilac.3fa2c1d0`.

Devin Cloud sessions come from [a server source](devin-cloud.md) instead.

## grok CLI

| | |
| --- | --- |
| Installed | Hooks in `~/.grok/hooks/seshi.json`, status line in `[ui.status_line]` of `~/.grok/config.toml`, and the `/session-capture` skill in `~/.grok/skills/` |
| Moved by | `GROK_HOME` |
| Hooks | `Stop`, `StopCancelled`, `SubagentStop`, `PreCompact`, `SessionEnd`, and a sweep of `~/.grok/sessions` |

This is xAI's `grok` command. For the editor and CLI that used to be Cursor, see [Grok Build](grok-build.md).

If you turned on grok's `cursor_hook_entries` setting, grok also runs the hooks in `~/.cursor/hooks.json`. Seshi ignores those calls and captures the session through grok's own hooks. grok reports an error loading Seshi's `beforeReadFile` hook, which you can ignore.

## OpenCode

| | |
| --- | --- |
| Installed | A plugin at `~/.config/opencode/plugins/seshi.js`, a second one for the terminal UI in `~/.config/opencode/seshi/`, and the `/session-capture` command in `~/.config/opencode/command/` |
| Moved by | `XDG_CONFIG_HOME` |
| Captures on | The end of each turn, and a sweep of OpenCode's database |

Restart OpenCode after you install. Starting it with `--pure` turns plugins off, and capture with them.

**How sessions are read.** OpenCode keeps sessions in a SQLite database. Seshi exports each one to `transcripts/opencode/<id>.json` in [its state folder](uploads.md#files) and uploads the whole export when it changes. It opens the database read-only and never starts OpenCode. OpenCode doesn't say when a session ends, so Seshi closes one after it goes idle. Subagents are captured as sessions of their own, linked to their parent.

**Which databases the sweep reads.** The sweep and `seshi upload --since` read `opencode.db`, and the `opencode-<channel>.db` files beside it that 2.x release channels use. If you set `OPENCODE_DB`, they read only that file. Set `XDG_DATA_HOME` if your data folder has moved.

**The terminal UI plugin.** Capture works without it. It adds the status beside the prompt and lets `/session-capture` run without the model.

- **1.x:** Seshi adds itself to `plugin` in `tui.json`. If that file has comments, Seshi leaves it alone and prints the line for you to add.
- **2.x:** Seshi adds itself to `plugins` in `cli.json`, which OpenCode creates the first time it runs. If you installed Seshi before that, run `seshi capture install opencode` again. `seshi capture status` reminds you until you do.

**Limits.** A 2.x fork repeats its source session's messages, so both sessions hold them. The file `opencode session export` writes in 2.x isn't one Seshi can upload.

## pi

| | |
| --- | --- |
| Installed | An extension at `~/.pi/agent/extensions/seshi.ts` |
| Moved by | `PI_CODING_AGENT_DIR` |
| Captures on | `agent_end`, `session_shutdown`, and a sweep of `~/.pi/agent/sessions` |

- Restart pi after you install, or run `/reload`.
- Starting pi with `--no-extensions` or `--no-session` turns capture off.
- If you moved the session folder with `PI_CODING_AGENT_SESSION_DIR`, or `sessionDir` in pi's settings, the sweep follows it.
- You can [upload OpenClaw's session files by hand](backfill.md). It is built on pi, but we haven't tested live capture with it.

## Oh My Pi

| | |
| --- | --- |
| Installed | An extension at `~/.omp/agent/extensions/seshi.ts` |
| Moved by | `PI_CONFIG_DIR`, which renames `.omp`. A profile (`OMP_PROFILE`, or else `PI_PROFILE`) moves it to `~/.omp/profiles/<name>/agent` |
| Captures on | The same events as pi, and a sweep of the agent folder's `sessions/`, including subagents up to eight levels deep |

Restart Oh My Pi after you install, or run `/reload`.

Oh My Pi is a fork of pi, and Seshi stores its sessions as `omp`. A server from before Seshi supported Oh My Pi refuses them with `unsupported_agent`, so upgrade the server first.

- **Profiles.** Seshi captures one profile at a time. Run `seshi capture install omp` once for each profile, with `OMP_PROFILE` set to its name. Without `--service`, the sweep reads only the default folders, so it can't catch a turn that a named profile's hook missed.
- **A session folder shared with pi.** If both agents write to one `PI_CODING_AGENT_SESSION_DIR`, the sweep takes the files that start with a title line as Oh My Pi's and the rest as pi's. The same file can end up stored under both names. Turning capture off under either name turns it off under both.
- **`PI_CODING_AGENT_DIR` is set.** Oh My Pi then uses pi's folder and pi's extension, so Seshi stores its sessions as `pi`. If that folder is also shared, sessions are stored under both names.
- **Moved data.** On macOS and Linux, after `omp config init-xdg`, the sweep reads `$XDG_DATA_HOME/omp/sessions`.

## Amp

| | |
| --- | --- |
| Installed | A plugin at `~/.config/amp/plugins/seshi.ts` |
| Moved by | `XDG_CONFIG_HOME` |
| Captures on | `agent.end`, which exports the whole thread with `amp threads export` |

Restart Amp after you install. For threads you started on the web or on another machine, use [the sync script](amp.md).
