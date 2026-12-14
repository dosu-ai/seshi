# Devin CLI OpenTelemetry fixtures

Live Devin CLI 3000.17.16 sessions, exported over OTLP/HTTP protobuf with the `otel` block
enabled, decoded to the JSON mapping and each session's export batches joined. The user id,
session names, ids, paths and time zone are replaced; the rest is as Devin sent it.

| File | What |
|---|---|
| `events.otlp-logs.json` | Runs `ls`, reads `login.ts` and answers, with content (Devin's default). |
| `content-off.otlp-logs.json` | The same task with `disable_user_prompt_logging` and `disable_tool_logging`: texts left out, lengths kept. |
| `subagent.otlp-logs.json` | A subagent reads `login.ts`, then a `touch` the user's settings reject (`--permission-mode normal`, non-interactive). |
