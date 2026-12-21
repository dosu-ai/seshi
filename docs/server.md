# Server

`seshi serve` is the HTTP server your team's laptops upload to. It removes secrets from each session, stores the result in your bucket, and answers searches. All it needs is a bucket. There is no database to run.

You may not need one. In [serverless mode](serverless.md), each laptop writes to the shared bucket itself. Run a server when you want any of these:

- Laptops that hold no bucket keys
- Redaction that a laptop can't skip
- Company sign-in, and private sessions that stay private
- One search index for the whole team
- Sessions from [other sources](server-jobs.md#sources), such as Datadog, OpenTelemetry, or Cursor Cloud

## Run a server

1. [Install Seshi](install.md) on the machine that will run the server.

2. Create a config and the first credentials. This writes `./seshi.toml` and prints an admin token and an org key once, so save both.

   ```sh
   seshi admin init --store s3://acme-sessions/seshi --region us-east-1
   ```

   To try it without a bucket, use a folder, as in `--store file:///var/lib/seshi`. If you already have a config, run `seshi admin init --config seshi.toml` instead.

3. Check the config, then start the server. It listens on port 7200.

   ```sh
   seshi config check --config seshi.toml
   seshi serve
   ```

   ```text
   roles: api, worker (instance …); jobs: heartbeat, retention, assembler, search-index, sweep
   seshi 0.63.0 listening on …, storing sessions in … (deployment …); accepting the org key, seshi tokens (config …)
   ```

4. Check that it answers:

   ```sh
   curl http://localhost:7200/healthz
   ```

   ```json
   {"ok":true,"version":"0.63.0"}
   ```

5. Put HTTPS in front of it, then connect a laptop. Run this in a terminal, and it asks for the org key.

   ```sh
   seshi login --server https://seshi.acme.com
   seshi capture install
   ```

> [!WARNING]
> `seshi serve` speaks plain HTTP, and clients send it tokens and session text that may not be redacted yet. Always put a proxy or load balancer that handles TLS in front of it.

The first time a server starts on an empty bucket, it writes a marker there, and stops if it can't. Later starts only read the marker, unless you use static tokens. So after you change the bucket's credentials, upload a session to check that writes work.

## Settings to start with

Only the bucket is required. A team server usually sets a few more.

| Setting | Environment variable | What it does |
| --- | --- | --- |
| `store.url` | `SESHI_STORE__URL` | Required. The bucket, as `s3://bucket/prefix`, `r2://bucket/prefix`, `az://container/prefix`, `gs://bucket/prefix`, or `file:///path` |
| `store.region`, `store.endpoint`, `store.account_id`, `store.account_name` | `SESHI_STORE__REGION`, … | How to reach the bucket. Which ones you need [depends on the provider](server-deploy.md#connect-to-cloud-storage) |
| `store.credentials.*` | `SESHI_STORE__CREDENTIALS__ACCESS_KEY_ID`, … | The bucket's keys. Leave them out to use the machine's cloud role |
| `auth.oidc.*` or `auth.github.*` | `SESHI_AUTH__OIDC__ISSUER`, `SESHI_AUTH__GITHUB__CLIENT_ID`, … | [Sign-in](server-access.md#set-up-sign-in) through your identity provider, Google Workspace, or GitHub |
| `auth.session_keys.*` | `SESHI_AUTH__SESSION_KEYS__K1` | Required for sign-in. Signs session tokens, and needs at least 32 characters |
| `auth.org_key.enabled` | `SESHI_AUTH__ORG_KEY__ENABLED` | `true` by default. Set it to `false` once everyone signs in |
| `redaction.packs` | `SESHI_REDACTION__PACKS` | Your own [redaction rules](redaction-rules.md), added to the built-in ones |
| `server.listen` | `SESHI_SERVER__LISTEN` | The address to listen on. `:7200` by default |

Seshi doesn't read `PORT`. If your platform sets it, pass the port with `--listen` or `SESHI_SERVER__LISTEN`.

[Configuration](config.md) lists every setting, and [`seshi.example.toml`](../seshi.example.toml) is a template with comments.

### Where the server reads its config

A flag wins over an environment variable, and an environment variable wins over the file. `seshi serve` uses the first file it finds:

1. The one you name with `--config`
2. The one named in `SESHI_CONFIG`
3. `./seshi.toml`
4. `/etc/seshi/seshi.toml`

Only `seshi serve` picks up `./seshi.toml` by itself. For every other command that works on the server's bucket, pass `--config seshi.toml`.

Seshi doesn't load `.env` files. If you work from a source checkout, `bun start` loads one for you. Copy [`.env.example`](../.env.example) to start.

## Roles and background work

One process does two jobs by default.

| Role | What it does | How many to run |
| --- | --- | --- |
| `api` | Answers HTTP requests | As many as you need |
| `worker` | Runs background jobs, such as reading Datadog and cleaning up storage | Exactly one |

To split them, start each process with `--roles api` or `--roles worker`, or set `server.roles`. A process with only the worker role answers `/healthz` and `/readyz` and nothing else.

A second worker doesn't corrupt data, but the two repeat each other's work. `seshi workers status` tells you when it sees more than one.

[Background work](server-jobs.md) lists the jobs, how to check on them, and how to run them from cron.

## Deploying

Seshi publishes a container image, a Helm chart, a Docker Compose kit, and OpenTofu modules. [Deploying seshi](../deploy/README.md) compares them and helps you pick one.

Whichever you use:

- Run one worker, and never scale it to zero.
- Let proxies and load balancers wait at least 120 seconds for a response.
- Point the liveness check at `/healthz`, never at `/readyz`.
- Keep the search index on a disk if you can. The server rebuilds it from the bucket if it is lost.

[Deploy the server](server-deploy.md) covers images, health checks, shutdown, scaling, and cloud storage.

## What happens to a session

Every session takes the same path, whether a laptop uploads it or the worker reads it from a source.

1. The server converts the agent's log to one common format.
2. It [removes secrets](redaction.md) and sensitive tool output.
3. It drops sessions that are too short to be useful, and works out what is new since the last upload.
4. If you set up [model review](model-review.md), a model can allow, redact, or drop the upload.
5. It writes the result to your bucket.

The server never stores the original log. What it writes to the bucket is already redacted, in a [documented layout](../spec/layout.md) that other tools can read without the server.

## Next steps

| Guide | What it covers |
| --- | --- |
| [Deploy the server](server-deploy.md) | Images, health checks, timeouts, scaling, and bucket credentials for each cloud. |
| [Sign-in and access](server-access.md) | Tokens, sign-in with your identity provider, Google, or GitHub, and who can read what. |
| [Background work](server-jobs.md) | Worker jobs, sources, cron, and checking the bucket. |
| [Use the HTTP API](http-api.md) | Upload and read sessions from your own code. |
| [Configuration](config.md) | Every setting, and how to change one without a restart. |
