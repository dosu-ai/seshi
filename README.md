<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/lockup/seshi-lockup-dark-outlined.svg">
  <img src="brand/lockup/seshi-lockup-light-outlined.svg" alt="seshi" width="272" height="80">
</picture>

**Seshi is an open source toolkit for capturing, redacting, storing, and analyzing coding agent sessions.** It works across agents and environments within your infrastructure.

## Who is Seshi for?

Teams that want to get the most out of coding agents. Agent sessions are incredibly rich with information. In many ways they are the new PR. They tell you how work was done, what decisions were made, what went wrong, etc.

Seshi is the easiest way for teams to create a secure shared session store for building downstream applications like

- Token usage and spend insights
- Shared memory layer
- Team decision log
- Measuring agent friction
- and much much more.

## Why Seshi?

- **One format for every coding agent.** Capture sessions from Claude Code, Codex, Grok Build,
  OpenCode, pi, Oh My Pi, Gemini CLI, and Datadog Trajectory ([supported agents](#supported-agents)). Normalize everything into a common format and
  export as OpenTelemetry spans or ATIF. Extend support with
  [your own integrations](integrations).
- **Local and cloud agents.** Collect sessions from developer machines, cloud sandboxes, and eval
  harnesses through native integrations, OpenTelemetry, Datadog LLM Observability, or S3.
- **Your data, your storage.** Store sessions in AWS S3, Cloudflare R2, any compatible object
  store with conditional writes, or a local folder. Your storage is the source of truth, with an
  open, [documented layout](spec/layout.md) that any tool can read.
- **Redaction by default.** Remove secrets before they're stored. Customize redaction rules and
  LLM-based redaction to fit your needs.
- **Privacy and control.** Keep sessions private or share them with your organization. Disable
  capture for individual sessions, folders, or repositories, with automatic retraction of
  disabled sessions.
- **Your identity provider.** Authenticate with Okta, Microsoft Entra, any OIDC provider, or a
  shared organization key. Tokens are scoped, hashed, and revocable.
- **Search across sessions.** Find exactly what agents said and did, including prompts,
  responses, tool calls, file paths, and commands.

## How is this different from agent observability tools?

LLM observability tools trace the agents you build. Seshi keeps the sessions of the agents you
build with.

- **A different audience.** Observability is for teams shipping LLM products and debugging them
  in production. Seshi is for teams using coding agents to get work done.
- **Built for coding agents.** Hooks in the agents on each laptop and syncs from cloud agents with skills to allow developers to toggle capture on/off whenever they want.
- **You own the data.** Sessions live in your bucket, in an open layout that can be read without
  Seshi.
- **Kept as long as you want.** Observability tools keep traces for a retention window, often a
  few weeks. Seshi keeps sessions until you delete them.
- **Works alongside them.** Seshi reads OpenTelemetry and syncs Datadog LLM Observability, and
  writes sessions back out as OpenTelemetry spans.

## Getting started

```sh
curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh   # macOS, Linux
npm i -g @dosu/seshi                                                                       # or with npm
```

On Windows: `irm https://github.com/dosu-ai/seshi/releases/latest/download/install.ps1 | iex`.
[docs/install.md](docs/install.md) has the platforms, options and checksums. Rolling it out to a
whole team's machines with an MDM (Jamf, Iru, Intune, Workspace ONE)? See
[docs/fleet.md](docs/fleet.md).

### Let your coding agent set it up

Ask your agent to do it. It asks a few questions (just you or a team, server or serverless, where
sessions are stored, how people sign in), runs the commands, and keeps you in the loop for
sign-in and for every change to your agents' settings, without secrets passing through it.

- **Claude Code**: `/plugin install seshi --marketplace dosu-ai/seshi`, then `/seshi:setup`.
- **Codex, Grok Build or any other agent**: *"Follow
  https://github.com/dosu-ai/seshi/blob/main/docs/agent-setup.md to set up seshi."*

### Try it in under a minute (private local sandbox)

Start a private, loopback-only local dev sandbox (`127.0.0.1:7300`) running the real Seshi HTTP API, OTLP receiver, SQLite search index, and browser UI with a redacted, priced sample session. Nothing outside `~/.local/share/seshi/local` is changed (no agent hooks, no keychain, no `~/.config/seshi` edits):

```sh
seshi local                                              # foreground sandbox + browser UI on :7300
seshi local up -d --ephemeral --seed none                # throwaway background sandbox for tests/CI
seshi local seed --count 200 --secrets --wait            # generate 200 priced multi-agent sessions
seshi local push ./fixtures/ --repo acme/app --wait      # push local transcripts into the sandbox
eval "$(seshi local env --otel)"                         # point CLI, SDKs, curl and OTLP at :7300
seshi local search "pool timeout"
seshi local down --rm                                    # stop and delete the sandbox
```

### Run it locally

When you are ready to capture real sessions into a local folder or your own bucket without a server,
run `seshi setup --local` to preview changes, then `seshi setup --local --yes` (which writes a separate local store at `~/.local/share/seshi/store`,
or keeps the bucket you already configured once it checks seshi can write there). It then offers
to make your past sessions searchable at once: it counts the last 30 days on your machine, sends
nothing unless you say yes, stores them private to you, and shows them with a search when done
(`--backfill 30d` in scripts, `--backfill all` for every past session, `--no-backfill` to skip). Or configure a bucket explicitly:

```sh
seshi init --serverless --url file:///Users/alice/seshi   # or s3://bucket/prefix (with --region), r2://bucket/prefix (with --account-id), az://container/prefix (with --account-name), gs://bucket/prefix
seshi capture install --dry-run    # preview agent hook changes first
seshi capture install              # hooks into every agent found on this machine
seshi upload --since 30d --dry-run # count the last 30 days of those agents' sessions, then drop --dry-run
seshi upload --all --dry-run       # or every past session, however old
seshi sessions ls
seshi search flaky checkout test
```

From then on each session is uploaded as it goes. Claude Code's status line says
`Session Capture ◉` while a session is captured; `/session-capture` (`$session-capture` in Codex) turns it off or on
for the session you are in, and `/session-capture share` (or `unshare`) shares it with the team, in
every agent below that captures live.

To let a coding agent list, search, read and query those sessions itself, add seshi as an MCP server
([docs/agents.md](docs/agents.md)): `claude mcp add --scope user seshi -- seshi mcp`, then ask it: *"Use seshi MCP to identify repetitive human feedback and agent friction in my sessions"*.

### Run it for a team

There are two modes.

**1. Server (recommended).** One server holds the bucket's access (an IAM role or keys); laptops
hold only a revocable Seshi credential. It adds identity-provider sign-in, redaction a laptop
cannot skip, one shared search index, and the OpenTelemetry, Datadog and S3 sources.

```sh
# on the server: writes a starter seshi.toml naming the bucket, then prints the first admin
# token, the org key (once each) and the commands for you and each member
seshi admin init --store s3://acme-sessions/seshi --region us-east-1
seshi config check --config seshi.toml   # every problem at once, with where each value came from
seshi serve                              # listens on :7200; put TLS in front
```

```sh
# an admin, for each teammate: prints a single-use link and the one command to send them
seshi invite alice
```

```sh
# each teammate runs the command they were sent: it installs seshi, signs them in and hooks
# up their agents; past sessions are uploaded only if they say yes
curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh -s -- --join 'https://seshi.acme.com/join#seshi_…'
```

The container image is `ghcr.io/dosu-ai/seshi` ([docs/server.md](docs/server.md#deploying)):
[deploy/compose/](deploy/compose/README.md) runs it with Docker Compose, and the Helm chart
[`oci://ghcr.io/dosu-ai/charts/seshi`](deploy/helm/seshi)
runs it on Kubernetes. For agents that run in Docker Sandboxes,
[deploy/sandbox/](deploy/sandbox/README.md) is a kit that captures them there.

**2. Serverless.** Nothing to run: each laptop runs the pipeline and writes its own folder of a
shared bucket with its own key. Use it when the team trusts its laptops
([docs/serverless.md](docs/serverless.md) says what needs a server).

```sh
seshi init --serverless --url s3://acme-seshi/seshi --region us-east-1 --admin   # an admin, once
seshi init --serverless --url s3://acme-seshi/seshi --region us-east-1 --owner alice   # each member, with their own key
seshi capture install
```

Everything else is in [docs/](docs/README.md), also published with search and the HTTP API's
reference at [docs.dosu.dev/seshi](https://docs.dosu.dev/seshi/).

## How it works

![How a session moves through seshi: agent hooks and the uploader on the developer laptop, the seshi serve API, pipeline and worker, the bucket, and the readers](docs/architecture.svg)

## Supported agents

| Client | Live capture | Capture state shown in | Turn off or on, or share, in the session | Upload its session files |
|---|:-:|---|---|:-:|
| Claude Code, including the Claude desktop app | ✓ | Status line; a chip in the desktop app | `/session-capture` | ✓ |
| Codex CLI | ✓ | A notice when the session starts | `$session-capture` | ✓ |
| Copilot CLI (preview) | ✓ | Status line | `/session-capture` | ✓ |
| Antigravity CLI (preview) | ✓ | Status line | `/session-capture` | ✓ |
| Devin CLI (preview) | ✓ | `/session-capture status` (Devin shows no hook output) | `/session-capture` | ✓ |
| Factory Droid CLI (preview) | ✓ | Status line | `/session-capture` | ✓ |
| Grok Build editor (formerly Cursor) | ✓ | Status bar extension | `/session-capture`, or a click on the status bar | ✓ |
| Grok Build CLI (formerly Cursor CLI) | ✓ | Status line | `/session-capture` | ✓ |
| xAI's grok CLI (preview) | ✓ | Status line | `/session-capture` | ✓ |
| OpenCode (1.x and 2.x) | ✓ | Beside the prompt; a notice when the session starts | `/session-capture` | ✓ |
| pi | ✓ | Footer | `/session-capture` | ✓ |
| Oh My Pi (preview) | ✓ | Footer | `/session-capture` | ✓ |
| OpenClaw | — | — | — | ✓ |
| Gemini CLI (its JSONL log since v0.39, and the JSON before) | — | — | — | ✓ |

Grok Build is Cursor's new name. Its editor and CLI keep their settings in `~/.cursor`, which is
where seshi installs their hooks. The grok CLI is a separate program, xAI's `grok` command, and
keeps its own in `~/.grok`.

### Cloud and managed agents

| Agent | Supported | How |
|---|:-:|---|
| Claude Managed Agents, and Messages API calls | ✓ | A Claude Console [OpenTelemetry destination](docs/otlp.md) |
| The CLIs above that seshi captures, in your own sandboxes, CI or eval harnesses | ✓ | `seshi capture install` in the sandbox, [seshi's GitHub Action or an upload step in CI](docs/ci.md), or transcripts written to a bucket an [S3 source](docs/s3-sync.md) polls |
| Any agent that writes OpenTelemetry GenAI spans | ✓ | The [OTLP endpoint](docs/otlp.md) |
| Cursor Cloud Agents | ✓ | A [Cursor Cloud source](docs/cursor-cloud.md) polls Cursor's Cloud Agents API with a Cursor API key |
| Amp (preview) | ✓ | `seshi capture install amp` adds a plugin that captures each thread when a turn ends; [sync or import selected IDs](docs/amp.md) to backfill older threads or ones started elsewhere |
| Devin Cloud | ✓ | A [Devin Cloud source](docs/devin-cloud.md) per member replays their sessions through Devin's ACP endpoint with their personal access token |
| Codex cloud, GitHub Copilot coding agent | — | |

A new agent is an [integration](integrations).

## Roadmap

- [x] Cursor Cloud Agents through Cursor's API (F7, [docs](docs/cursor-cloud.md))
- [x] Tool results in Grok Build transcripts (from `postToolUse`)
- [x] Devin Cloud sessions through Devin's ACP endpoint ([docs](docs/devin-cloud.md))
- [x] A Python SDK for the seshi API ([`packages/py/client`](packages/py/client), [docs](docs/client.md#python-seshi))
- [ ] Publishing the Grok Build status bar extension on Open VSX (it is built and attached to each
      release)

## Development

```sh
bun install
bun run test
bun run typecheck
bun run check
bun run seshi -- --help     # the binary, from source
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the repository layout and what a change needs, and
[RELEASING.md](RELEASING.md) how releases are cut. The decisions behind the design are
in [docs/seshi/design-decisions.html](docs/seshi/design-decisions.html).

## License

[MIT](LICENSE).
