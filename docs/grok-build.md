# Grok Build

Grok Build is the new name for Cursor. Seshi captures its editor and its CLI. Both keep their settings in `~/.cursor`, and Seshi commands still call the agent `cursor`.

```sh
seshi capture install cursor
```

This adds hooks to `~/.cursor/hooks.json` (`stop`, `sessionEnd`, `beforeSubmitPrompt`, and three for [tool results](#tool-results)), a status line for the CLI in `~/.cursor/cli-config.json`, and the `/session-capture` skill in `~/.cursor/skills/session-capture/`. If the editor's [status bar extension](#add-the-status-bar-extension) is missing, it tells you.

For xAI's separate `grok` command, see [grok CLI](capture-agents.md#grok-cli). For agents that run in Cursor's cloud, see [Cursor Cloud](cursor-cloud.md).

## Add the status bar extension

The editor has no status line of its own. The **seshi Session Capture** extension adds one to the status bar, colored when something needs your attention. Click it to turn capture on or off for the open chat.

The extension isn't on Open VSX yet. Download the `.vsix` file from a [Seshi release](https://github.com/dosu-ai/seshi/releases), then choose **Install from VSIX…** in the Extensions view.

- **It works in editor windows only.** The Agents Window doesn't show extensions in its status bar. `/session-capture` works everywhere.
- **Finding the open chat.** Grok Build has no official way to ask which chat is open, so the extension uses an internal command. If that stops working, or the chat is new, it uses the last chat you sent a message in and asks you to pick one when you click. Turn off `seshi.useCursorInternals` to always do that.
- **Finding Seshi.** The extension uses the `seshi.command` setting, then the command in `~/.cursor/hooks.json`, then `seshi` on your `PATH`.

## Turn capture off in a chat

Send `/session-capture off` as a message of its own. A hook answers it and stops the message, so the model never sees it. `on`, `status`, `share`, and `unshare` work the same way.

## Tool results

Grok Build's own transcript lists each tool call but leaves out what it returned. Seshi collects the results with three more hooks, which run on every tool call:

| Hook | What it records |
| --- | --- |
| `postToolUse` | Output from shell commands and MCP tools. For other tools, the short JSON that Grok Build returns |
| `postToolUseFailure` | The error from a failed call |
| `beforeReadFile` | The contents of a file the agent read, up to Grok Build's limit of 100,000 characters |

Before each upload, Seshi adds the results to its own copy of the transcript, and [redaction](redaction.md) covers them like everything else.

- **Your agent waits for each hook.** On an Apple Silicon Mac, that takes 16 ms for a short result and 31 ms for one of 1.4 MB.
- **Long results are cut.** Past 32,000 characters, Seshi keeps the start and the end, and marks the gap with `[… N characters cut by seshi …]`.
- **Results wait on your machine only for captured sessions.** Seshi deletes them once they are in the upload copy, or when you turn the session off.

### What is missing

- What Grep and Glob matched, which Grok Build doesn't pass to hooks.
- Subagents' transcripts and results.
- Results from tools that run no hooks, such as `GetDynamicTools`, or that arrive after their call was uploaded.
- Results from before you installed these hooks. They can't be recovered.

If a file is too large for the agent to read, Grok Build gives the model an error but still gives the hook the first 100,000 characters. Seshi stores that text.

<details>
<summary>How results are matched to calls</summary>

Grok Build's transcript gives calls no IDs, and it can name a tool differently from the hook. `StrReplace` runs the hooks for Read and Write, for example, and `Glob` appears as `Grep` with an empty pattern. Seshi pairs each call with the first result of the same kind, in order of arrival, whose command, path, pattern, or MCP arguments match. A result that no call has claimed is dropped after a minute, or once a later one is claimed.

What was already uploaded never changes. If Grok Build rewrites its transcript, Seshi builds its copy again from the start.

Seshi doesn't read Grok Build's own database, `state.vscdb`. It holds results only for editor chats, not the CLI, and leaves out the contents of files.

</details>

## Token usage

Grok Build's transcript has no token counts, but its `stop` hook reports them for each turn. Seshi stores them with the turn as one model call: input, output, and cached tokens, and the model's name. It reads the effort from the name, so `claude-opus-5-5-medium` is priced as `claude-opus-5-5`. Names that aren't in the [price table](cost.md), such as `auto`, are stored without a price.

There are no counts for:

- `agent -p` runs, which never run the `stop` hook.
- Subagents.
- Versions of Grok Build whose `stop` hook doesn't report tokens.

If part of a turn is uploaded before the turn ends, its usage goes up with the rest of the turn. If the whole turn was already uploaded, Seshi doesn't store its usage.
