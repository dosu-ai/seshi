# Threat model

For Anthropic's OSS Scanner, which reads this before it scans seshi. What seshi promises is in
[SECURITY.md](../SECURITY.md); this file says how that applies to a scan and how we rate findings.
Where the two disagree, SECURITY.md is right, except on what an org key holder can read: there, go by
"The org key is trust, not identity" below.

## What this project does and where untrusted input enters

Seshi collects the sessions of coding agents (Claude Code, Codex, Cursor and others), removes
secrets from them, stores them in a bucket and lets people search them. Transcripts hold source
code, command output and, before redaction, credentials. `apps/seshi` is one binary with three
parts:

- **The server** (`seshi serve`) takes uploads from many people and serves sessions back under
  per-owner access rules. It holds the bucket's credentials. It speaks plain HTTP behind a TLS proxy.
- **The laptop side**: hooks that run on every agent turn, a background uploader that redacts and
  sends, and the CLI, the MCP server (`seshi mcp`) and a local web page (`seshi explore`) that read
  sessions back.
- **Serverless mode**: no server; each laptop runs the same pipeline and writes to the bucket itself.

Treat these as hostile:

| Input | Where it enters |
| --- | --- |
| Any HTTP request, with no credential, a wrong one, or a valid one used past its scope | `packages/ts/api/src/app.ts`, `packages/ts/auth` |
| Uploaded transcripts and their fields (ids, labels, claims, offsets), gzip and NDJSON bodies | `app.ts`, `packages/ts/formats`, `packages/ts/pipeline`, `integrations/*/src` |
| OTLP requests, protobuf and JSON | `packages/ts/api/src/otlp`, `packages/ts/formats/src/spans` |
| Search queries and SQL statements | `packages/ts/search`, `packages/ts/search/sql`, `packages/ts/search/lance` |
| ID tokens, GitHub tokens, invites | `packages/ts/auth` |
| Stored sessions when someone else reads them: in a terminal, in `seshi explore`, over MCP | `apps/seshi/src` (`cli`, `explore`, `mcp`) |
| A repository someone cloned: its `.git` files, `.seshi/config.toml`, file names and symlinks | `packages/ts/capture` |
| What a hook is given, and agents' own logs and databases | `packages/ts/capture`, `integrations/*/src` |
| In serverless mode, the bucket's shared `config/` as each laptop reads it | `apps/seshi/src/serverless`, `packages/ts/config/src/shared.ts` |
| Other web pages and local processes calling the loopback servers | `apps/seshi/src/explore/server.ts`, `apps/seshi/src/local/server.ts`, `apps/seshi/src/account/oidc.ts` |
| Answers from sources (Datadog, S3, Cursor, Devin, Anthropic) and from review models | `packages/ts/sources`, `packages/ts/review`, `integrations/*/src` |

Trusted: whoever writes the server's config and rule packs, holders of an admin token, the identity
provider, and the user a laptop belongs to. A service token that reads sees every session by design.

## Components that matter most / least

Most, in this order:

1. Who may do what: `packages/ts/auth`, the routes in `packages/ts/api`, and the write rules in
   `packages/ts/pipeline/src/stages.ts` and `pipeline.ts`.
2. Every read path applying the same rule: sessions, listings, change feeds, search, SQL, reviews and
   exports, for `owner` visibility, deleted sessions and owner aliases.
3. Redaction before anything is stored, logged or sent to a model: `packages/ts/redact`,
   `packages/ts/pipeline`, `packages/ts/review`.
4. The SQL sandbox: the statement checks, the views and the worker processes.
5. The laptop side, above all what a cloned repository or a stored session can make it do.
6. Credentials at rest: `apps/seshi/src/account`, `packages/ts/config/src/sealed.ts`, `packages/ts/store`.

Less, and still in scope: the Python client (`packages/py/client`), the Cursor extension, the GitHub
Action (`action.yml`, `scripts/github-action`), the install scripts (`scripts/install`) and `deploy/`.

Least: `site/` (the documentation site, not installed in this image), `docs/seshi/` (design notes and
spikes), `tests/`, and the other `scripts/`, which only maintainers and CI run.

## How to exercise it

In the image `.oss-scanner/Dockerfile` builds, in `/src`, as root. None of it needs a network.

```sh
bun run typecheck
bun run test                                  # everything; about 12 minutes on two CPUs
bun run test packages/ts/auth tests/api       # some files or folders
bun run test:sql-fuzz                         # SQL checks and views, on SQLite and DuckDB; a few minutes
bun run scenarios:process                     # real server, uploader and hooks, killed midway; about 1 min
(cd packages/py/client && uv run --offline pytest)
```

`bun run seshi <command>` runs the CLI from source. The compiled binaries are in
`dist/release/bin/`: `linux-x64/seshi` (laptops), `linux-x64-server/seshi` (LanceDB search) and
`linux-x64-server-sql/seshi` (LanceDB, with SQL on DuckDB).

A server with two members and a folder as its bucket, where `bob` must not see `alice`'s private
session:

