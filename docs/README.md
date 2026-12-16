# seshi docs

seshi is one binary: the server, the CLI, and the hooks that capture coding-agent sessions.
Start with the [README](../README.md) for what it is, the
[agents it supports](../README.md#supported-agents) and a quick start; these pages go further.
They are also published, with search and the HTTP API's reference, at
[dosu-ai.github.io/seshi](https://dosu-ai.github.io/seshi/).

## Using it

| Page | For |
|---|---|
| [agent-setup.md](agent-setup.md) | Instructions a coding agent follows to set seshi up with you, for one laptop or a team (`/seshi:setup` in Claude Code's plugin) |
| [install.md](install.md) | Installing `seshi`: the install scripts, npm, release archives, checksums, platforms |
| [ci.md](ci.md) | Capturing agents a CI job runs: the token, seshi's GitHub Action, the steps for other CI systems, where each agent keeps its sessions |
| [fleet.md](fleet.md) | Rolling seshi out to every developer machine with an MDM/UEM (Jamf, Iru, Intune, Workspace ONE): the managed config, sign-in, compliance checks |
| [capture.md](capture.md) | Capturing sessions from Claude Code, Codex, Grok Build, pi and OpenCode: hooks, the uploader, the status line, turning capture off, retraction |
| [cli.md](cli.md) | Every command, its flags and exit codes; signing in; serverless mode |
| [serverless.md](serverless.md) | Running with no server: each laptop writes the shared bucket; setup, permissions, example policies, switching modes |
| [search.md](search.md) | `seshi search` and `GET /v1/search`: queries, filters, the index |
| [agents.md](agents.md) | `seshi mcp`: letting coding agents list, search, read and query your team's sessions |
| [cost.md](cost.md) | What each model call and session cost: where it shows, how a call is priced, updating the prices |

## Running a server

| Page | For |
|---|---|
| [architecture.svg](architecture.svg) | One diagram of the whole system: laptop capture, the server, the bucket and its readers |
| [server.md](server.md) | Running `seshi serve`: roles and background jobs, sources, deploying, who may call it and who sees what, the HTTP API |
| [config.md](config.md) | Every setting, for the server (`seshi.toml`, `SESHI_*`) and for the CLI |
| [../deploy/compose/](../deploy/compose/README.md) | The Docker kit: the server's image with Docker Compose, with a volume or a bucket, and HTTPS through Caddy |
| [redaction.md](redaction.md) | The built-in rules, writing your own rule packs, trying them, applying them to stored sessions |
| [model-review.md](model-review.md) | The optional model stage that drops or redacts what regular expressions miss |
| [otlp.md](otlp.md) | OpenTelemetry: Claude Console destinations, Claude Code's own telemetry, and other OTLP/HTTP exporters |
| [datadog.md](datadog.md) | Polling Datadog LLM Observability for Datadog Trajectory's sessions |
| [s3-sync.md](s3-sync.md) | Polling a bucket other systems write transcripts to |
| [cursor-cloud.md](cursor-cloud.md) | Polling Cursor's Cloud Agents API for Cursor Cloud agents' sessions |
| [claude-compliance.md](claude-compliance.md) | Polling Anthropic's Compliance API for Claude's cloud sessions: project threads, Cowork in the cloud, Claude Tag |
| [../SECURITY.md](../SECURITY.md) | What seshi protects and what it does not, and how to report a vulnerability |

## Building on it

| Page | For |
|---|---|
| [formats.md](formats.md) | The transcript formats seshi reads, and the trace formats it writes and renders |
| [client.md](client.md) | `@dosu/seshi-client`, `@dosu/seshi-model`, the Python client (`seshi`), and the contract for other languages |
| [`spec/openapi.yaml`](../spec/openapi.yaml) | The HTTP API, route by route |
| [`spec/layout.md`](../spec/layout.md) | The object layout in the bucket: what readers may rely on |

## Working on seshi

| Page | For |
|---|---|
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | The repository layout, the checks, the goldens, commits |
| [seshi/design-decisions.html](seshi/design-decisions.html) | Every agreed decision; the IDs in these pages (B1.5) point into it |
| [seshi/build/](seshi/build/README.md) | How the decisions were built, branch by branch |
| [../brand/](../brand/README.md) | The Threadling brand: glyph, lockups, poses, colour tokens |
