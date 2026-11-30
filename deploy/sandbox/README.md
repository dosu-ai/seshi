# seshi in Docker Sandboxes

This folder is a kit for [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) (`sbx`). Add
it to the stock `claude` or `codex` agent and every session the agent runs in the sandbox is
captured, redacted in the sandbox, and uploaded to your seshi server, the same way
`seshi capture install` does on a laptop.

```sh
sbx run claude --kit ./deploy/sandbox/seshi-sandbox-kit
```

`seshi-sandbox-kit/` is the kit, and `examples/` has an environment file for each agent.
[DEMO.md](DEMO.md) is a scripted walkthrough, and `demo.sh` runs and resets it. You need `sbx`, signed in with `sbx login`, on
macOS 14 or later on Apple silicon, Windows 11, or Ubuntu 24.04 with KVM. Docker Desktop is not
needed. You also need a seshi server. [deploy/docker/](../docker/README.md) runs one.

## Quick start

With the server kit running on this machine (it answers on `http://127.0.0.1:7200`), mint a
short-lived **device token** for a dedicated sandbox owner (for example `you+sbx@example.com`,
separate from your laptop identity — see [Credentials](#credentials)):

```sh
seshi login --server http://127.0.0.1:7200 --token -     # the admin token from `seshi admin init`
seshi tokens create device --owner you+sbx@example.com --expires 7d
```

Store it in `sbx`. It stays on the host and never enters a sandbox:

```sh
sbx secret set seshi    # paste the device token (never the org key)
```

> [!WARNING]
> **The device-token-only boundary depends on what you store under `seshi`.** The `sbx` host proxy
> injects whatever credential is stored as `seshi` into `Authorization: Bearer` on requests to
> `host`. Although `seshi-sandbox` refuses to sign in with an org key, a compromised agent inside
> the sandbox can still call the server directly with `X-Seshi-User` set to any owner if an org
> key is stored there — giving it access to every owner's sessions. Check what secrets are stored
> with `sbx secret ls` (and `sbx secret ls --sandbox <name>` for sandbox-scoped secrets), and
> replace `seshi` with a freshly minted device token if you are unsure.

Then start an agent with the kit, from a checkout of the release tag you run the server from:

```sh
sbx run claude --kit ./deploy/sandbox/seshi-sandbox-kit
sbx run codex --kit ./deploy/sandbox/seshi-sandbox-kit
```

The first time, `sbx` asks you to approve the `seshi` credential for `localhost:7200`. Without
that approval it starts the sandbox with the credential withheld, and sign-in fails with "does
not accept that credential". To approve it ahead of time, for a script or CI, add the binding to
`~/.config/sbx/credentials.yaml` before creating the sandbox:

```yaml
bindings:
  seshi:
    apiKey:
      domains: [localhost:7200]
```

The example environment files declare the same binding. A binding added after the sandbox was
created does not apply to it: create the sandbox again.

Or use an environment file, which also tries a last flush when the sandbox is removed:

```sh
sbx env run deploy/sandbox/examples/claude.sbxenv.yaml
```

Sessions show up on the host with `seshi sessions ls` as soon as the agent finishes a turn. In
the sandbox, `seshi-sandbox status` checks that every detected agent's hooks are installed and
sign-in succeeded (exiting non-zero if either is broken), and `seshi capture status` shows what
was sent, what is queued, and why.

## What the kit does

The kit lays two programs over the agent's image: `seshi`, the release this kit's version
names (downloaded from the GitHub release and verified against both the release's committed
SHA-256 digests in `seshi-sandbox-kit.dockerfile` and `SHA256SUMS` when the kit is built), and
`seshi-sandbox`, a small script that runs at four points:

- **When the sandbox is created**, `seshi-sandbox setup` runs `seshi capture install` for
  Claude Code and Codex, after the agent's own setup has written its settings. seshi's hooks go
  beside the hooks Docker's agent kits add for the desktop app, and Codex's `notify` program
  runs after seshi's. It also sets `keychain = false`, so credentials go in a 0600 file: a
  sandbox has no keychain. Afterwards it queries `seshi capture status --json` and prints one
  verdict line per agent (`hooks ok:` or `hooks MISSING:`), so a real hook-install failure is
  never masked by an unrelated exit status.
- **Every time the sandbox boots**, `seshi-sandbox start` repeats the install (the agent's own
  setup rewrites its settings when the sandbox is recreated), warns immediately if `server` and
  `host` do not match, signs in to the server with `SESHI_TOKEN` (`seshi login --token -`, device
  tokens only), records the signed-in server and owner beside the capture state, and sends what an
  earlier run left queued. It runs in the background, so an unreachable server never holds up the
  agent: each attempt is bounded by `timeout` (GNU coreutils, verified present in both stock
  `docker.io/sbx/claude` and `docker.io/sbx/codex` images; if `timeout` is absent on another base
  image, `seshi-sandbox` logs that once and still enforces the ~15-minute wall-clock deadline
  between tries), logging the first and last failure while sessions wait in the queue. If the
  server refuses the credential (for example if an org key was stored), it stops at once and says
  so. `sbx exec <name> -- seshi-sandbox start --server=<url>` tries again by hand.
- **On demand**, `seshi-sandbox status` checks `seshi capture status --json` for each detected
  agent and runs `seshi whoami`. It exits 0 only when all detected agents have hooks installed
  and sign-in succeeds.
- **Before the sandbox is removed**, `seshi-sandbox flush` verifies that the current user owns
  the capture state and that the signed-in `seshi whoami` profile (server URL and owner) matches
  it, warns if hooks are missing, runs `seshi upload --since 30d --json` (failing on a non-zero
  exit or any refused upload), stops any running background uploader, and exits 0 only when a full
  `seshi daemon --once` pass left nothing queued, failed, permanently refused, or held locally
  (such as a short session `too small yet` for the server's filter). See
  [Removing a sandbox](#removing-a-sandbox).

`setup` and `start` always exit 0: they print what went wrong, and the sandbox starts anyway.
In particular, `sbx` mounts the shared skills folders read-only, so `seshi` releases before
[#59](https://github.com/dosu-ai/seshi/pull/59) (including `0.33.0`) print an `EROFS` skill error
and exit 1 from `seshi capture install` after writing the hooks. `seshi-sandbox setup` logs that
exit and verifies each agent's hooks via `seshi capture status --json` so sandbox creation still
succeeds and capture works; a clean exit 0 from `seshi capture install` needs a `seshi` release
containing #59.

## The kit's arguments

| Argument | Default | What it is |
| --- | --- | --- |
| `server` | `http://host.docker.internal:7200` | The server's URL, as the sandbox reaches it. `https://` for any server not on this machine |
| `host` | `localhost:7200` | The server as the sandbox's proxy sees it (`host:port`, e.g. `localhost:7200` or `seshi.example.com:443`): the network rule and where the token goes |
| `version` | this release | The seshi release to install. It is a build argument, fixed when the kit is built |

Pass them with `--kit-arg`, or in an environment file's `kits[].args` (always include the port in
`host`, such as `:443` for HTTPS):

```sh
sbx run claude --kit ./deploy/sandbox/seshi-sandbox-kit \
  --kit-arg server=https://seshi.example.com --kit-arg host=seshi.example.com:443
```

## Reaching the server

A sandbox's network is closed except for what a rule allows, and every connection goes through a
proxy on the host. The kit adds one rule, for `host`, so a sandbox with the kit can reach your
seshi server and a sandbox without it cannot.

- **A server on this machine.** Inside the sandbox, `localhost` is the sandbox itself, and the
  host is `host.docker.internal`. The proxy turns `host.docker.internal` into `localhost` before
  it connects, so the rule names `localhost:7200`. The server kit's default (port 7200 on
  127.0.0.1) works as it is, because the proxy connects from the host. For another port, set
  both `server` and `host`.
  Note that loopback uses plain HTTP without TLS server authentication: if the seshi server is
  stopped, any other process on the host that binds `127.0.0.1:7200` will receive the
  proxy-injected `Authorization: Bearer` header when the sandbox retries (inherent to loopback
  HTTP). Use a short-lived, per-sandbox device token (or run TLS on a dedicated server) to bound
  that exposure.
- **A server elsewhere.** Set `server=https://seshi.example.com` and `host=seshi.example.com:443`
  (or the server's custom port). Always include the port in `host` so both the network allow rule
  and credential injection are scoped to that port. The kit refuses plain `http://` for anything
  but `host.docker.internal`, because the proxy puts the real token on each request.
  [deploy/docker/](../docker/README.md#https) puts Caddy in front of the server for HTTPS.

Write rules for `localhost:<port>`, never `host.docker.internal`: the proxy matches the address
after it rewrites it, so a rule on `host.docker.internal` is listed but not applied
([docker/sbx-releases#546](https://github.com/docker/sbx-releases/issues/546)). If a sandbox was
made without the kit's rule, add it by hand: `sbx policy allow network --sandbox <name>
localhost:7200`. `sbx policy log` shows what a sandbox reached and what was refused.

## Credentials

The kit supports **device tokens only** and asks `sbx` for a credential named `seshi`. The
sandbox sees a placeholder in `SESHI_TOKEN`, and `seshi login --token -` stores that placeholder.
When seshi calls the server, the proxy replaces the `Authorization` header with the real token,
and only for `host`.

| Credential | What someone in control of the sandbox can do through the proxy while the sandbox runs |
| --- | --- |
| A device token | Upload sessions as that token's owner; **list, read, and export** that owner's own sessions; **change the visibility** (`org` / `owner`) of that owner's own sessions; and **retract** sessions uploaded from this sandbox (tombstoning them with the per-session retraction secret kept in `state.json`, whenever `capture.allow_retract` is enabled — the server default; set `capture.allow_retract = false` in the server's main config file to disable retraction). Device tokens carry `sessions:write` and cannot delete other sessions without their retraction secret, read other owners' sessions, search across the org, or mint tokens |

**Recommended practice:**

- **Use a dedicated per-sandbox owner** (for example `you+sbx@example.com` or
  `you+sbx-project@example.com`) rather than your main laptop owner. Because a device token can
  read, export, and change the visibility of its own owner's sessions, a separate owner ensures a
  compromised sandbox cannot read or alter your laptop's sessions.
- **Keep the token short-lived** (`--expires 1d` or `7d`) and revoke it when you are done with
  `seshi tokens revoke <id>`. The raw token never enters the sandbox, so removing the sandbox
  also cuts off its proxy access.
- **Never store the org key in `sbx secret set seshi` — the device-token-only boundary depends on
  what you store.** Org-key mode is omitted from this kit, and `seshi-sandbox` always signs in
  with `seshi login --token -` (without `X-Seshi-User`), which the server rejects for an org key
  with exit 5. However, that check is only a guardrail against misconfiguration, **not** an
  enforcement boundary: because the `sbx` host proxy injects whatever secret is stored under
  `seshi` on every request to `host`, a compromised or prompt-injected agent can send its own
  requests with `X-Seshi-User` set to any owner, read every owner's sessions (including
  owner-only ones), upload as anyone, and change visibility — and the org key cannot be revoked
  per sandbox. Check which `seshi` secrets exist with `sbx secret ls` (and
  `sbx secret ls --sandbox <name>` for sandbox-scoped secrets); because `sbx` does not print
  secret values back, overwrite `seshi` with `sbx secret set seshi` using a fresh device token if
  there is any doubt about what was stored.

The credential is optional: without it the kit still installs the hooks, sessions queue, and you
can sign in by hand with `sbx exec -it <name> -- seshi login --server <url> --token -`. That
stores a real credential in the sandbox, so use a short-lived device token for a dedicated
sandbox owner for that too.

**Trust boundary (not a tamper-proof audit trail):** capture hooks and the uploader run as
`agent`, the same user the AI agent runs as inside the sandbox. A compromised or prompt-injected
agent can disable capture (`seshi capture off`), edit or remove hook entries, or modify/drop
queued transcripts before upload. Treat this kit as best-effort session capture, not a
tamper-proof security audit log.

## Removing a sandbox

The sandbox's disk survives `sbx stop` and a restart, and the startup hook sends what was
queued. `sbx rm` deletes it, with any session the uploader has not sent yet. Each finished turn
is uploaded within seconds, so what is at risk is the last turn, or everything while the server
is unreachable. Flush first (as the `agent` user — `flush` refuses to run as another user such as
`root`), and remove the sandbox only if the flush succeeds:

```sh
sbx exec <name> -- seshi-sandbox flush && sbx rm <name>
```

`sbx exec` starts a sandbox that has stopped. `flush` verifies capture-state ownership and that
the signed-in `seshi whoami` profile (server URL and owner) matches the capture state, runs
`seshi upload --since 30d --json`, and drains the queue with `seshi daemon --once`. It exits 1,
and the `&&` keeps the sandbox, if any session is still queued, held locally below the server's
minimum size filter (`too small yet` — `flush` lists held sessions; run
`seshi capture off --session <id>` if you intentionally want to discard a tiny session before
removing the sandbox), permanently refused by the server, or the server cannot be reached.

The example environment files also run the flush as a `preRemove` step. That is a last try,
not a guard: `sbx env rm` runs it after you approve the removal, and if it fails, `sbx` warns
and removes the sandbox anyway. Flush with `sbx exec` before `sbx env rm` too. `sbx run --rm`
removes the sandbox when the agent exits, with no step in between, so don't use `--rm` for
sessions you want kept.

## Codex

Docker's `codex` agent runs Codex with its own sandbox off (`sandbox_mode =
"danger-full-access"`), because the Docker sandbox is the boundary. seshi captures Codex through
its `notify` program, which Codex runs outside any sandbox of its own, so nothing needs
configuring. If you turn Codex's sandbox back on, `seshi capture off` and `on` typed as a shell
command fail with EPERM, because they write seshi's state folder outside the workspace. Type
`$session-capture off` as a message of its own instead: seshi's hook does it before Codex sees
it.

## The published kit

Each release also publishes the kit as `ghcr.io/dosu-ai/seshi-sandbox-kit:X.Y.Z` (and `X.Y`,
`latest`), for both arm64 and amd64. `sbx` takes kits from Docker Hub only until you allow the
kit's repository:

```sh
sbx settings set kit.allowedSources '["docker.io/","ghcr.io/dosu-ai/seshi-sandbox-kit"]'
sbx run claude --kit ghcr.io/dosu-ai/seshi-sandbox-kit:X.Y.Z@sha256:<digest>
```

Prefer pinning a digest (`@sha256:<digest>`, looked up with
`docker buildx imagetools inspect ghcr.io/dosu-ai/seshi-sandbox-kit:X.Y.Z`) rather than a mutable
tag alone. The `kit.allowedSources` setting replaces the whole list, so keep any sources you
already had.

## Building and testing it

```sh
docker buildx build -f deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.yaml \
  -t seshi-sandbox-kit:dev deploy/sandbox/seshi-sandbox-kit/
sh scripts/sandbox-kit-smoke.sh
```

The build runs the kit's own digest-pinned frontend (`docker/sandbox-kit:3@sha256:…`), which
checks the descriptor. The smoke test needs no `sbx`. It builds a multi-platform (`amd64`/`arm64`)
OCI layout and checks every platform manifest's descriptor annotation against
`seshi-sandbox-kit.yaml`, then lays the kit over a stand-in agent image with the settings
Docker's agent kits write and the shared skills folders mounted read-only. Then it runs both hooks
against the server kit, checks `seshi-sandbox status`, plants a fake GitHub token in a Claude Code
session, and checks that the session arrives with the token already redacted in the sandbox. It
also checks that `flush` refuses root and mismatched same-uid profiles, fails on held (`too small
yet`) sessions, fails while the server is stopped, fails on permanently refused sessions, and
succeeds once everything is uploaded, and that org-key sign-in is refused. CI runs it on every
change, with that change's seshi in place of the release.

Only a real sandbox can check the network rule, the credential proxy and the hooks' trimmed
environment. Check those by hand when the kit changes (with `sbx` 0.54 they all hold):

1. `sbx run claude --kit ./deploy/sandbox/seshi-sandbox-kit`, run `sbx exec <name> --
   seshi-sandbox status` (exits 0), finish a turn, and see the session in `seshi sessions ls` on
   the host.
2. `sbx exec <name> -- printenv SESHI_TOKEN` prints a placeholder, not the token.
3. `sbx policy log` lists `localhost:7200` as allowed, and `sbx exec <name> -- curl -m 5
   https://example.com` is refused.
4. Do the same with `codex`.
5. `sbx stop <name>`, `sbx run <name>`, and `sbx exec <name> -- seshi-sandbox status` exits 0
   with nothing queued in `seshi capture status`.
