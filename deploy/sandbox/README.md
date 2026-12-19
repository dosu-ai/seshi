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
  Claude Code and Codex, after the agent's own setup has written its settings. seshi's hooks go
  beside the hooks Docker's agent kits add for the desktop app, and Codex's `notify` program
  runs after seshi's. It also sets `keychain = false`, so credentials go in a 0600 file: a
  sandbox has no keychain. Afterwards it queries `seshi capture status --json` and prints one
  verdict line per agent (`hooks ok:` or `hooks MISSING:`), so a real hook-install failure is
  never masked by an unrelated exit status.
- **Every time the sandbox boots**, `seshi-sandbox start` repeats the install (the agent's own
  setup rewrites its settings when the sandbox is recreated) and warns immediately if `server`
  and `host` do not match. If the sandbox is already signed in to `server` (an earlier boot, or
  `seshi-sandbox login`), it keeps that sign-in. Otherwise it signs in with `SESHI_TOKEN`
  (`seshi login --token -`, device tokens only). A sign-in counts only when `seshi whoami
  --server <server>` (that server by name, whatever `SESHI_SERVER` or the CLI config say)
  then names an owner there and the credential is a device token (`identity.kind` `device`, an
  `identity.role` other than `admin`, and an `identity.scopes` list with nothing beyond
  `sessions:write`, `sessions:read` and `search`). The helper reads those fields by their place
  in the JSON, and a field that is missing, there twice, of the wrong type, or holding an escape
  counts against the sign-in. If not, it signs out of that server (`seshi logout --server
  <server>`, and no other), which removes the stored credential, so the uploader never sends sessions to some
  other listener on the port and the sandbox keeps nothing that can mint tokens or delete
  sessions. A sign-in to `server` made by hand with anything else (an admin token, say) is
  signed out the same way, and so is one at seshi's default server (`SESHI_SERVER`, else
  `server` in the CLI's `config.toml`), which a `seshi login` by hand moves to the server it
  signs in to. It records the signed-in server and owner beside the capture state, and makes
  that server seshi's default in `config.toml`, because the capture hooks' uploader sends to the
  default. It also signs out of every other server seshi keeps a sign-in for (the servers in
  `logins.json` beside `config.toml`): `SESHI_SERVER=<other> seshi login` stores one without
  touching `config.toml`, and a hook run with that variable would upload there. A background
  uploader a hook started keeps the server and credential it read when it started, so after a
  sign-in the helper keeps, any running one is stopped (after its pass) and the next hook starts
  one that reads them again. The uploader is the `/usr/local/bin/seshi` program itself
  (`/proc/<pid>/exe`), run as `seshi daemon` by the same user with the same state folder; a
  service's `seshi daemon --keep-alive`, a look-alike, or another user's is left alone. Each
  server the hooks may have sent sessions to before such a repair (a stray signed out, another
  sign-in removed, or the default moved away from it) is written down beside the capture state
  for `flush`. Its own `seshi daemon --once`, which sends what an earlier run left
  queued, runs with `SESHI_SERVER` set to the checked server. When it refuses a token, it puts `config.toml`'s
  `server` back as it was before the sign-in (or leaves none). It runs in the background, so
  an unreachable server never holds up the agent: each attempt is bounded by `timeout` (GNU
  coreutils, verified present in both stock `docker.io/sbx/claude` and `docker.io/sbx/codex`
  images; if `timeout` is absent on another base image, `seshi-sandbox` logs that once and
  still enforces the ~15-minute wall-clock deadline between tries), logging the first and last
  failure while sessions wait in the queue. If the server refuses the credential, it stops at
  once and says why: over `http://` on `sbx` 0.55 and later the token in `SESHI_TOKEN` is the
  proxy's placeholder, and the message says how to sign in inside the sandbox. `sbx exec <name> -- seshi-sandbox start
  --server=<url>` tries again by hand.
- **When you sign in by hand**, `seshi-sandbox login --server=<url>` reads a device token on
  stdin, signs out of anything at seshi's default server that is not a device token (before
  `seshi login` moves the default), signs in once with the same checks, makes that server the
  default and signs out of other servers the same way, stops a running uploader, and sends what
  is queued. If the sandbox profile already recorded another owner, both `start` and `login`
  refuse to overwrite it or drain queued sessions under the new owner; flush or discard pending
  sessions as the original owner first, or pass `--replace-owner` to `seshi-sandbox login` to
  switch owners explicitly. It exits non-zero if
  the sign-in fails; a token the server refuses is one it does not know, or one that has
  expired or been revoked, and the message says how to make a new one.
- **On demand**, `seshi-sandbox status` checks `seshi capture status --json` for each detected
  agent's hooks and for capture being on (not turned off with `seshi capture off`, and not
  paused), and makes the same sign-in check as `start`, for the server and owner the helper last
  signed in with (recorded beside the capture state): `seshi whoami --server <server>` must name
  that owner, and the credential must be a device token. Then it checks the sign-in the capture
  hooks use: `seshi whoami --json` with no `--server` (and, when `SESHI_SERVER` or
  `SESHI_MANAGED_CONFIG` is set, again without them, for `config.toml`'s `server`) must be that
  same server, with a device token, and `logins.json` must list no sign-in to another server. Server URLs match
  when they differ only by a trailing slash; the same server under another URL (its IP address
  for its host name, say) is another sign-in to seshi, and fails. It exits 0 only when all
  detected agents have hooks installed, capture is on, and those checks pass; it changes
  nothing, so a credential it refuses stays until you sign out (or the next boot signs it out).
- **Before the sandbox is removed**, `seshi-sandbox flush` verifies that the current user owns
  the capture state, makes the same sign-in checks as `status` for the server the capture state
  records (a device token for the recorded owner there, and the hooks' default sign-in the same
  server, and no sign-in to another), warns if hooks are missing, and then, with `SESHI_SERVER`
  set to that server, runs `seshi upload --since 36500d --json` (every transcript the agents
  wrote, however old, so one no hook queued is not missed; failing on a non-zero
  exit or any refused upload), stops any running background uploader, and exits 0 only when a full
  `seshi daemon --once` pass left nothing queued or failed, and a second `seshi upload` after that
  pass finds nothing permanently refused or held locally (such as a short session `too small yet`
  for the server's filter). If `login` or `start` ever repaired the sign-in, it names each server
  the hooks may have sent sessions to before that, and exits 1 until `flush --moved-ok` says you
  know. See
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

| Credential | What someone in control of the sandbox can do while the sandbox runs |
| --- | --- |
| A device token | Upload sessions as that token's owner; **list, read, and export** that owner's own sessions; **change the visibility** (`org` / `owner`) of that owner's own sessions; and **retract** sessions uploaded from this sandbox (tombstoning them with the per-session retraction secret kept in `state.json`, whenever `capture.allow_retract` is enabled — the server default; set `capture.allow_retract = false` in the server's main config file to disable retraction). Device tokens carry `sessions:write` and cannot delete other sessions without their retraction secret, read other owners' sessions, search across the org, or mint tokens |

Signed in inside the sandbox, the token itself is in the sandbox, so someone in control of it
can also copy the token and use it from anywhere that reaches the server until it expires or
you revoke it. Kept on the host, it is usable only through the proxy, and only while the
sandbox runs.

**Recommended practice:**

- **Use a dedicated per-sandbox owner** (for example `you+sbx@example.com` or
  `you+sbx-project@example.com`) rather than your main laptop owner. Because a device token can
  read, export, and change the visibility of its own owner's sessions, a separate owner ensures a
  compromised sandbox cannot read or alter your laptop's sessions.
- **Keep the token short-lived** (`--expires 1d` or `7d`) and revoke it when you are done with
  `seshi tokens revoke <id>`, whether or not it was ever in the sandbox.
- **Never store the org key in `sbx secret set seshi`, and never sign in with it.** Org-key mode
  is omitted from this kit, and `seshi-sandbox` always signs in with `seshi login --token -`
  (without `X-Seshi-User`), which the server rejects for an org key with exit 5. However, that
  check is only a guardrail against misconfiguration, **not** an enforcement boundary: because
  the `sbx` host proxy injects whatever secret is stored under `seshi` on every request to
  `host`, a compromised or prompt-injected agent can send its own requests with `X-Seshi-User`
  set to any owner, read every owner's sessions (including owner-only ones), upload as anyone,
  and change visibility — and the org key cannot be revoked per sandbox. Check which `seshi`
  secrets exist with `sbx secret ls` (and `sbx secret ls --sandbox <name>` for sandbox-scoped
  secrets); because `sbx` does not print secret values back, overwrite `seshi` with
  `sbx secret set seshi` using a fresh device token if there is any doubt about what was stored.

**Trust boundary (not a tamper-proof audit trail):** capture hooks and the uploader run as
`agent`, the same user the AI agent runs as inside the sandbox. A compromised or prompt-injected
agent can disable capture (`seshi capture off`), edit or remove hook entries, or modify/drop
queued transcripts before upload. The stock agent images also give `agent` passwordless `sudo`,
so it can replace the root-owned `/usr/local/bin/seshi` and `seshi-sandbox` themselves,
including the `flush` that `flush && sbx rm` relies on: a compromised agent can make `flush`
report success with sessions left behind. Treat this kit as best-effort session capture, not a
tamper-proof security audit log.

## Removing a sandbox

The sandbox's disk survives `sbx stop` and a restart, and the startup hook sends what was
queued. `sbx rm` deletes it, with any session the uploader has not sent yet. Each finished turn
is uploaded within seconds, so what is at risk is the last turn, or everything while the server
is unreachable. Before flushing, finish the active agent turn and stop the agent from starting
new turns (a turn that finishes after `flush` and before removal can be lost). Then flush first
(as the `agent` user — `flush` refuses to run as another user such as `root`), and remove the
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
minimum size filter (`too small yet` — `flush` lists held sessions; run
`seshi capture off --session <id>` if you intentionally want to discard a tiny session before
removing the sandbox), permanently refused by the server, or the server cannot be reached.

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
checks the descriptor. The smoke test needs no `sbx`. It builds a multi-platform (`amd64`/`arm64`)
OCI layout and checks every platform manifest's descriptor annotation against
`seshi-sandbox-kit.yaml`, then lays the kit over a stand-in agent image with the settings
Docker's agent kits write and the shared skills folders mounted read-only. Then it runs both hooks
against the server kit, checks `seshi-sandbox status` (including with capture off or paused),
signs in both ways (`start` with `SESHI_TOKEN`, and `login` with a token on stdin, which a boot
then keeps), refuses a listener that is not a seshi server (in `status` too, after a sign-in
by hand), signs out of and removes an admin token however it was signed in, explains a refusal
by where the token came from, plants a fake GitHub token in a
Claude Code session, and checks that the session arrives with the token already redacted in
the sandbox. It also checks that `flush` refuses root and mismatched same-uid profiles, fails on
held (`too small yet`) sessions, fails while the server is stopped, fails on permanently refused
sessions, and succeeds once everything is uploaded, and that org-key sign-in is refused. CI runs
it on every change, with that change's seshi in place of the release.

Only a real sandbox can check the network rule, the credential proxy and the hooks' trimmed
environment. Check those by hand when the kit changes (last checked with `sbx` 0.55.0):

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
