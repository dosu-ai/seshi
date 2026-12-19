# Demo: capturing agents in Docker Sandboxes

About ten minutes in one terminal, the same every time. A dedicated demo seshi server runs on
this machine (its own Compose project, `seshi-demo-<run id>`, on `127.0.0.1:17200`, isolated
from any real server on `7200`), and Claude Code runs in a sandbox that carries the seshi kit. The audience sees the
agent's session arrive on the server with its secret redacted. The sandbox's network stays
closed except for the model, the seshi server the kit allows, and the development hosts `sbx`'s
`balanced` policy allows (package registries and GitHub, for example): other sites and other
ports on this machine are refused.

`demo.sh` beside this file runs the whole thing. It starts from scratch, drives Claude for you,
and waits for Enter between scenes so you can talk.

## Once per machine

You need `sbx` 0.54 or later signed in (`sbx login`) with its network policy initialized
(`sbx policy init balanced`), Docker with Buildx, `jq`, and `seshi`
(`curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh`). `sbx`
builds the kit from this folder with Buildx: on OrbStack, or any builder on the `docker` driver
without the containerd image store, create a `docker-container` builder and export
`BUILDX_BUILDER` ([README.md](README.md#building-and-testing-it)). Sign Claude in once
in any sandbox (`sbx run claude`, then `/login`, then `/exit`). `sbx` keeps that sign-in, and
every later sandbox starts signed in.

In the terminal you will present from:

```sh
eval "$(/opt/homebrew/bin/brew shellenv)"        # Homebrew's sbx and jq, on macOS
export PATH="$HOME/.local/bin:$PATH"              # where install.sh puts seshi
```

## Run it

```sh
~/seshi-demo/deploy/sandbox/demo.sh               # wherever the checkout is
```

Press Enter to move to the next scene.

| Scene | On screen | Say |
| --- | --- | --- |
| 0. Starting from scratch | Last demo run cleared; a fresh demo server (`seshi-demo-<run id>`) on `127.0.0.1:17200` | Nothing is left over from a previous run, and any real seshi server on port 7200 is untouched. |
| 1. The definition | The environment file, then `sbx env plan` | One file: an agent, the seshi kit, and the server. Docker shows what the sandbox gets before it exists, including the one network rule the kit adds and the binding that lets seshi's own sign-in through. |
| 2. Create the sandbox | The sandbox is created, seshi in it signs in with a short-lived device token, then `seshi-sandbox status` from inside it | Creating it hooked seshi into Claude Code. One sign-in, and every later boot keeps it. |
| 3. Claude handles a secret | The prompt with a fake GitHub token made for this run, then Claude's tool calls and reply | The agent put a GitHub token in a file and in its transcript. |
| 4. The session arrives | One line per session on the server, with its redaction count | Each finished turn is captured, redacted inside the sandbox, then uploaded. |
| 5. The session seshi captured | The session read back from the server as a transcript, each `[redacted:...]` in yellow | This is what the team gets: the whole session, without the secret. |
| 6. The secret stayed in the sandbox | `.env` in the sandbox beside the server's redaction counts; the token found 0 times | The secret is where the agent put it. It never reached the team's store. |
| 7. The upload token | `seshi whoami` in the sandbox: the demo owner, its role and scopes | A device token for a demo-only owner, for one day: it uploads, and reads only its own sessions. With an HTTPS server the token could stay on the host instead; `sbx` 0.55 adds a host-held token to HTTPS requests only. |
| 8. The network | `403` for example.com and port 17201, `200` for seshi on 17200 | Other hosts are refused, even the next port on the same host. |
| 9. Remove the sandbox | The flush, the removal (only if flush succeeded) with the binding the demo added, and the session still listed on the server | Removing a sandbox deletes its disk, so seshi sends what is queued first. The sandbox is gone; its sessions are not. |

The fake token never appears on screen, whole or in part; the sandbox and the server checks use
it, the display shows `ghp_********`.

## Again, and after

Run `demo.sh` again for the next audience: it clears the last demo run first. `demo.sh reset`
clears it when you're done.

Each run picks a random run id and names everything it makes after it: the Compose project
`seshi-demo-<run id>`, the sandbox `seshi-claude-demo-<run id>`, and a folder
`~/.seshi-demo/run-<run id>` for the server's config, the demo's own seshi login and its logs.
It writes each one to `~/.seshi-demo/run.env` as it makes it, with the id `sbx` gave the
sandbox, and the `seshi` binding domain `localhost:17200` if no binding in `sbx`'s
`credentials.yaml` (in `~/.config/sbx/`, or `$XDG_CONFIG_HOME/sbx/` when that is set) listed it
before (the environment file adds it: without one, `sbx` 0.55 strips the sandbox's own token
from requests to the server). It also writes down the template tags `sbx` adds while it builds
the sandbox from the kit (`sandbox-kit-assembled:*` and `sbx-kit-src:*`, five a run), each with
its image id: the tags `sbx template ls` lists after `sbx env run` and did not list before.

`reset`, and scene 0, remove only what `run.env` lists, each after checking it is still the one
the run made:

- the sandbox, only while `sbx ls` still gives it the id recorded at creation (which `sbx ls`
  shows for a stopped sandbox too, without starting it);
- the binding domain, as that one line of `credentials.yaml`: other domains in the `seshi`
  binding, added before the demo or after it, stay (`sbx env rm --prune-bindings` would remove
  the whole binding, so the demo never uses it);
- the server: the containers, volumes and network of its Compose project that carry the label
  `dev.seshi.demo.run=<run id>` (the run adds it to everything the project makes), each removed
  by name with `docker` itself. Never `docker compose down -v`, which would take a volume
  someone else left under the same project name; anything there without the label stays, and
  is named on screen. When nothing carries the label, it removes nothing and says so;
- the template tags, once the sandbox is gone, each only while it still names the image id
  recorded for it, and only if it is one of the tags the run saw `sbx env run` add (kept in
  the run's folder as `templates.added`; a `run.env` edited to name another makes `reset` stop),
  with `sbx template rm`, which takes the tag off and leaves any other tag on the same image. A
  tag that names another image now is left alone. `sbx` does not say which build made a tag,
  so a tag another build added while the run's `sbx env run` ran is taken for the run's, and a
  run stopped inside `sbx env run` records none: `sbx template ls` lists what is left, and `sbx
  template rm` removes it. The tags are not the run's alone either: `sbx` names them after the
  kit folder and its arguments, so another sandbox built from the same kit folder with the same
  arguments while the run's sandbox exists uses the same tags, and `reset` removes them under
  it (that sandbox keeps running; `sbx` builds them again the next time it needs them).

Each item leaves `run.env` once it is gone; something that fails a check is left alone, named on
screen, and stays in `run.env`, so `reset` can run again once you have looked, and takes up only
what is still listed. `run.env` and the run's folder go once nothing on it is left. Without a
`run.env`, `reset` removes nothing and says so. So
the demo never touches your real seshi server, a Compose project or sandbox it did not make
(even one named `seshi-demo`), `deploy/compose/.env`, your `seshi-claude` sandbox, your `sbx`
sign-in, Claude's sign-in, or your own seshi login, and it stores no `seshi` secret in `sbx`.
`DEMO_PORT`, `DEMO_PROJECT` and `DEMO_STATE` move the demo to another port, project prefix and
state folder. One `demo.sh` or `demo.sh reset` at a time changes a state folder: each holds
`$DEMO_STATE/.lock` while it runs, and a second stops at once and names the first's process
(`demo.sh watch` only reads, and needs no lock). A lock left by a `demo.sh` that is gone is
taken over.

**A failed flush keeps the sessions only until the next `demo.sh` or `demo.sh reset`.** When
scene 9's flush fails, the demo stops and keeps the sandbox, whose disk holds the sessions it
has not uploaded. Running `demo.sh` again, or `demo.sh reset`, removes that sandbox without
flushing it again, and those sessions with it. Before either, restart the stopped demo server
using the run's recorded values from `~/.seshi-demo/run.env` (`run_id`, `project`, `port`,
`sandbox`):

```sh
KIT_HOST_PORT=<port> docker compose -p <project> \
  -f ~/.seshi-demo/run-<run_id>/docker/compose.yaml \
  -f ~/.seshi-demo/run-<run_id>/docker/compose.demo.yaml \
  --project-directory ~/.seshi-demo/run-<run_id>/docker up -d --wait
```

Then run `sbx exec <sandbox> -- seshi-sandbox flush` until it exits 0, and only then clean up.

To rehearse without pressing Enter: `DEMO_AUTO=1 demo.sh`. `DEMO_STOP_AFTER=2` stops it once
the sandbox is signed in (scene 2), for a quick check before a talk.

A second terminal can show the server live during the run: `demo.sh watch`.

## Codex

The same kit works with `examples/codex.sbxenv.yaml` (sandbox `seshi-codex`), after `sbx secret
set openai --oauth`. `demo.sh` drives the Claude sandbox only.

## If something goes wrong

- Scene 2 never signs in: `sbx exec <sandbox> -- seshi-sandbox status` and `sbx exec
  <sandbox> -- seshi capture status` (`grep sandbox= ~/.seshi-demo/run.env` names `<sandbox>`) show
  hook status, whether capture is on, the server, and the sign-in state.
- Scene 3 prints "Claude failed" or fails: sign Claude in again (`sbx exec -it <sandbox> claude`,
  then `/login`), then run `demo.sh` again.
- Scene 4 times out: `sbx exec <sandbox> -- seshi capture status`. "Too small yet" means the
  session held under 2,000 characters after redaction, and seshi kept it back.
- `seshi` hangs over SSH: a keychain prompt is waiting. Run `security
  unlock-keychain ~/Library/Keychains/login.keychain-db`, then run `demo.sh` again.
