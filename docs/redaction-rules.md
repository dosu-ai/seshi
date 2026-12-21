# Write redaction rules

Seshi's [built-in rules](redaction.md#what-the-rules-remove) know common key formats, secrets files, and commands. Add your own rules for the ones only your company uses. You write them in a rule pack, a TOML file that your server loads and shares with every laptop.

## Add a rule

1. Write a pack. This one replaces keys that start with `ACME-`:

   ```toml
   # acme.toml
   id = "acme"

   [[rules]]
   id = "acme-key"
   pattern = 'ACME-[0-9A-F]{32}'
   tests.match = ["key ACME-0123456789ABCDEF0123456789ABCDEF"]
   tests.no_match = ["ACME-1234"]
   ```

2. Test it on your machine:

   ```sh
   seshi redact test --pack ./acme.toml
   ```

   Each `tests` string is checked. A failure names the pack, the rule, and the string:

   ```text
   tests: 69 passed, 1 failed
     FAIL acme/acme-key: matches "ACME-0123456789ABCDEF0123456789ABCDEF"
   ```

3. Try it on a real transcript, which shows what else it matches:

   ```sh
   seshi redact test --pack ./acme.toml ./transcript.jsonl
   ```

4. [Load it](#load-your-rules). It applies to sessions stored from then on. For older sessions, see [Apply new rules to stored sessions](redaction.md#apply-new-rules-to-stored-sessions).

[Test rules on a file](redaction.md#test-rules-on-a-file) lists every option of `seshi redact test`.

## Load your rules

**On a server,** list the file in `seshi.toml`, with an absolute path:

```toml
[redaction]
packs = ["/etc/seshi/packs/acme.toml"]
```

Check the config, then [reload the server](config.md#reloading) or restart it:

```sh
seshi config check --config seshi.toml
```

If a pack is invalid or one of its tests fails, a server that is starting refuses to start, and a running one rejects the reload and keeps its old rules. With the Helm chart, put the pack in the chart's [redaction packs value](../deploy/helm/seshi/values.yaml) instead.

**In serverless mode,** add the file under `packs/` in the team's shared settings, list it as `packs = ["packs/acme.toml"]`, and [push the settings](serverless-admin.md#change-shared-settings).

You don't need to install anything on laptops. The uploader downloads your server's rules each time it starts, and the server applies the newest rules to what it receives in any case.

## What a pack can hold

```toml
id = "acme"
version = "2026-11-01"
disable = ["entropy"]

[[rules]]
id = "acme-key"
description = "Acme API keys"
pattern = 'ACME-[0-9A-F]{32}'
replacement = "[redacted:acme-key]"
applies_to = ["text", "tool_input", "tool_output"]
tests.match = ["key ACME-0123456789ABCDEF0123456789ABCDEF"]
tests.no_match = ["ACME-1234"]

[[rules]]
id = "internal-key"
pattern = 'internal-key: (?P<secret>\S+)'

[[sensitive_files]]
id = "acme-master-key"
globs = ["config/master.key", "secrets/**", "!secrets/README.md"]
tests.match = ["app/config/master.key"]

[[secret_commands]]
id = "acme-token"
pattern = 'acme-cli\s+token\b'
tests.match = ["acme-cli token --org x"]
```

A pack needs an `id`. Everything else is optional.

### Replace text

Each `[[rules]]` entry replaces what its pattern matches.

| Key | Default | What it does |
| --- | --- | --- |
| `id` | Required | Names the rule in markers and counts. Keep it the same over time |
| `pattern` or `patterns` | Required | One regular expression, or a list of them |
| `replacement` | `[redacted:<id>]` | One line of up to 256 characters |
| `applies_to` | All three | `text` covers messages, `tool_input` covers what a tool was given, and `tool_output` covers what it returned |
| `description` | None | A note for people |
| `tests.match`, `tests.no_match` | None | Strings the rule must change, and strings it must leave alone |

To replace only part of a match, put that part in a group named `secret`. The `internal-key` rule above turns `internal-key: abc123` into `internal-key: [redacted:internal-key]`.

Patterns use [RE2 syntax](https://github.com/google/re2/wiki/Syntax), so no pattern can hang the server on a crafted input. RE2 has no lookahead, lookbehind, or backreferences. Write `(?i)` at the start for a match that ignores case.

### Withhold a file

Each `[[sensitive_files]]` entry lists files whose contents Seshi withholds. It keeps a tool call that names the file, and withholds the result. A search over a whole folder doesn't name the file, so lines from it can still be stored.

- **A name without a slash,** such as `*.pem`, matches in any folder.
- **A path with a slash,** such as `config/master.key`, matches the end of the file's path.
- **`**` crosses folders,** and `*` doesn't.
- **`!` makes an exception.** It applies to every file rule, the built-in ones included, so `"!.env"` would let `.env` through.

Matching ignores case.

### Withhold a command's output

Each `[[secret_commands]]` entry has a `pattern` or `patterns` in RE2 syntax. Seshi compares it with the start of each command in a shell line, after a `;`, `&&`, `|` or `$(`, and after a prefix such as `sudo` or `NAME=value`.

### Test each rule

Add `tests` to every rule. `match` lists strings the rule must catch, and `no_match` lists strings it must leave alone. For a file rule they are paths, and for a command rule they are command lines. Seshi runs them each time it loads the pack.

### Turn off a built-in rule

List its ID in `disable`. This is useful when a rule often matches harmless text in your sessions, as `entropy` can.

> [!WARNING]
> A pack can disable any built-in rule, including `sensitive-file` and `secret-output`. Text the rule used to remove is then stored.

To list every rule with its ID, its pack, and whether it is on, run:

```sh
seshi redact test --pack ./acme.toml --json
```

## Limits

| Limit | Value |
| --- | --- |
| Pack and rule IDs | Lowercase words joined by hyphens, up to 64 characters, unique across all packs |
| Pattern | 4,096 characters. Very complex patterns are refused |
| Rules in a pack | 1,000 of each kind |
| Strings in one `tests` list | 100 |

Seshi also refuses a pattern that matches an empty string, and a replacement that any rule would change again.

## JSON rule files from Dosu's CLI

`redaction.packs` also takes `.json` files with `patterns`, `sensitive_files`, and `secret_commands`, the format Dosu's CLI uses. You can reuse a file you already have. Seshi loads all of them together as a pack named `legacy`, and replaces what `patterns` match with `[redacted:custom-pattern]`.

- Patterns run under RE2, so rewrite any that use lookahead or lookbehind.
- Seshi ignores the `excluded` and `names_only` lists. To keep a repository out, use an [exclude rule](uploads.md#your-organizations-capture-rules).

## Read the rules from another client

`GET /v1/redaction/rules` returns the packs your server uses, for a client that redacts before it sends. It takes any valid token, and supports `ETag` and `If-None-Match`.
