# Redaction

Seshi redacts every session before storing any data, with no option to disable it. The server runs redaction rules on the normalized records of every upload, poll, and span. The capture uploader also runs the same rules locally before any data leaves the laptop ([Redacting before upload](uploads.md#secrets-are-removed-before-upload)), and the server re-redacts everything regardless. Raw transcripts are never stored; the redacted trace is the only persisted copy.

Redaction rules are organized into rule packs: a built-in pack bundled in the binary and any custom packs you configure. For sensitive content that regular expressions cannot reliably detect (such as passwords in prose or personal data), add [model review](model-review.md).

## Rule packs

Redaction combines the built-in pack ([`packages/ts/redact/packs/builtin.toml`](../packages/ts/redact/packs/builtin.toml)) with custom packs listed in `redaction.packs`. Rules run on normalized records (where tool calls, file paths, and results are already separated into distinct fields) before any data is written.

### Redaction order

Every session passes through these stages in order:

1. **Tool-call redaction pass (optional).** If a session originates from a repository or directory listed in `[capture] redact_tool_calls` (the server's list combined with the laptop's `capture.redact_tool_calls`), every string inside every tool call's input and result is replaced with `[redacted:tool-call]`. Tool names, IDs, order, and failure states are preserved ([Tool calls redacted](capture-rules.md#store-sessions-without-their-tool-calls)).
   - On laptops, this pass runs per agent on the raw log before upload.
   - On the server, it runs on normalized records before Pass 1 for server-managed sources (such as Cursor Cloud and span sets) and as a backstop for uploads whose `repo` matches the list when a laptop did not run it. On the server, it covers tool arguments and results, inline command output and background task results, and entire subagent sessions.
   - Records already redacted by a laptop are left unchanged, and replacements are counted under `tool-call` in `redaction.counts`.
   - Passes 1–3 still run on the remaining text. Because paths and commands have already been replaced, sensitive-file and secret-command calls remain `[redacted:tool-call]`, while text rules and built-in secret patterns still scan prompts and replies.
2. **Pass 1: Sensitive tool calls.** When a tool call reads or writes a secrets file (such as `.env`, private keys, `~/.aws/credentials`, or Terraform state) or executes a command that prints secrets (`printenv`, `gh auth token`, `kubectl get secret`, `aws configure get`, `vault kv get`, `op read`, and similar), the call itself is preserved while its result is replaced with `[redacted:sensitive-file]` or `[redacted:secret-output]` and marked `withheld` in the trace.
   - File call inputs preserve only the fields that identify the file path.
   - Sensitive files are identified from path arguments, shell command tokens, or patch file headers, not from prose that merely mentions a filename.
   - Tool results arriving in a later upload chunk are also withheld; the session's `metadata.json` records the IDs of withheld calls.
3. **Pass 2: Custom text rules.** Your `[[rules]]` entries run in pack order on the fields specified by each rule's `applies_to` list.
4. **Pass 3: Built-in secret patterns.** Built-in detectors match provider tokens, credential assignments, bearer headers, JWTs, connection URLs, private-key blocks, generic `vendor_<random>` keys not covered by a specific rule (`prefixed-token`), and high-entropy strings.

| Marker | Written by |
| --- | --- |
| `[redacted:tool-call]` | Tool-call redaction pass (`[capture] redact_tool_calls`) |
| `[redacted:sensitive-file]`, `[redacted:secret-output]` | Pass 1 (sensitive tool calls) |
| `[redacted:<rule id>]` | Passes 2 and 3 (or the rule's custom `replacement`) |

Passes 2 and 3 skip structural fields (IDs, roles, timestamps, tool names, source, and branch). For sources that record LLM calls (such as OTLP), they also run as `text` over free-text LLM fields (`error` and string `parameters`).

Each session's `metadata.json` stores the active rule set's hash and firing counts per rule ID under `redaction`. Matched secret values are never recorded.

### Writing a rule pack

A rule pack is a TOML file:

```toml
id = "acme"                                          # Unique pack ID
version = "2026-11-01"                               # Optional version label
disable = ["entropy"]                                # Built-in rule IDs to disable

[[rules]]                                            # Text rules
id = "acme-key"                                      # Appears in redaction counts; keep stable
description = "Acme API keys"
pattern = 'ACME-[0-9A-F]{32}'                        # RE2 syntax (or patterns = [...])
replacement = "[redacted:acme-key]"                  # Default: [redacted:<id>]
applies_to = ["text", "tool_input", "tool_output"]   # Default: all three
tests.match = ["key ACME-0123456789ABCDEF0123456789ABCDEF"]
tests.no_match = ["ACME-1234"]

[[rules]]
id = "internal-key"
pattern = 'internal-key: (?P<secret>\S+)'            # Only the `secret` capture group is replaced

[[sensitive_files]]
id = "acme-master-key"
globs = ["config/master.key", "secrets/**", "!secrets/README.md"]
tests.match = ["app/config/master.key"]

[[secret_commands]]
id = "acme-token"
pattern = 'acme-cli\s+token\b'
tests.match = ["acme-cli token --org x"]
```

- **Text rules (`[[rules]]`):** Regular expressions applied across text fields. Set `applies_to` to any subset of `text` (user, assistant, and system messages), `tool_input` (tool call arguments), and `tool_output` (tool return values). If the pattern defines a named capture group `secret`, only that group is replaced (in the example above, `internal-key: ` is preserved).
- **RE2 engine:** Custom patterns execute under RE2, guaranteeing linear-time matching so crafted inputs cannot hang the server. RE2 does not support backreferences, lookahead, or lookbehind. At startup, the server rejects patterns that use unsupported syntax, match empty strings, or exceed size limits. Use `(?P<name>...)` or `(?<name>...)` for named groups and `(?i)` for case-insensitive matching. Built-in rules use reviewed JavaScript regular expressions.
- **Sensitive files (`[[sensitive_files]]`):** `.gitignore`-style glob patterns. A pattern without `/` matches filenames in any directory; a pattern with `/` matches the trailing path; `**` crosses directories; `!` adds an exception that applies across all file rules, including built-in ones.
- **Secret commands (`[[secret_commands]]`):** RE2 patterns matched at the start of each command in a shell line (after `;`, `&&`, `|`, `$(`, `sudo`, and `VAR=value`).
- **Inline tests (`tests`):** Sample strings that the rule must redact (`match`) and leave unchanged (`no_match`). The server validates every rule against its test strings at startup and refuses to start if any test fails, reporting the file, rule ID, and failing string.
- **Disabling built-in rules (`disable`):** Turns off built-in rules by ID. Inspect built-in IDs in the built-in pack or run `seshi redact test --json` to list every rule, its pack, and its enabled status. Custom rules cannot reuse a built-in rule ID.
- **Rule IDs and idempotency:** Rule IDs must consist of lowercase hyphen-separated words and be unique across all packs, since counts are tracked by ID. Rules must be idempotent: no rule may alter any rule's replacement marker, ensuring that running redaction twice produces no additional changes. The server rejects rule sets that violate this check.

### Legacy JSON rule files

`redaction.packs` also accepts `.json` files containing `patterns`, `sensitive_files`, and `secret_commands`. Seshi loads them together as the `legacy` pack, counting pattern matches as `custom-pattern` and replacing them with `[redacted:custom-pattern]`.

This matches the format used by Dosu's CLI for organization rules so existing files can be reused as-is. Client-side `excluded` and `names_only` lists in those files are ignored.

> [!NOTE]
> Legacy JSON patterns execute under RE2. Any existing pattern that relies on lookahead or lookbehind must be rewritten.

### Reloading and client-side redaction

New rule packs take effect for sessions stored after the server reloads (`SIGHUP` or `POST /v1/admin/reload`) or restarts ([Reloading](config.md#reloading)). If a pack fails to compile, the reload is rejected and the previously active rules remain in force. Test packs with `seshi redact test` before deploying, and apply new rules to existing sessions with `seshi redact backfill` ([Trying and applying rules](#trying-and-applying-rules)).

Clients can download the server's custom packs via `GET /v1/redaction/rules` (authenticated, with `ETag` support). Seshi's capture uploader fetches these packs to redact every chunk before upload ([Redacting before upload](uploads.md#secrets-are-removed-before-upload)), and the server re-redacts every upload regardless.

## Trying and applying rules

### Test rule packs locally

`seshi redact test` validates and exercises rule packs locally without a running server. It loads the built-in pack, any `[redaction] packs` from `--config` (if specified), and every `--pack` file you pass.

```sh
# Validate all rules against their inline tests
seshi redact test --pack ./acme.toml

# Test against a transcript or plain text file (use - for stdin)
seshi redact test --pack ./acme.toml ./transcript.jsonl
seshi redact test --pack ./acme.toml --text --field tool_output ./output.txt
```

- **Without an input file:** Validates every rule against its `tests.match` and `tests.no_match` strings.
- **With an input file (or `-` for stdin):** Reports firing counts and match locations: by record for transcripts (format auto-detected or specified with `--agent`, normalized and redacted identically to the server) or by line for plain text (`--text`, or when no transcript format matches; set `--field` to `text`, `tool_input`, or `tool_output`).
- **Safe output:** Matched secret text is never printed. Pass `--print` to write the redacted records or text to stdout (the summary report moves to stderr).
- **JSON output:** Pass `--json` to emit a single JSON document containing `rule_set`, `builtin`, `packs`, every rule (with pack, engine, and enabled status), `tests`, and (when testing a file) `input`, `matches`, and `output`.

| Exit code | Meaning |
| --- | --- |
| `1` | One or more rule test strings failed |
| `3` | A rule pack could not be loaded or compiled |
| `4` | Input file not found |

### Backfill stored sessions

`seshi redact backfill` retroactively applies the server's current rule set to already-stored sessions.

```sh
# Preview changes without modifying stored data
seshi redact backfill --since 30d --dry-run

# Apply current rules to all sessions for a specific owner
seshi redact backfill --all --owner alice@acme.com
```

| Flag | Description |
| --- | --- |
| `--since <duration\|time>` | Process sessions written within a duration (such as `30d`) or since a timestamp |
| `--all` | Process all stored sessions |
| `--owner <id>` | Restrict to a specific owner (repeatable) |
| `--limit <n>` | Stop after rewriting `n` sessions |
| `--as <owner>` | Owner recorded on `published` change entries (default `admin`, source `redaction`) |
| `--dry-run` | Report what would change without modifying any objects |
| `--json` | Emit machine-readable summary output (includes `sweep` deletion counts) |

> [!WARNING]
> Redaction cannot be undone. Run `--dry-run` first to review what will change, and restart or reload the server with the new packs before backfilling so incoming uploads use the updated rules.

**How backfill processes data:**

- **Modified sessions:** Sessions previously redacted under an earlier rule set are re-redacted. If the new rules change any content, Seshi writes a single new trace containing the full session, deletes the old trace objects, updates redaction counts, and appends a `published` change entry with `replace: true` and `reason: "redacted"` so readers switch to the new trace.
- **Unchanged sessions:** Sessions unaffected by the new rules only have their recorded rule set updated.
- **Span records and shared messages:** OTLP and poller span records (`spans/`) redacted under an earlier rule set are re-redacted in place, including spans belonging to unpublished sessions (still waiting for quiet, or rejected by the session filter or model review). Shared input messages (`spans/messages/`, stored once each) are redacted alongside them: modified messages are re-stored redacted, and obsolete copies are deleted once no span record references them.
- **Idempotency and resumption:** Backfill is safe to interrupt and re-run because sessions already redacted with the current rule set are skipped. Each stored trace records the rule set used to write it, so a session that received a chunk under the new rules before backfill still gets re-processed as a whole.
- **Concurrent modifications:** If a session changes while backfill is running, the command exits with code `8`; re-run it to finish.
- **Post-backfill sweep:** Every session inspected by backfill is swept afterward (see below), and the summary reports how many orphaned trace objects were deleted.

### Sweep orphaned trace objects

A backfill or replace operation that stops midway (due to a crash or failed delete) can leave behind unreferenced trace objects containing data removed by the new rules. Readers are never served these objects, and sweeping deletes them.

A sweep deletes any trace object that meets both conditions:
- No session metadata references it (neither as the head nor as a continuation of a chunked session).
- Its object timestamp (`LastModified` on S3, `mtime` on local files) is more than one hour old. This age guard prevents deleting trace objects belonging to an in-flight publish, which writes objects before updating the metadata pointer.

Only trace objects are deleted. Sweeps run automatically in three places:
- On every session inspected during `seshi redact backfill`.
- On the replaced session after every replace operation.
- Once per day across the entire bucket via the background worker's `sweep` job (check the last run with `seshi workers status`).

To run a sweep manually (such as from cron on a deployment without a worker, or to clear orphaned objects immediately), run from the directory containing the server config:

```sh
seshi redact sweep [--owner <id>]... [--dry-run] [--json]
```

The command lists each deleted object and exits with code `1` if any session could not be swept (failed sessions are retried on the next sweep).
