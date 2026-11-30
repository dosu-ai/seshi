# First-run local sandbox (`seshi local`)

`seshi local` gives a new user a private, loopback-only local instance in under a minute: it
initializes an isolated `file://` bucket under `$XDG_DATA_HOME/seshi/local`, ingests a synthetic
Claude Code session through the real normalization, redaction, and SQLite indexing pipeline, and
serves the read-only `explore` page with a fresh ephemeral viewer token per launch. Nothing outside
the sandbox directory is touched until the user explicitly opts into real capture via
`seshi local capture --yes`.

## Sub-features

- `local-first-run`: fresh `seshi local` stores, redacts, and indexes the synthetic sample and opens
  the Explore page deep-linked to the sample session.
- `local-restart`: stopping with Ctrl-C preserves data; restarting resumes without re-seeding or
  duplicating, keeps aged samples visible, preserves intentional deletions, and rotates the viewer token.
- `local-conflicts`: concurrent launch on the same `--dir` exits 6; occupied explicit `--port`
  exits 3 without double-binding; partial startup failures (including an interrupted first start or
  a lock-recovery guard left by a dead process) report the failing step and recover on retry.
- `local-isolation`: symlinks, junctions, FIFOs and hard-linked files inside the sandbox are
  refused; `seshi local <cmd>` refuses `--server`, `--config`, `--set` and `redact backfill|sweep`
  (exit 2); a sandbox `config/seshi/config.toml` edited to point elsewhere stops startup at step 1
  and every pass-through command (exit 3).
- `local-capture`: `seshi local capture` previews exact agent file changes and the store (the
  configured bucket and its owner, else a separate durable `~/.local/share/seshi/store`) with zero
  writes; `--yes` applies it while refusing to overwrite an existing team server (exit 6) and
  refusing an existing bucket with no layout marker or no write access (exit 3) before any hook is
  written.
- `local-reset`: `seshi local reset --yes` removes only a verified stopped sandbox directory, and
  refuses (exit 6) when the real CLI config, capture state or configured store (a `file://` URL or a
  bare path) is inside it.

## How to get to it (user POV)

- Installed CLI: `seshi local`, `seshi local sessions read …`, `seshi local search …`,
  `seshi local redact test …`, `seshi local capture [--yes]`, `seshi local reset [--yes]`.
- Source checkout: `bun run seshi -- local …`.
- Compiled binary: `dist/seshi local …` (after `bun run build`).
- Browser: the `http://127.0.0.1:<port>/?token=<ephemeral>#s/claude-code/00000000-5e51-4000-8000-000000000001`
  URL printed at startup.

## Driving it with control-seshi

Preconditions: a clean isolated `$HOME` / `$XDG_*` directory (not your real home) with
`SESHI_KEYCHAIN=false`.

- **First run:** run `seshi local --no-open`, wait for the Explore URL, verify `sessions read`,
  `search "pool timeout"` (1 hit), `search AKIAIOSFODNN7EXAMPLE` (0 hits), and zero raw secrets on
  disk.
- **Browser check:** open the printed Explore URL, confirm the sample session loads, click the
  `Redacted` filter button, and verify `[redacted:sensitive-file]` and inline redaction markers render.
- **Restart & persistence:** send `SIGINT`, verify `seshi local sessions ls` still works while stopped,
  restart `seshi local --no-open`, verify `resumed` banner, 1 session persisted, and a new token.
- **Occupied port:** hold a loopback port, run `seshi local --no-open --port <port>`, confirm exit 3
  and intact data.
- **Capture preview & opt-in:** in a profile with fixture `.claude/settings.json`, run
  `seshi local capture` (verify zero file writes), then `seshi local capture --yes` (verify separate
  store configured and hooks installed), then `seshi capture uninstall`.

## Gotchas

- Never run `seshi local capture --yes` against your real `$HOME`; always use an isolated temp home.
- Inherited `SESHI_*` env vars are stripped inside the sandbox; use `--dir <path>` rather than an
  env var to isolate runs.
