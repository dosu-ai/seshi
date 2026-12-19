# seshi Session Capture for Grok Build

Shows in Grok Build's status bar whether [seshi](https://github.com/dosu-ai/seshi) captures the
chat you have open: `Session Capture ◉` while it does, `Session Capture ⏸` when it does not,
with anything that needs action after it (`sign in`, `upload failing`). Click it to turn capture
off or on for that chat.

It needs seshi, with Grok Build's capture installed (`seshi capture install cursor`). It finds the
seshi program in Grok Build's hooks; set **seshi.command** if it cannot.

**Which chat.** Grok Build has no API for the chat in view. The extension asks Grok Build, through an
undocumented command, which chats are open, and matches the active chat tab to them. When that
is not possible it shows the chat you last sent a message in, and asks which chat before a click
changes anything. Turn **seshi.useCursorInternals** off to use only the last chat.

**Where.** Grok Build's editor windows. The Agents Window does not show extensions' status bar
items. In the Grok Build CLI, seshi sets the CLI's own status line instead, and `/session-capture off`,
`/session-capture on` and `/session-capture` work in any Grok Build chat, in the editor or the CLI.
The grok CLI, xAI's `grok` command, is a separate program from the Grok Build CLI; it has capture
of its own (`seshi capture install grok`), with its own status line and `/session-capture` skill.

MIT licensed.
