# Seshi documentation

Seshi is a single binary containing the CLI, agent capture hooks, and HTTP server. It captures coding-agent sessions, redacts secrets, stores canonical traces in your own object storage, and indexes them for full-text search, SQL analytics, and AI agent access via MCP.

For a quick project overview and [supported agents](../README.md#supported-agents), see the [README](../README.md). These docs are published with full-text search and an interactive HTTP API reference at [docs.dosu.dev/seshi](https://docs.dosu.dev/seshi/).

## Get started

| Guide | Description |
|---|---|
| [Install Seshi](install.md) | Install via shell script, PowerShell, npm, GitHub releases, or Docker; supported platforms and checksum verification. |
| [Agent-guided setup](agent-setup.md) | Step-by-step instructions for a coding agent (`/seshi:setup` in Claude Code) to configure Seshi for solo or team use. |
| [Capture sessions](capture.md) | Capture hooks for Claude Code, Codex, Grok Build, OpenCode, pi, Copilot CLI, Factory Droid, Antigravity, and Devin CLI; status line, opt-out, and retraction. |
| [Capture in CI](ci.md) | Upload the sessions of agents a CI job runs: a write-only token, Seshi's GitHub Action, steps for other CI systems, and where each agent keeps its sessions. |
| [CLI reference](cli.md) | Command reference, flags, exit codes, authentication flows, invite links, and local sandbox mode. |
| [Import Amp threads](amp.md) | Capture Amp threads live with a plugin, or sync and import them into `seshi local` from a source checkout, on a schedule or by ID, and convert exports to ATIF. |

## Search and AI

| Guide | Description |
|---|---|
| [Search and SQL](search.md) | Full-text search syntax, filters, session listing, read-only SQL views, and SQLite or LanceDB indexing. |
| [MCP server](agents.md) | Expose `list_sessions`, `search`, `read_session`, and `sql` to coding agents with `seshi mcp`. |
| [Session costs](cost.md) | Token-based cost estimation across providers, where costs appear, and refreshing the pricing catalog. |

## Deploy and operate

| Guide | Description |
|---|---|
| [Server](server.md) | Run `seshi serve`, split API and worker roles, configure IdP authentication, manage access control, and deploy to production. |
| [Serverless mode](serverless.md) | Write directly from developer laptops to a shared bucket without running a server; IAM policies and mode switching. |
| [Configuration](config.md) | Complete reference for server (`seshi.toml`, `SESHI_*` environment variables, drop-ins, runtime config) and CLI settings. |
| [Fleet deployment (MDM)](fleet.md) | Roll out Seshi across managed laptops with Jamf Pro, Iru, Microsoft Intune, Workspace ONE, or Linux configuration management. |

## Security and privacy

| Guide | Description |
|---|---|
| [Redaction](redaction.md) | Built-in secret detection, custom TOML rule packs, sensitive-file withholding, testing, and backfilling stored sessions. |
| [Model review](model-review.md) | Optional LLM or decision-model stage to catch sensitive prose, PII, and off-policy sessions before storage. |

## Data sources

| Guide | Description |
|---|---|
| [OTLP ingest](otlp.md) | Ingest OpenTelemetry traces and logs from Claude Console destinations, Claude Code telemetry, and GenAI exporters. |
| [Datadog](datadog.md) | Poll Datadog LLM Observability for Datadog Trajectory sessions. |
| [S3 sync](s3-sync.md) | Poll an external S3, R2, GCS, or Azure bucket for session transcripts written by external harnesses. |
| [Cursor Cloud](cursor-cloud.md) | Poll Cursor's Cloud Agents API to capture cloud agent runs. |
| [Devin Cloud](devin-cloud.md) | Poll Devin's ACP endpoint to replay a member's Devin Cloud sessions. |
| [Claude Compliance API](claude-compliance.md) | Poll Anthropic's Enterprise Compliance API for Claude Projects, Cowork, and Claude Tag sessions. |

## Developers

| Guide | Description |
|---|---|
| [Trace formats](formats.md) | Supported input transcript formats, canonical `seshi/trace/1` storage, and on-read rendering (`seshi`, `letta`, `otlp`, `atif`). |
| [Client libraries](client.md) | TypeScript (`@dosu/seshi-client`, `@dosu/seshi-model`) and Python (`seshi`) SDKs, plus the contract for custom clients. |

## Architecture and repository

| Resource | Description |
|---|---|
| [Architecture diagram](architecture.svg) | End-to-end diagram covering laptop capture, the server pipeline, bucket storage, and readers. |
| [Docker Compose kit](../deploy/compose/README.md) | Production Docker Compose setup with local volumes or object storage and automatic HTTPS via Caddy. |
| [Docker Sandboxes kit](../deploy/sandbox/README.md) | Capture Claude Code and Codex running in `sbx` sandboxes, with examples and a guided demo. |
| [OpenAPI specification](../spec/openapi.yaml) | Complete HTTP API schema, route by route. |
| [Storage layout specification](../spec/layout.md) | Bucket object layout and invariants for direct readers. |
| [Security policy](../SECURITY.md) | Security model, boundaries, and vulnerability reporting. |
| [Contributing](../CONTRIBUTING.md) | Repository layout, test suites, golden files, and commit conventions. |
| [Design decisions](seshi/design-decisions.html) | Architectural decision log referenced by ID (for example, `B1.5`). |
| [Build log](seshi/build/README.md) | Branch-by-branch implementation notes. |
| [Brand guidelines](../brand/README.md) | Threadling glyph, lockups, expression poses, and color tokens. |
