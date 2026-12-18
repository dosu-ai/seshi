# Codex notify and hook payloads

Hand-written from Codex's documented `notify` program contract: Codex runs the configured
program after each turn with one JSON argument (not on stdin), of `type` `agent-turn-complete`
with `thread-id`, `turn-id`, `cwd`, `input-messages` and `last-assistant-message`.
`notify-other.json` is a notification of another type, which seshi ignores. Not recorded from a
live Codex: ids and text are made up.

`stop.json` is a `Stop` hook payload (stdin), with the keys a live Codex 0.173 sent: `session_id`,
`turn_id`, `cwd`, `transcript_path`, `model`, `permission_mode`, `stop_hook_active` and
`last_assistant_message`. Its values are made up.

`subagent-stop.json`, `subagent-stop-nested.json` and `session-end.json` were recorded from Codex
CLI 0.178.0-alpha.5 (the one the ChatGPT app bundles), its hooks trusted, against a stand-in model
that starts a subagent, which starts its own. Ids, paths, the model and messages are replaced. A
nested subagent's `SubagentStop` still names the main session in `session_id`, but its parent's
rollout in `transcript_path`. `codex exec` ends its session with `reason` `other`.
