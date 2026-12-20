# grok fixtures

`transcripts/` holds `updates.jsonl` from grok 1.0.112 run against a stand-in model on localhost,
so the replies, ids and paths are made up:

| File | What |
|---|---|
| `grok-session.grok.jsonl` | A shell command, a read, a command that fails, a background subagent and reasoning, then a second turn. |
| `grok-subagent.grok.jsonl` | That subagent's own session. |

`goldens/` is what they normalize to (`bun run goldens`).
