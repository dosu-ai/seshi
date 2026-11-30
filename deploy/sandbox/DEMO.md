# Demo: capturing agents in Docker Sandboxes

About ten minutes in one terminal, the same every time. A dedicated demo seshi server runs on
this machine (Compose project `seshi-demo` on `127.0.0.1:17200`, isolated from any real server
on `7200`), and Claude Code runs in a sandbox that carries the seshi kit. The audience sees the
agent's session arrive on the server with its secret redacted, while the sandbox can reach only
the model and seshi.

`demo.sh` beside this file runs the whole thing. It starts from scratch, drives Claude for you,
and waits for Enter between scenes so you can talk.

## Once per machine

You need `sbx` signed in (`sbx login`), Docker, `jq`, and `seshi` (`curl -fsSL
https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh`). Sign Claude in once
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
| 0. Starting from scratch | Last demo run cleared; a fresh demo server (`seshi-demo`) on `127.0.0.1:17200` and a short-lived device token stored in `sbx` | Nothing is left over from a previous run, and any real seshi server on port 7200 is untouched. |
| 1. The definition | The environment file, then `sbx env plan` | One file: an agent, the seshi kit, and the server. Docker shows what the sandbox gets before it exists, including a credential the proxy adds only for the seshi server. |
| 2. Create the sandbox | The sandbox is created, then `seshi-sandbox status` from inside it | Creating it hooked seshi into Claude Code. Booting it signed seshi in. |
| 3. Claude handles a secret | The prompt with a fake GitHub token made for this run, then Claude's tool calls and reply | The agent put a GitHub token in a file and in its transcript. |
| 4. The session arrives | One line per session on the server, with its redaction count | Each finished turn is captured, redacted inside the sandbox, then uploaded. |
| 5. The session seshi captured | The session read back from the server as a transcript, each `[redacted:...]` in yellow | This is what the team gets: the whole session, without the secret. |
| 6. The secret stayed in the sandbox | `.env` in the sandbox beside the server's redaction counts; the token found 0 times | The secret is where the agent put it. It never reached the team's store. |
| 7. The upload token | `SESHI_TOKEN=proxy-managed...` | The sandbox holds a placeholder. The proxy on the host adds the real token. |
| 8. The network | `403` for example.com and port 17201, `200` for seshi on 17200 | Other hosts are refused, even the next port on the same host. |
| 9. Remove the sandbox | The flush, the removal (only if flush succeeded), and the session still listed on the server | Removing a sandbox deletes its disk, so seshi sends what is queued first. The sandbox is gone; its sessions are not. |

The fake token never appears on screen, whole or in part; the sandbox and the server checks use
it, the display shows `ghp_********`.

## Again, and after

Run `demo.sh` again for the next audience: it clears the last demo run first. `demo.sh reset`
clears everything when you're done. It uses its own Compose project (`seshi-demo`), port
(`17200`), state folder (`~/.seshi-demo`), and a unique per-run sandbox name
(`seshi-claude-demo-<run_id>`), so it never touches your real seshi server, `deploy/docker/.env`,
your `seshi-claude` sandbox, your `sbx` sign-in, Claude's sign-in, or your own seshi login.
Before removing a sandbox or the `seshi` secret in `sbx`, `demo.sh` verifies recorded ownership
proofs (a per-run nonce inside the sandbox, and a creation/identity marker for the secret); if a
resource cannot be proven to belong to this demo (for example if it was replaced under the same
name), `demo.sh` prompts before overwriting or removing it.

To rehearse without pressing Enter: `DEMO_AUTO=1 demo.sh` (add `DEMO_FORCE=1` only if you want
automation to replace a pre-existing or unverifiable `seshi` secret or sandbox).

A second terminal can show the server live during the run: `demo.sh watch`.

## Codex

The same kit works with `examples/codex.sbxenv.yaml` (sandbox `seshi-codex`), after `sbx secret
set openai --oauth`. `demo.sh` drives the Claude sandbox only.

## If something goes wrong

- Scene 2 never signs in: `sbx exec <sandbox> -- seshi-sandbox status` and `sbx exec
  <sandbox> -- seshi capture status` (check `cat ~/.seshi-demo/box-name` for `<sandbox>`) show
  hook status, the server, and the sign-in state.
- Scene 3 prints "Claude failed" or fails: sign Claude in again (`sbx exec -it <sandbox> claude`,
  then `/login`), then run `demo.sh` again.
- Scene 4 times out: `sbx exec <sandbox> -- seshi capture status`. "Too small yet" means the
  session held under 2,000 characters after redaction, and seshi kept it back.
- `sbx secret set` or `seshi` hangs over SSH: a keychain prompt is waiting. Run `security
  unlock-keychain ~/Library/Keychains/login.keychain-db`, then run `demo.sh` again.