```sh
mkdir -p -m 700 /tmp/seshi && cat > /tmp/seshi/seshi.toml <<'TOML'
[store]
url = "file:///tmp/seshi/store"
[search]
path = "/tmp/seshi/index"
[filter]
enabled = false            # the fixtures are shorter than the default minimum
[auth]
org_key = { enabled = false }
[auth.tokens]
alice = "alice-token-0123456789"
bob = "bob-token-0123456789"
TOML
chmod 600 /tmp/seshi/seshi.toml
bun run seshi admin init --config /tmp/seshi/seshi.toml     # prints an admin token
bun run seshi serve --config /tmp/seshi/seshi.toml --listen 127.0.0.1:7200 > /tmp/seshi/log 2>&1 &
until curl -fsS http://127.0.0.1:7200/healthz; do sleep 1; done

{ echo '{"format":"claude-code","session_id":"s1","visibility":"owner"}'
  cat integrations/claude-code/testdata/transcripts/claude-basic.claude-code.jsonl
} | curl -sS http://127.0.0.1:7200/v1/sessions -H 'Authorization: Bearer alice-token-0123456789' \
  -H 'Content-Type: application/x-ndjson' --data-binary @-
S='http://127.0.0.1:7200/v1/sessions/claude-code/s1/events?owner=alice'
curl -sS "$S" -H 'Authorization: Bearer alice-token-0123456789'   # the session
curl -sS "$S" -H 'Authorization: Bearer bob-token-0123456789'     # 404 not_found
```

Fixture transcripts are in `integrations/*/testdata`, every route is in `spec/openapi.yaml`, and the
stored layout is in `spec/layout.md`. Sign-in through an identity provider and cloud buckets need a
network; `packages/ts/auth/src/*.test.ts` and `packages/ts/store/src/*.test.ts` use local stand-ins.

Skipped here: tests against live S3, Azure and GCS buckets, tests that need a user other than root,
Windows, macOS or PowerShell, and a test with a real agent.

These can fail without a bug. The first depends on the file system, the others on timing. The SQL test
fails on most runs with two CPUs, even alone, and passes with four; the other two pass alone or on an
idle machine:

- `scripts/github-action/action.test.ts`, "when it can't copy the runner's config at the end", when
  `/tmp` is on btrfs
- `packages/ts/search/src/service.test.ts`, "when the index catches up between two polls"
- `packages/ts/search/sql/src/sql-hostile.test.ts`, "with several statements per worker"
  (`sql_timeout`)
- `scenarios:process`, `02-uploader-killed-after-commit.yaml`, on two CPUs

A good report starts from one of the inputs above and shows the effect on a running server or CLI,
or in a test. Say which credential the attacker holds and which settings differ from the defaults.

## How you rate severity

Rate by what an attacker gains and what they must already hold.

**Critical**
- Reading, changing or deleting other people's sessions with no credential.
- Getting an admin's rights, a token for someone else, a session token's signing key or the bucket's
  credentials, from no credential or any non-admin one.
- Running code on the server or on a laptop from hostile input: an upload, a query, a cloned
  repository, a stored session, the shared `config/`.

**High**
- A valid credential going past its scopes: a member reading another owner's `owner` sessions; a
  write-only device or service token reading anyone else's; a service token that writes, writing as
  another source; the org key deleting a session without its retraction secret, or changing one
  whose owner was verified. Members reading each other's `org` sessions is ordinary sharing. That
  includes the device token an invite gives on a server without an identity provider, which carries
  `sessions:read` and `search`.
- SQL that reaches rows, files or settings its caller may not, or that writes.
- Raw text stored, logged or sent to a model without the redaction pass running on it, or a
  transcript that switches redaction off for other content.
- Stored credentials (login, source, review or identity provider) disclosed to someone not entitled to them,
  or sent to an endpoint the config does not name.
- A web page reading sessions through `seshi explore` or `seshi local`, or script in a stored
  session running there.

**Medium**
- A secret that still reaches the bucket in a shape the built-in rules say they cover, or in a
  provider's known key format they lack.
- One unauthenticated request, or a few small ones, that crash the server, hang it or exhaust its memory.
- Learning that a private session exists, or its metadata but not its content.
- A revoked token that works after the 30-second cache, or a session token after its hour.

**Low**
- Denial of service that needs a valid credential, or only slows the server down.
- A secret in a shape [docs/redaction.md](../docs/redaction.md#what-the-rules-can-miss) already says
  gets through.
- Hardening with no demonstrated effect.

A bug that needs an admin token, or write access to the server's config, is low
unless it gives more than those already do.

## Anything to leave alone

These are decisions we documented, not vulnerabilities. A way past the limits stated with them is one.

- **The org key is trust, not identity.** While it is on (the default), its holder can state any
  username, and so write as that person and read their sessions, private ones included
  ([docs](../docs/server-access.md#choose-how-people-sign-in)). It must not delete without a session's
  retraction secret, change a session whose owner was verified, run SQL, or act as an admin or service.
- **Serverless mode trusts laptops.** Each holds a bucket key, and the bucket's permissions are the
  only roles. The checks on the shared `config/` must hold: no files on the laptop, no literal
  secrets, no laptop's key sent anywhere but its provider.
- **A reader with a key to the bucket** sees every session.
- **The server sees text before redaction, over plain HTTP** that a proxy must wrap in TLS.
- **CLI credentials are in a plaintext file** only the user can read, unless they choose the keychain.
- **`auth.oidc.client_secret` is public**: `GET /v1/auth/config` gives it to anyone, for providers that
  require one from installed apps. The GitHub client secret must not leave the server.
- **Session tokens last up to an hour** after a person's other tokens are revoked.
- **SQL can lag the index**: for about a minute it can return a session just made private or deleted.
- **Deleting leaves what the bucket's versioning keeps**, and copies readers already made.
- **Stored sessions are untrusted text.** That a model reading one over MCP may follow instructions in
  it is not a seshi bug; a tool returning more than its caller may read is.

Test fixtures hold made-up secrets on purpose. Report a bug in a dependency only if seshi's use of it
is reachable from the inputs above.
