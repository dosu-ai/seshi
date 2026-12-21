# Seshi documentation

Seshi saves the sessions of your team's coding agents in storage you own. It removes the secrets it recognizes first, and then you and your agents can search what was said and done. The command line, the capture hooks, and the server are all one program, `seshi`.

The [README](../README.md) has a short tour and the [supported agents](../README.md#supported-agents). To read these pages with search and an API reference, go to [docs.dosu.dev/seshi](https://docs.dosu.dev/seshi/).

## Get started

| Guide | Description |
|---|---|
| [Install Seshi](install.md) | Install the `seshi` command, then verify, upgrade, or remove it. |
| [Local sandbox](local-sandbox.md) | Try Seshi on your own machine with sample data, or use it in your tests. |
| [Sign in](sign-in.md) | Join your team's server, sign in and out, and see where your credentials are kept. |
| [Agent-guided setup](agent-setup.md) | Exact steps for a coding agent that sets up Seshi for you or your team. |
| [CLI reference](cli.md) | Every command for capturing, reading, and sharing sessions, with its options and exit codes. |

## Capture

| Guide | Description |
|---|---|
| [Capture sessions](capture.md) | Connect your coding agents, and see how a session gets from your machine to your store. |
| [Supported agents](capture-agents.md) | What Seshi installs for each coding agent, and how that agent behaves. |
| [Choose what to capture](capture-rules.md) | Turn capture off for a session, folder, or repository, pause it, share a session, or take one back. |
| [Status line and uploads](uploads.md) | What the status line means, and what to do when an upload waits. |
| [Upload past sessions](backfill.md) | Send the sessions from before you installed Seshi, or send one again. |
| [Check a session](doctor.md) | Find out why a session is missing or incomplete, and explore stored sessions in your browser. |
| [Claude Code cloud sessions](claude-code-cloud.md) | Capture sessions that run on claude.ai/code, for an organization or one repository. |
| [Grok Build](grok-build.md) | Capture the editor and CLI that used to be Cursor, with tool results and token usage. |
| [Amp threads](amp.md) | Capture Amp threads as you work, or import the ones you already have. |
| [Capture in CI](ci.md) | Upload the sessions that agents run in GitHub Actions and other CI systems. |

## Search and AI

| Guide | Description |
|---|---|
| [Search and SQL](search.md) | Find a session by what was said or done in it, list recent ones, and read the part you need. |
| [Query with SQL](sql.md) | Count and compare across sessions, with tables, examples, and limits. |
| [MCP server](agents.md) | Let your coding agent look through past sessions while it works. |
| [Session costs](cost.md) | How Seshi estimates cost from token counts, and where the prices come from. |
| [How the index works](search-index.md) | What Seshi indexes, how soon a new session shows up, and when the index rebuilds. |
| [Shared index (LanceDB)](search-lancedb.md) | Keep one search index in object storage for every instance of your server. |
| [SQL on LanceDB](sql-lancedb.md) | Turn on SQL for a shared index, give it a read-only credential, and let members use it. |

## Deploy and operate

| Guide | Description |
|---|---|
| [Server](server.md) | Run a Seshi server for your team, and choose the settings to start with. |
| [Deploy the server](server-deploy.md) | What the server needs from any platform, such as images, health checks, timeouts, and bucket access. |
| [Sign-in and access](server-access.md) | Set up sign-in, manage tokens, and decide who can read which sessions. |
| [Background work](server-jobs.md) | Check on the worker's jobs and sources, run them from cron, and check the bucket for damage. |
| [Roll out with MDM](fleet.md) | Install Seshi on every developer's machine with Jamf, Iru, Intune, or another tool. |
| [Admin command reference](cli-admin.md) | Commands that run a server, manage access, and look after stored sessions. |

## Serverless mode

| Guide | Description |
|---|---|
| [Serverless mode](serverless.md) | Share a bucket with your team without running a server. |
| [Laptops](serverless-laptops.md) | Which stores and keys a laptop can use, how search works, and what runs in the background. |
| [AWS permissions](serverless-aws.md) | IAM policies to copy for the members and admins of a serverless bucket. |
| [Manage the bucket](serverless-admin.md) | Change the settings every laptop follows, set up review keys, and delete sessions. |
| [Switch modes](serverless-migrate.md) | Move between serverless mode and a server, and keep every session. |

## Configuration

| Guide | Description |
|---|---|
| [Configuration overview](config.md) | Where settings come from, how to check and reload them, and where each one is documented. |
| [Server settings](config-server.md) | The server's address, who can sign in, upload limits, short sessions, and how long records are kept. |
| [Storage](config-store.md) | Connect Seshi to Amazon S3, Cloudflare R2, Azure Blob Storage, or Google Cloud Storage. |
| [Sources](config-sources.md) | Every setting for sessions the server imports itself, such as from Datadog or a bucket. |
| [Capture rules](config-capture.md) | Keep repositories out of Seshi for everyone, or store their sessions without tool calls. |
| [Model review settings](config-review.md) | Every setting for review policies, models, providers, and thresholds. |
| [Search settings](config-search.md) | Settings for the search index, a shared LanceDB index, and SQL queries. |
| [Change a running server](config-shared.md) | Add settings with drop-in files, or keep them in the bucket and change them through the API. |
| [CLI config](config-cli.md) | Settings on your own machine for capture, labels, credentials, repository rules, and serverless mode. |

## Security and privacy

| Guide | Description |
|---|---|
| [Redaction](redaction.md) | What Seshi removes before it stores a session, what it can miss, and how to apply new rules. |
| [Redaction rules](redaction-rules.md) | Write, test, and load rules for your own secrets, files, and commands. |
| [Model review](model-review.md) | Have a language model check sessions before they are stored, and see what is sent to it. |
| [Choose a review model](model-review-tuning.md) | Test a review policy, use a decision model, and compare providers, results, and cost. |

## Data sources

| Guide | Description |
|---|---|
| [OpenTelemetry](otlp.md) | Import conversations from Claude Console, Claude Code, Devin CLI, or any app that sends OpenTelemetry. |
| [Datadog](datadog.md) | Import coding sessions that Datadog Trajectory sends to LLM Observability. |
| [S3 and other buckets](s3-sync.md) | Import transcripts that another tool writes to S3, R2, Azure, Google Cloud, or a folder. |
| [Cursor Cloud Agents](cursor-cloud.md) | Import runs of Cursor Cloud Agents through Cursor's API. |
| [Devin Cloud](devin-cloud.md) | Import the sessions each person runs in Devin Cloud, with their access token. |
| [Claude Enterprise](claude-compliance.md) | Import Cowork, Claude Tag, and project sessions through Anthropic's Compliance API. |

## Developers

| Guide | Description |
|---|---|
| [Trace formats](formats.md) | The session files Seshi reads, what it stores, and the formats it can export. |
| [Use the HTTP API](http-api.md) | Read, search, and follow sessions on a server from your own code. |
| [Upload through the API](http-api-upload.md) | Send sessions to a server from your own code, in full or in parts. |
| [Client libraries](client.md) | Upload, read, search, and follow sessions from TypeScript or Python. |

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
