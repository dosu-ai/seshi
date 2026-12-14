# Devin CLI OpenTelemetry fixtures

Synthetic sessions in the shape Devin CLI 3000.17.16 exports over OTLP/HTTP, in the JSON mapping
with each session's export batches joined. The events and attributes follow Devin's export; the
text, ids, paths and times are made up.

| File | What |
|---|---|
| `events.otlp-logs.json` | Runs `ls`, reads `greet.ts` and answers, with content (Devin's default). |
| `content-off.otlp-logs.json` | The same task with `disable_user_prompt_logging` and `disable_tool_logging`: texts left out, lengths kept. |
| `subagent.otlp-logs.json` | A subagent reads `greet.ts`, then a `touch` the user's settings reject (`--permission-mode normal`, non-interactive). |
