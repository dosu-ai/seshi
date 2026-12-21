# Trace formats

See which session files Seshi can read, what it stores, and how to save a session in another tool's format. Each agent writes its own kind of log. Seshi turns all of them into one format, so search, SQL, and exports work the same for every agent.

## Find out which format a file is in

```sh
seshi normalize --json session.jsonl
```

This prints the format as `agent`, with the records Seshi would store. It uploads nothing. Without `--json`, it prints one record on each line. If Seshi can't tell, it says so and lists the formats you can name with `--agent <format>`.

`seshi upload` and [S3 sources](s3-sync.md) with `format = "auto"` recognize files in the same way. They refuse a file that matches more than one format.

## Formats you can upload

`seshi upload` handles all of this for you. If you call [`POST /v1/sessions`](http-api-upload.md) yourself, set `format` to a name from this table. For a format that is one JSON document, also set `encoding` to `"json"`.

| `format` | What it is | In parts |
| --- | --- | --- |
| `claude-code` | Claude Code, `~/.claude/projects/…/<session>.jsonl` | Yes |
| `codex` | Codex, `~/.codex/sessions/…` | Yes |
| `cursor` | Grok Build, formerly Cursor, in the editor and on the command line | Yes |
| `copilot-cli` | Copilot CLI and the GitHub Copilot app, `~/.copilot/session-state/<id>/events.jsonl` | Yes |
| `droid` | Factory Droid, `~/.factory/sessions/<folder>/<id>.jsonl` | Yes |
| `antigravity` | Antigravity's app, editor, and command line, `~/.gemini/<surface>/brain/<id>/…/transcript.jsonl` | Yes |
| `gemini-cli` | Gemini CLI, as JSONL or the older JSON document | No |
| `grok` | xAI's `grok` command, not Grok Build, `~/.grok/sessions/<folder>/<id>/updates.jsonl` | Yes |
| `opencode` | An OpenCode session export, as JSON | No |
| `pi` | pi, and its fork OpenClaw | Yes |
| `omp` | Oh My Pi, `~/.omp/agent/sessions/…` | Yes |
| `devin` | Devin CLI, rebuilt from its database as an ATIF document | No |
| `cursor-cloud-api` | Cursor Cloud agents, written by [the server's poller](cursor-cloud.md) | Yes, after each run |
| `claude-compliance-api` | Claude chats, written by the [Claude compliance source](claude-compliance.md) | Yes |
| `atif` | An [ATIF document](#atif-documents) from an evaluation tool, or an Amp session | No |
| `datadog-trajectory` | A [Datadog Trajectory file](#datadog-trajectory-files) | Yes |
| `trajectory` | [Trajectory-v1 records](#trajectory-v1-records) | Yes |

"In parts" means that you can send what was added to the log instead of the whole file. The other formats answer 422 `bad_chunk` if you try. Send the whole document again when it grows, and Seshi adds the new part.

Seshi can't recognize `omp` and `devin` files by their content, because they look like `pi` and `atif`. Name the format if you upload one yourself.

Sessions can also arrive as [OpenTelemetry spans](otlp.md), stored as `otlp-genai`, and from [Datadog LLM Observability](datadog.md), stored as `datadog-llmobs`.

## Save a session in another format

```sh
seshi sessions export claude-code 4b1a7c1e-52d0-4a43-9d57-8a1f2f0b6c11 --format otlp -o session.json
```

| Format | What you get |
| --- | --- |
| `seshi` | The session as Seshi stores it. This is the default. |
| `letta` | Plain trajectory-v1 records, without the model requests or where the session came from. |
| `otlp` | OpenTelemetry GenAI spans, ready to send to any collector. Nothing is lost, and Seshi can turn it back into the original. |
| `atif` | An ATIF v1.7 document with tokens and cost for each step. |

Over HTTP, use `GET /v1/sessions/:format/:id/trace?render=<format>`.

An `atif` export puts subagents inside the session that started them, up to 256, as long as you may read them. It uses the cost the source reported, or [Seshi's estimate](cost.md) if there is none. The total is there only when every request has a cost.

## What Seshi writes

Seshi stores each session as `seshi/trace/1`, described in [the trace schema](../spec/schemas/trace.schema.json). It holds:

- **Records**, one for each message, tool call, and tool result.
- **Model requests**, with the model, tokens, and times that the agent logged.
- **Where it came from**, such as the agent's version and the source.
- **Labels on records**, for text that [an agent or a plugin added](#content-an-agent-or-a-plugin-adds).

Storing the same conversation twice adds nothing, because Seshi compares the records and ignores the times. [The storage layout](../spec/layout.md) shows where the files go.

### Tokens and models

| Source | Where Seshi reads them |
| --- | --- |
| Claude Code | The model and usage of each request. |
| Codex | The model of the turn, and the token count after each response. |
| pi | The model and usage of each answer. |
| OpenTelemetry, Datadog | The usage on each span. |

If you upload a Codex log in parts, cut it after a token count. A part that ends between a response and its count leaves that response without tokens.

### Long tool results

Seshi keeps up to 1,048,576 characters of each tool result and of each tool call's input. From a longer result, it keeps the start and the end, with `… [truncated, N more chars]` between them. An admin can change this with `limits.max_tool_chars`, where `0` means no limit. Sessions that arrive as spans are stored as they were sent. [Grok Build's hooks](grok-build.md) cut results at 32,000 characters.

Each result also records its original length as `size.chars`, and for files and images from Claude Code, `size.bytes`. If redaction removed something, the length is the one after redaction, so it can't give away how long a secret was.

## ATIF documents

[ATIF](https://github.com/harbor-framework/harbor/blob/main/rfcs/0001-trajectory-format.md) is Harbor's Agent Trajectory Interchange Format, one JSON document for each session. Evaluation tools such as [Decant](https://github.com/dosu-ai/decant) export it.

Upload it with `format: "atif"` and `encoding: "json"`. Also pass `project` and `branch`, because Seshi doesn't read them from the document.

- **Versions** 1.0 to 1.8 work. A newer one fails with 422 `normalize_invalid_input`.
- **The agent's name** comes from `agent.name`, so you can still tell Claude Code from Codex. The session's `format` stays `atif`.
- **Failed tools** are marked only if the result has `extra.is_error`. ATIF has no field of its own for this.
- **Tokens and cost** come from each step's `metrics`. A `cost_usd` there is used instead of [Seshi's estimate](cost.md). Give each step its own time, because two steps with the same time get no model request.
- **Dropped:** system steps, other `extra` fields, token ids, and log probabilities. Images and audio become `[image]` and `[audio]`.

If the document changed instead of growing, send it with `replace`. Only whoever uploaded it first can do that.

### Subagents in an ATIF document

Seshi stores each session in `subagent_trajectories`, nested ones too, as a session of its own with a link to its parent. The answer to your upload is about the parent.

- A subagent without a `session_id`, or with one that is taken, is named `<parent>/<trajectory_id>`. Without that, it is `<parent>/subagent-<n>`.
- If one subagent can't be stored, the others and the parent still are. The failure is in the source's list of failed records.
- If the parent isn't stored, neither are its subagents.
- A document can hold 256 subagents. A bigger one fails with 422 `normalize_invalid_input`.

## Datadog Trajectory files

[Trajectory](https://github.com/datadog-labs/trajectory) is Datadog's capture tool for coding agents. It writes `~/.trajectory/trajectories/sessions/<date>/session-<id>.jsonl`. Upload the file with `format: "datadog-trajectory"`, whole or in parts. You don't need Trajectory's daemon for that.

Seshi keeps prompts, answers, reasoning, tool calls, and tool results. It leaves out token accounting, permission prompts, and other events about the session itself, so these sessions have no cost.

- The session's source is `datadog-trajectory:<client>`, such as `datadog-trajectory:claude-code`. If you also capture that agent with Seshi, you get two sessions.
- A file without a `session_start` event fails with 422 `normalize_missing_session_start`. One without a `session_end` is a session that is still running, and works.
- Subagents have files of their own.

> [!NOTE]
> Files made by `trajectory session import` hold tool results and nothing the agent said. Seshi can read them, but doesn't store most of them, because they hold no conversation.

## Trajectory-v1 records

If you already have [Letta trajectory-v1](https://github.com/letta-ai/trajectory) records, one JSON object on each line, upload them with `format: "trajectory"`. Seshi checks each line and redacts it, and doesn't convert anything. A line that isn't valid fails the upload with 422 `normalize_invalid_input`. When you send a log in parts, Seshi uses the `meta` record of the first part and drops later ones.

## Content an agent or a plugin adds

Agents and their plugins put text into a prompt that you didn't type, such as a file you mentioned with `@`. Seshi stores it as a user record of its own with the label `synthetic: true`, and leaves the text as it was.

If you write a plugin, you can keep such text out of Seshi. Put this in the item's metadata:

```json
{ "session_capture": { "omit": true } }
```

Seshi then drops the text before it stores anything, and leaves an empty record with `omitted: 1` in its place.

| `format` | Which text gets the label | Where to put `session_capture` |
| --- | --- | --- |
| `opencode` | A text part of a user message with `synthetic: true` | The part's `metadata` |
| `pi`, `omp` | A `custom_message` that an extension adds with `pi.sendMessage` or `before_agent_start` | The entry's `details` |

- The value has to be the boolean `true`. The text `"true"` does nothing.
- It works only on the text in the table. Prompts, answers, tool calls, and tool results are always kept.
- Give each item an `id`. Seshi matches the labels by it. An OpenCode part that asks to be left out and has no `id` is dropped without a record, and a pi `custom_message` without one is never stored.
- Other formats have no place for this setting.
- `letta` exports don't have these labels.

### Compaction

When Claude Code runs out of room, or you run `/compact`, it replaces the conversation so far with a summary. The log keeps everything, so Seshi does too. It marks the summary with `compaction: true` and `synthetic: true`. The model saw only the summary and what came after it. Other formats don't get this label.
