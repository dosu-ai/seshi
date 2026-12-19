# Claude Code OpenTelemetry fixtures

Hand-built from Claude Code's monitoring reference
(<https://code.claude.com/docs/en/monitoring-usage>): one turn of one session ("run the auth
tests"), as Claude Code exports it over OTLP/HTTP JSON.

| File | What |
|---|---|
| `events.otlp-logs.json` | The turn's events (`OTEL_LOGS_EXPORTER=otlp`, `OTEL_LOG_USER_PROMPTS=1`, `OTEL_LOG_TOOL_DETAILS=1`): prompt, two API requests, two replies, a tool decision and result. |
| `events-redacted.otlp-logs.json` | The same events with Claude Code's defaults: prompts and replies `<REDACTED>`, no tool input. |
| `traces.otlp.json` | The same turn as beta traces (`CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`, `OTEL_LOG_TOOL_CONTENT=1`): interaction, two model requests, the Bash tool with its output. |
| `response-bodies.otlp-logs.json` | The first reply's raw response body (`OTEL_LOG_RAW_API_BODIES=1`), with its tool call. |

`python3` regenerated them once; edit the JSON by hand from here.
