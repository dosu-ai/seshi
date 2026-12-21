# Choose what to capture

Once you install capture, Seshi captures every session on your machine unless a rule says otherwise. You can turn capture off for yourself, and your organization or a repository can turn it off for everyone.

| You want to | Run |
| --- | --- |
| Turn off this session and delete its stored copy | `/session-capture off` in the agent, or `seshi capture off --session` |
| Turn off a folder, and keep what is stored | `seshi capture off --path ~/clients/acme` |
| Turn off everything except the folders and sessions you turned on yourself, and keep what is stored | `seshi capture off` |
| Stop uploading for a while, and keep what is stored | `seshi capture pause 2h` |
| Let your team read this session | `/session-capture share` or `seshi share` |
| See whether capture is on here, and why | `/session-capture status` or `seshi capture status` |

Use `on` in place of `off` to turn capture back on. In Codex, type `$session-capture`.

> [!IMPORTANT]
> When you turn a folder, a repository, or everything back on, Seshi also uploads the sessions that ran there while capture was off. To keep a session out for good, turn off that session, or use [`seshi capture pause`](#pause-capture) instead.

Without an ID, `--session` means the session you run it from. Outside an agent, it means the one session Seshi saw in this folder in the past 24 hours. If there were several, Seshi lists them so you can name one:

```sh
seshi capture off --session <id> --agent codex
```

## How Seshi decides

The same rules apply to hooks, the sweep, the status line, and `seshi upload`. Seshi goes down this list and stops at the first one that applies:

1. **Shared rules, which can only turn capture off.** You can't turn a session back on past these.
   - Your organization's exclude list ([`[capture] exclude`](config-capture.md#keep-repositories-out-captureexclude) on the server), plus `capture.exclude` in your own [CLI config](config-cli.md#choose-what-to-capture).
   - `capture.remotes`, which limits capture to repositories with a matching git remote.
   - `capture = false` in a repository's [`.seshi/config.toml`](config-cli.md#settings-for-one-repository-seshiconfigtoml). If Seshi can't read that file, capture is off there until someone fixes it.
2. **Your choice to turn a session off, or a pause.**
3. **Your own rules, most specific first.** Seshi uses what you set for the session, then the longest matching folder in `[[capture.paths]]`, then `capture.enabled`, which is on by default.

If Seshi can't read your CLI config, or can't tell which folder a session ran in, it doesn't capture the session, because it can't check the rules.

### Sessions that move between folders

Shared rules cover the folders a session worked in, not only the first. For Claude Code, Seshi sees only the folder where the session started and the one it is in when a turn ends. If it works in an excluded repository in between, that work can still be uploaded. A session that enters an excluded repository stops uploading there. What it already uploaded stays stored. Subagents follow their parent's folders.

After an exclude rule stops a session, the session stays excluded even if the rule changes later. To have Seshi check it again:

```sh
seshi capture resend --session <id>
```

### Held sessions

If a session's folder no longer looks like the repository Seshi first saw there, Seshi holds the rest of the session. This happens when you remove a git worktree before its last turn is uploaded, or put another checkout at the same path. `seshi capture status` lists held sessions that still have turns to send.

- **To resume it,** bring the folder back from the same checkout. A fresh clone at that path isn't the same repository to Seshi.
- **To send it from where it is now,** release it:

  ```sh
  seshi capture resend --session <id> --release
  ```

  Seshi then checks the rules for where the session's folders are today. This also releases its parent and subagents, and Seshi names the other sessions it affects.

`--release` doesn't free a session that an exclude list, a repository's `capture = false`, or your own folder rule kept out before the folder moved. Those stay held until the folder is back, and `seshi capture status` says why.

<details>
<summary>How Seshi recognizes a repository</summary>

Seshi compares the repository's path, the inode of its git folder, and the inode and creation time of the `description` file that git writes there once. It doesn't use the device number, which can change with Docker overlays, recreated dev containers, network mounts, and WSL drives. If there is no `description` file, it uses the git folder's creation time, which only some filesystems keep.

</details>

## Pause capture

```sh
seshi capture pause 2h      # For two hours
seshi capture pause         # Until you resume
seshi capture resume
```

A pause stops every session Seshi has already seen on this machine, including ones you finished days ago and might continue. Seshi keeps what it has uploaded and sends nothing more from those sessions, **even after the pause ends**. Sessions you start during a pause are never captured. Sessions you start after it are captured as usual.

To upload a paused session after all, including what you wrote during the pause, turn it on by ID:

```sh
seshi capture on --session <id>
```

That session then keeps uploading, even if you run `seshi capture pause` again before the pause ends. To stop it, run `seshi capture resume` first, and then pause.

## Take a session back

Turning capture off for a session also deletes its stored copy. Seshi calls this a retraction.

```sh
seshi capture off --session <id>
```

When Seshi first captures a session, it creates a random secret on your machine and uploads only the secret's hash. To retract, it sends the secret. The server deletes the session's text and leaves a marker, called a tombstone. The marker keeps the session's details, including its ID, dates, project, repository, branch, labels, and models, and your Git name, email, and agent account ID.

- **If you are offline,** the retraction waits in the queue and goes out later. It can't be canceled.
- **If you turn capture back on,** the session uploads again from the start, under a new ID that ends in `~1`.
- **Subagents follow their parent,** unless you set one yourself. In Devin they always do.
- **If the server refuses,** you see `retraction refused` in the status line. This happens when the session was uploaded under another username, for example. Turn capture off again to retry.
- **If your bucket keeps old versions of objects,** the text stays in those until they expire. Change any secret that leaked.
- **If you lost `state.json`,** the secret is gone with it, so [delete the session](#delete-a-session-without-its-secret) instead.
- **An admin can turn this off** with `capture.allow_retract = false` on the server.

### Delete a session without its secret

If you sign in through an identity provider or GitHub, sign in again and delete the session within 10 minutes. If you keep your uploads private, add `--visibility owner` to `seshi login`.

```sh
seshi login
seshi sessions rm <agent> <id>
```

In serverless mode, run only the second command. If you use the organization key or joined with an invite and no identity provider, ask an admin to delete it.

## Keep sessions private

By default, everyone on your team's server can read new sessions. To narrow that:

| You want to keep private | Do this |
| --- | --- |
| This session | `/session-capture unshare` or `seshi unshare` |
| Every new session from a repository | Set `visibility = "owner"` in its [`.seshi/config.toml`](config-cli.md#settings-for-one-repository-seshiconfigtoml) |
| Past sessions you upload | `seshi upload --private` |

A private session can still be read by your server's admins, and by service tokens that read for the whole organization.

> [!WARNING]
> Privacy depends on how people sign in. Until your admin turns the organization key off, anyone who has it can state your username and read your private sessions, even if people can also sign in with an identity provider. In [serverless mode](serverless.md), anyone whose key can read the bucket can read them, and Seshi's commands only hide them.

## Share a session

If your team's server stores new sessions as private, share the ones your team should read:

```sh
seshi share                          # This session
seshi unshare                        # Make it private
seshi share claude-code <id>         # One of your stored sessions, by name
```

Both commands change the session's subagents too, unless you name the session as `<format> <id>`. Then only that one changes, so after `seshi unshare claude-code <id>`, your team can still read its shared subagents until you unshare each of them. Run `seshi unshare` again after the session starts new subagents, or after you turn its capture off and on. In an agent, use `/session-capture share` and `/session-capture unshare`.

A session must be uploaded before you can share it. If it isn't yet, or capture is off, `seshi share` says so and changes nothing. You don't have to sign in again, because Seshi uses the uploader's token. That token can upload, share, and read your own sessions. If your server has no identity provider, it can also read sessions shared with your team.

An admin can change anyone's session with `seshi share <format> <id> --owner <owner>`.

## Store sessions without their tool calls

For code that must not be stored, your organization can keep the conversation and blank out the tool calls. List the repository or folder in [`[capture] redact_tool_calls`](config-capture.md#store-sessions-without-tool-calls-captureredact_tool_calls) on the server, or in `capture.redact_tool_calls` in your CLI config. The two lists add up.

Your machine replaces the text with `[redacted:tool-call]` before it uploads anything:

| Part of the session | What Seshi uploads |
| --- | --- |
| Your prompts, and the agent's replies and reasoning | As written, after the usual [redaction](redaction.md) |
| A tool call's name, ID, order, and whether it failed | Kept |
| A tool call's input | Keys, numbers, and true or false values kept, and all text replaced |
| A tool call's result | All text replaced. Output with no structure is replaced whole |
| Output of commands you ran yourself (Claude Code `!`, Codex, pi) and of background tasks | Replaced. Claude Code and Codex sessions keep the command itself, and pi sessions don't |
| Text that a tool or plugin added to a prompt, and the contents of attached files | Replaced |
| Summaries the agent writes when it compacts its context (Claude Code, Codex, pi) | Replaced |
| Subagent sessions, and sessions forked from another | Not uploaded. A subagent's call stays in its parent |
| Anything Seshi doesn't recognize | Replaced |

> [!WARNING]
> An agent can still quote a tool's result in its reply, and you can still paste code into a prompt. Seshi uploads both. Only the usual redaction rules check that text.

Seshi can do this for Claude Code, Codex, Grok Build, the grok CLI, Devin CLI, Factory Droid, OpenCode, pi, and Oh My Pi. For Copilot CLI, Antigravity, and Amp, it uploads nothing from the listed places, and `seshi capture status` shows `tool_calls_not_redactable`.

The rule applies to uploads from then on. It doesn't change sessions that are already stored. If an admin takes a place off the list, Seshi can later upload one of its sessions again with the tool calls in full. If they must stay out, delete the sessions first.

**On the server.** The server applies its own list too, for [Cursor Cloud](cursor-cloud.md#the-orgs-tool-call-redaction-list) and Devin Cloud sessions, and for laptops with an older Seshi. It can't apply the list to other sources, whose sessions don't name a repository. It sees sessions after they are converted, so it can't recognize everything a laptop can. Compaction summaries from an older laptop, for example, get through.

## Leave out text a plugin adds

Agents and plugins often add text to your turn, such as a file you mentioned with `@` or a repository's rules. The model reads it, so Seshi stores it, marked `synthetic: true` to tell it apart from what you typed.

If you write a plugin for OpenCode or pi and don't want its text captured, set `session_capture.omit` to `true` in the metadata. In OpenCode, that is the part's `metadata`:

```json
{ "type": "text", "synthetic": true, "text": "…", "metadata": { "session_capture": { "omit": true } } }
```

In pi, put it in the `details` of a `custom_message`.

Seshi drops the text on your machine and stores an empty record with `omitted: 1` in its place. The value must be exactly `true`. Seshi ignores the flag on model output and tool results, so a model can't hide what it did. Claude Code, Codex, and Grok Build have nowhere to put it. [Trace formats](formats.md#content-an-agent-or-a-plugin-adds) has the details for each format.

## Limits

- Grok Build doesn't record a session's folder in its transcript, so the sweep only picks up conversations that a hook has already seen.
- Antigravity app chats with no project have no folder and aren't captured.
