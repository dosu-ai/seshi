# Devin CLI OpenTelemetry fixtures

`events.otlp-logs.json` is one live Devin CLI 3000.17.16 session, exported over OTLP/HTTP
protobuf with the `otel` block enabled and `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`,
`OTEL_LOG_TOOL_CONTENT` and `OTEL_LOG_TOOL_DETAILS` on, decoded to the JSON mapping and its two
export batches joined. The session runs `ls`, reads `login.ts` and answers. The user id, session
name, ids, paths and time zone are replaced; the rest is as Devin sent it.
