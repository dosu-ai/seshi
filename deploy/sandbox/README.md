# seshi in Docker Sandboxes

This folder is a kit for [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) (`sbx`). Add
it to the stock `claude` or `codex` agent and every session the agent runs in the sandbox is
captured, redacted in the sandbox, and uploaded to your seshi server, the same way
`seshi capture install` does on a laptop.

```sh
sbx run claude --kit ./deploy/sandbox/seshi-sandbox-kit
```

`seshi-sandbox-kit/` is the kit, and `examples/` has an environment file for each agent.
[DEMO.md](DEMO.md) is a scripted walkthrough, and `demo.sh` runs and resets it.

You need `sbx` 0.54 or later, signed in with `sbx login` and with its network policy
initialized (`sbx policy init balanced`), on macOS 14 or later on Apple
silicon, Windows 11, or Ubuntu 24.04 with KVM. `sbx` brings its own runtime, so a published kit
needs nothing else. Building the kit from this folder (`--kit ./deploy/sandbox/seshi-sandbox-kit`)
uses your Docker's Buildx, with a builder that can export OCI images
([Building and testing it](#building-and-testing-it)). You also need a seshi server.
[deploy/compose/](../compose/README.md) runs one.

The `sbx` version decides where the upload token can live:

| Server | `sbx` 0.54 | `sbx` 0.55 and later |
| --- | --- | --- |
| On this machine, plain HTTP (`http://host.docker.internal:<port>`) | Token on the host, or signed in inside the sandbox | Signed in inside the sandbox ([Quick start](#quick-start)) |
| Elsewhere, HTTPS with a certificate the host trusts | Token on the host ([Keeping the token on the host](#keeping-the-token-on-the-host)) | Token on the host |

From 0.55, `sbx` puts a stored credential only on HTTPS requests. Over plain HTTP the server
gets the sandbox's placeholder, and sign-in fails with "does not accept that credential".

## Quick start

With the server kit running on this machine (it answers on `http://127.0.0.1:7200`), first bind
the kit's `seshi` credential to the server in `~/.config/sbx/credentials.yaml`
(`$XDG_CONFIG_HOME/sbx/credentials.yaml` when `XDG_CONFIG_HOME` is set; merge it into any
`bindings:` you already have):

```yaml
bindings:
  seshi:
    apiKey:
      domains: [localhost:7200]
```

No token is stored on the host for this, but the binding still matters: the kit declares the
`seshi` credential for `localhost:7200`, and without a binding `sbx` 0.55 strips the
`Authorization` header from every request to it, so seshi in the sandbox cannot sign in even
with a token of its own. Then create a sandbox with the kit, from a checkout of the release tag
you run the server from:

```sh
sbx create --name seshi-claude --kit ./deploy/sandbox/seshi-sandbox-kit claude ~/code/my-project
```

Then sign it in with a short-lived **device token** for a dedicated sandbox owner (for example
`you+sbx@example.com`, separate from your laptop identity, see [Credentials](#credentials)). The
token goes from the host's seshi straight into the sandbox, never through your shell history:

```sh
seshi login --server http://127.0.0.1:7200 --token -     # the admin token from `seshi admin init`
seshi tokens create device --owner you+sbx@example.com --expires 7d --json | jq -r .token |
  sbx exec -i seshi-claude -- seshi-sandbox login --server=http://host.docker.internal:7200
sbx exec seshi-claude -- seshi-sandbox status
sbx run --name seshi-claude
```

`seshi-sandbox login` signs in, checks that the server names the token's owner, and sends what
the sandbox already queued. The sign-in is kept in the sandbox: every later boot finds it and
keeps it. The device token is then stored in the sandbox (`~/.config/seshi/credentials.json`,
0600, owned by `agent`), where the agent can read it. That is the price of a server on plain
HTTP; [Credentials](#credentials) says what such a token can do, and how to keep it short.

Do the same for Codex with `codex` in place of `claude`. With an environment file, which
declares the binding itself and also tries a last flush when `sbx env rm` removes the sandbox:

```sh
sbx env run --detach deploy/sandbox/examples/claude.sbxenv.yaml
seshi tokens create device --owner you+sbx@example.com --expires 7d --json | jq -r .token |
  sbx exec -i seshi-claude -- seshi-sandbox login --server=http://host.docker.internal:7200
sbx env run deploy/sandbox/examples/claude.sbxenv.yaml
```

Sessions show up on the host with `seshi sessions ls` as soon as the agent finishes a turn. In
the sandbox, `seshi-sandbox status` checks that every detected agent's hooks are installed,
that capture is on, and that sign-in succeeded (exiting non-zero if any is broken), and
`seshi capture status` shows what was sent, what is queued, and why.

## Keeping the token on the host

For a server reached over HTTPS, the token can stay on the host: the sandbox sees a placeholder
in `SESHI_TOKEN`, and the proxy on the host replaces the `Authorization` header with the real
token, only on requests to `host`. Store the device token in `sbx` (never the org key):

```sh
sbx secret set seshi    # paste the device token
```

The first time, `sbx` may ask you to approve the `seshi` credential for `host`. Without that
approval it starts the sandbox with the credential withheld, and sign-in fails with "does not
accept that credential". To approve it ahead of time, for a script or CI, add the binding to
`sbx`'s `credentials.yaml` before creating the sandbox, as in the
[Quick start](#quick-start) but for this host:

```yaml
bindings:
  seshi:
    apiKey:
      domains: [seshi.example.com:443]
```

The example environment files declare the same binding for their `host`. Create the sandbox
after adding the binding. `sbx env rm` leaves an environment file's bindings in place.
`--prune-bindings` removes them too, and removes the whole `seshi` binding, including domains
you or another environment added to it.

```sh
sbx run claude --kit ./deploy/sandbox/seshi-sandbox-kit \
  --kit-arg server=https://seshi.example.com --kit-arg host=seshi.example.com:443
```

The proxy checks the server's certificate against the **host's** trust store, then presents a
certificate of its own to the sandbox. So the server needs a certificate the host trusts, such
as the public one Caddy gets in [deploy/compose/](../compose/README.md#https). A server on this
machine cannot use this path on 0.55: Caddy's own CA (`KIT_SITE_ADDRESS=localhost`) is not in
the host's trust store, and for `host.docker.internal` the proxy presents a certificate for
`localhost`, which seshi in the sandbox rejects. `sbx` 0.54 also puts the token on plain-HTTP
requests to a server on this machine.

> [!WARNING]
> **The device-token-only boundary depends on what you store under `seshi`.** The proxy injects
> whatever credential is stored as `seshi` into `Authorization: Bearer` on requests to `host`.
> Although `seshi-sandbox` refuses to sign in with an org key, a compromised agent inside the
> sandbox can still call the server directly with `X-Seshi-User` set to any owner if an org key
> is stored there, giving it access to every owner's sessions. Check what secrets are stored
> with `sbx secret ls` (and `sbx secret ls --sandbox <name>` for sandbox-scoped secrets), and
> replace `seshi` with a freshly minted device token if you are unsure.

The injected token is also visible to whatever `host` sends back: a server that echoed request
headers would hand it to the agent. Point `host` at your seshi server and nothing else.

## What the kit does

The kit lays two programs over the agent's image: `seshi`, the release this kit's version
names (downloaded from the GitHub release and verified against both the release's committed
SHA-256 digests in `seshi-sandbox-kit.dockerfile` and `SHA256SUMS` when the kit is built), and
`seshi-sandbox`, a small script that runs at these points:

- **When the sandbox is created**, `seshi-sandbox setup` runs `seshi capture install` for
  Claude Code and Codex after the agent's own setup has written its settings. Seshi's hooks go
  beside Docker's agent hooks, and Codex's `notify` program runs after seshi's. It sets
  `keychain = false` in `config.toml` to skip the one-time keychain migration check
  ([Credential storage](../../docs/config.md#credential-storage)), since a sandbox has no
  keychain. It then queries `seshi capture status --json` and prints one verdict line per agent
  (`hooks ok:` or `hooks MISSING:`).
- **Every time the sandbox boots**, `seshi-sandbox start` repeats the hook install, warns if
  `server` and `host` disagree, and ensures the sandbox is signed in to `server` with a device
  token for the recorded owner (keeping a valid existing sign-in, or signing in with
  `SESHI_TOKEN` with bounded retries over up to 15 minutes). Any non-device credential or sign-in
  to another server is signed out, `config.toml`'s default `server` is pinned to the checked
  server, any stale background uploader is stopped, and queued sessions are drained to that
  server. If the signed-in owner differs from the recorded sandbox owner, `start` refuses to
  overwrite the profile or drain the queue. It runs in the background and always exits 0 so an
  unreachable server never blocks sandbox startup.
- **When you sign in by hand**, `seshi-sandbox login --server=<url>` reads a device token on
  stdin, validates it in a temporary staging config directory before saving it, pins `server` as
  seshi's default, signs out of other servers, stops any running uploader, and drains the queue.
  If the token is not a device token, fails `whoami`, or belongs to a different owner than the
  recorded sandbox profile, `login` exits 1 without overwriting the existing sign-in or
  `config.toml`. Pass `--replace-owner` to switch owners explicitly after flushing or discarding
  the prior owner's pending sessions.
- **On demand**, `seshi-sandbox status` checks that every detected agent's hooks are installed,
  capture is on (not off or paused), `seshi whoami --server <server>` passes the device-token
  check for the recorded owner, the capture hooks' default sign-in (`config.toml` plus any
  `SESHI_SERVER` or `SESHI_MANAGED_CONFIG` override) targets the same server, and `logins.json`
  lists no sign-in to another server. It changes nothing and exits 0 only when all checks pass.
- **Before the sandbox is removed**, `seshi-sandbox flush` verifies capture-state ownership and
  runs the same sign-in checks as `status`. With `SESHI_SERVER` pinned to the recorded server, it
  sweeps all transcripts (`seshi upload --since 36500d --json`), stops any running uploader,
  drains the queue with `seshi daemon --once`, and sweeps again. It exits 0 only when nothing is
  queued, failed, permanently refused, held locally (such as `too short yet`), or skipped due to
  a read error. If a prior repair moved away from another server, `flush` names those servers
  and exits 1 until you run `seshi-sandbox flush --moved-ok`. See
  [Removing a sandbox](#removing-a-sandbox).

`setup` and `start` always exit 0: they print what went wrong, and the sandbox starts anyway.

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
seshi server and a sandbox without it cannot. Under `sbx`'s `balanced` policy a sandbox also
reaches the hosts that policy allows for development, such as package registries and GitHub.

- **A server on this machine.** Inside the sandbox, `localhost` is the sandbox itself, and the
  host is `host.docker.internal`. The proxy turns `host.docker.internal` into `localhost` before
  it connects, so the rule names `localhost:7200`. The server kit's default (port 7200 on
  127.0.0.1) works as it is, because the proxy connects from the host. For another port, set
  both `server` and `host`. Sign in inside the sandbox ([Quick start](#quick-start)).
  Loopback uses plain HTTP without TLS server authentication: if the seshi server is stopped,
  any other process on the host that binds `127.0.0.1:7200` receives the sandbox's uploads and
  its `Authorization` header when it retries. Use a short-lived, per-sandbox device token (or a
  dedicated server with HTTPS) to bound that exposure.
- **A server elsewhere.** Set `server=https://seshi.example.com` and `host=seshi.example.com:443`
  (or the server's custom port). Always include the port in `host` so both the network allow rule
  and credential injection are scoped to that port. The kit refuses plain `http://` for anything
  but `host.docker.internal`, because a token would cross the network in the clear.
  [deploy/compose/](../compose/README.md#https) puts Caddy in front of the server for HTTPS.

Write rules for `localhost:<port>`, never `host.docker.internal`: the proxy matches the address
after it rewrites it, so a rule on `host.docker.internal` is listed but not applied
([docker/sbx-releases#546](https://github.com/docker/sbx-releases/issues/546)). If a sandbox was
made without the kit's rule, add it by hand: `sbx policy allow network --sandbox <name>
localhost:7200`. `sbx policy log` shows what a sandbox reached and what was refused.

## Credentials

The kit supports **device tokens only**, either signed in inside the sandbox (`seshi-sandbox
login`) or kept on the host as the `sbx` credential `seshi` (HTTPS servers, [above](#keeping-the-token-on-the-host)).
`login` and `start` check what the server says the credential is (`GET /v1/me`, through
`seshi whoami`) and sign out of anything else, an admin or static token included, whether at
the server they sign in to or at seshi's default server, and of any sign-in to another server;
`status` and `flush` fail on one.
Everything the kit uploads goes to the server it checked: its own `seshi upload` and `seshi
daemon` run with `SESHI_SERVER` set to it, and it is the default the capture hooks upload to.

What someone in control of a sandbox with a device token can do while the sandbox runs:

- Upload sessions as that token's owner.
- List, read, and export that owner's own sessions.
- Change the visibility (`org` or `owner`) of that owner's own sessions.
- Retract sessions uploaded from this sandbox using the per-session retraction secret in
  `state.json`, whenever `capture.allow_retract` is enabled (the server default; set
  `capture.allow_retract = false` in the server's config file to disable retraction).

Device tokens carry `sessions:write` and cannot delete other sessions without their retraction
secret, read other owners' sessions, search across the org, or mint tokens.

Signed in inside the sandbox, the token itself is in the sandbox, so someone in control of it
can also copy the token and use it from anywhere that reaches the server until it expires or
you revoke it. Kept on the host, it is usable only through the proxy, and only while the
sandbox runs.

### Recommended practice

- **Use a dedicated per-sandbox owner** (for example `you+sbx@example.com` or
  `you+sbx-project@example.com`) rather than your main laptop owner. Because a device token can
  read, export, and change the visibility of its own owner's sessions, a separate owner ensures a
  compromised sandbox cannot read or alter your laptop's sessions.
- **Keep the token short-lived** (`--expires 1d` or `7d`) and revoke it when you are done with
  `seshi tokens revoke <id>`, whether or not it was ever in the sandbox.
- **Never store the org key in `sbx secret set seshi`, and never sign in with it.** See the
  [org-key warning above](#keeping-the-token-on-the-host): `seshi-sandbox` rejects org keys as a
  guardrail, but the host proxy still injects whatever secret is stored under `seshi` on every
  request to `host`.

Capture hooks and the uploader run as `agent`, the same user the AI agent runs as inside the
sandbox. A compromised or prompt-injected agent can disable capture (`seshi capture off`), edit
or remove hook entries, or change or drop queued transcripts before upload. The stock agent
images also give `agent` passwordless `sudo`, so it can replace `/usr/local/bin/seshi` and
`seshi-sandbox` themselves, including the `flush` that `flush && sbx rm` relies on: a
compromised agent can make `flush` report success with sessions left behind. Treat this kit as
best-effort session capture, not a tamper-proof security audit log.

## Removing a sandbox

The sandbox's disk survives `sbx stop` and a restart, and the startup hook sends what was
queued. `sbx rm` deletes it, with any session the uploader has not sent yet. Each finished turn
is uploaded within seconds, so what is at risk is the last turn, or everything while the server
is unreachable. Before flushing, finish the active agent turn and stop the agent from starting
new turns (a turn that finishes after `flush` and before removal can be lost). Then flush first
(as the `agent` user; `flush` refuses to run as another user such as `root`), and remove the
sandbox only if the flush succeeds:

```sh
sbx exec <name> -- seshi-sandbox flush && sbx stop <name> && sbx rm <name>
```

`sbx exec` starts a sandbox that has stopped, and from 0.55 `sbx rm` refuses a running sandbox
unless given `--force`, hence the `sbx stop`. `flush` verifies capture-state ownership and that
the signed-in `seshi whoami` profile (server URL and owner) matches the capture state, and
that the capture hooks' default sign-in is that same server, then, sending only there, runs
`seshi upload --since 36500d --json`, drains the queue with `seshi daemon --once`, then runs the
same upload again to see what is still held. It exits 1,
and the `&&` keeps the sandbox, if any session is still queued, held locally below the server's
minimum size filter (`too short yet`; `flush` lists held sessions, and you can run
`seshi capture off --session <id>` if you intentionally want to discard a short session before
removing the sandbox), skipped due to a read error, permanently refused by the server, or the
server cannot be reached.

It also exits 1 when the sign-in was ever repaired: a `seshi login` by hand had moved the
default, or left an admin token or a sign-in to another server, and a later `seshi-sandbox
login` or `start` signed it out. Sessions captured before that may have gone to the server it
names (or to this one as another owner), and nothing in the sandbox says which, so find them
there first. Then `seshi-sandbox flush --moved-ok` succeeds and clears the record.

`sbx rm` runs no step of its own before it deletes the sandbox. Only `sbx env rm` runs the
example environment files' `preRemove` flush, and that is a last try, not a guard: it runs after
you approve the removal, and if it fails, `sbx` warns and removes the sandbox anyway. Flush with
`sbx exec` before `sbx env rm` too. The `preRemove` step's own `sbx exec` starts a stopped
sandbox, and `sbx env rm` (0.55) then refuses to remove a running one ("stop it or re-run with
--force"), so `sbx stop` before it does not help. Finish the active agent turn and prevent new turns first, then let the flush decide and force
the removal:

```sh
sbx exec <name> -- seshi-sandbox flush && sbx env rm --force <file>
```

`sbx run --rm` removes the sandbox when the agent exits, with
no step in between, so don't use `--rm` for sessions you want kept.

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

`sbx` builds a kit from a folder with your Docker's Buildx, as an OCI image. A builder on the
`docker` driver without the containerd image store, such as OrbStack's default, cannot export
one, and `sbx` stops with "OCI exporter is not supported for the docker driver". Create a
`docker-container` builder once and name it when you run `sbx`:

```sh
docker buildx create --name sbx-kits --driver docker-container
BUILDX_BUILDER=sbx-kits sbx run claude --kit ./deploy/sandbox/seshi-sandbox-kit
```

To build and test the kit without `sbx`:

```sh
docker buildx build -f deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.yaml \
  -t seshi-sandbox-kit:dev deploy/sandbox/seshi-sandbox-kit/
sh scripts/sandbox-kit-smoke.sh
```

The build runs the kit's own digest-pinned frontend (`docker/sandbox-kit:3@sha256:…`), which
checks the descriptor. The smoke test needs no `sbx`: it builds a multi-platform (`amd64`/`arm64`)
OCI layout and verifies every platform manifest's descriptor annotation against
`seshi-sandbox-kit.yaml`, then overlays the kit onto a stand-in agent image and runs the hooks,
sign-in/repair paths, planted-secret redaction, and `flush` checks against the Compose kit. CI
runs it on every change with that change's `seshi` in place of the release.

Only a real sandbox can check the network rule, the credential proxy, and the hooks' trimmed
environment. Check those by hand when the kit changes (last checked with `sbx` 0.57.0):

1. Create a sandbox with the kit and the `seshi` binding, sign it in with `seshi-sandbox login`
   ([Quick start](#quick-start)), and run `sbx exec <name> -- seshi-sandbox status` (exits 0). Finish a
   turn, and see the session in `seshi sessions ls` on the host, redacted.
2. `sbx stop <name>`, then `sbx exec <name> -- seshi-sandbox status` exits 0 again, with nothing
   queued in `seshi capture status`: the boot kept the sign-in.
3. `sbx policy log` lists `localhost:7200` as allowed, and `sbx exec <name> -- curl -m 5
   https://example.com` is refused.
4. Against an HTTPS server with the token on the host: `sbx exec <name> -- printenv
   SESHI_TOKEN` prints a placeholder, not the token, and `seshi-sandbox status` exits 0.
5. Do the same with `codex`.
