# Redaction

Seshi runs redaction rules on every session before it stores it. This page explains what the rules remove, what they can miss, and how to apply new rules to sessions you already have.

> [!WARNING]
> The rules find secrets by their shape and by where they appear. They can't find every secret, and they don't look for personal or customer data. Read [What the rules can miss](#what-the-rules-can-miss) before you rely on them.

| Page | What it covers |
| --- | --- |
| Redaction (this page) | What is removed, what isn't, and how to test and apply rules |
| [Redaction rules](redaction-rules.md) | Write rules for your own secrets, files, and commands |
| [Model review](model-review.md) | Have a language model look for what rules can't match |

## What the rules remove

| In the session | What Seshi stores instead |
| --- | --- |
| Keys and tokens with a known format, such as those from AWS, GitHub, GitLab, Stripe, Slack, npm, Anthropic, OpenAI, and Google | `[redacted:github-token]`, `[redacted:stripe-key]`, and so on |
| A long value assigned to a name like `API_KEY`, `DB_PASSWORD`, or `access_token` | `[redacted:credential]` |
| A value in quotes right after a word such as `password`, `secret`, or `token`, with 6 to 80 characters | `[redacted:quoted-secret]` |
| Private key blocks, JSON Web Tokens, and the token after `Bearer` or `Basic` | `[redacted:private-key]`, `[redacted:jwt]`, `[redacted:bearer-token]` |
| The password in a URL such as `postgres://app:…@db/prod` | `[redacted:url-credentials]` |
| Random strings that look like a key no other rule names | `[redacted:prefixed-token]`, `[redacted:entropy]` |
| The result of a tool call that reads or writes a secrets file, such as `.env` | `[redacted:sensitive-file]` |
| The result of a command that prints secrets, such as `gh auth token` | `[redacted:secret-output]` |

For a file or command that holds secrets, Seshi keeps the call itself, so you can see that the agent read `.env`, and withholds the result. If a tool writes the file, the contents in the call are withheld too. Seshi keeps every line that names the file, though, so it keeps all of a command such as `echo KEY=value > .env`, and only the other rules check it. A result that arrives in a later upload is still withheld.

Seshi looks only at the call to decide this. A search over a folder, such as `grep -r KEY .`, doesn't name a file, so its result can include lines from `.env`, and only the other rules check them.

The built-in rules are in [builtin.toml](../packages/ts/redact/packs/builtin.toml), with a description of each one.

<details>
<summary>Files and commands whose results are withheld</summary>

**Files:** `.env` and `.env.*` (except `.example`, `.sample`, `.template`, and `.dist`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `*.jks`, SSH private keys such as `id_rsa` and `id_ed25519`, `.netrc`, `.pgpass`, `.npmrc`, `.pypirc`, `.git-credentials`, `.dockercfg`, `.docker/config.json`, `.aws/credentials`, Azure and Google Cloud credential files, `.kube/config`, `*.tfvars`, `*.tfstate`, `secrets.yml`, `secrets.yaml`, `.vault-token`, and Seshi's own credential files.

**Commands:** `printenv`, `env`, `set`, and `export -p` on their own, and the commands that print secrets in `gh`, `glab`, `git credential`, `aws`, `gcloud`, `az`, `kubectl`, `vault`, `op`, `security`, `doppler`, `heroku`, `fly`, `sops`, `ansible-vault`, and `pass`. Seshi misses one of these when it runs inside another command or has options in the middle, as in `docker exec app env` or `kubectl -n prod get secret`. A prefix such as `sudo` is fine.

Seshi recognizes a file by the path in the call, by a word in a shell command such as `cat .env`, or by a patch header. A sentence that mentions `.env` withholds nothing.

</details>

## What the rules can miss

These are results from the built-in rules:

| In the session | What Seshi stores |
| --- | --- |
| `DB_PASSWORD=hunter2hunter2hunter2` | `DB_PASSWORD=[redacted:credential]` |
| `password is "hunter2"` | `password is "[redacted:quoted-secret]"` |
| `password: hunter2` | Unchanged. An assigned value must have at least 16 characters |
| `password: "hunter2"` | Unchanged. The colon makes this an assigned value, so quotes don't help |
| `DB_PASSWORD=Sup3r$ecret!Passw0rd12345` | Unchanged. The value counts only up to the `$`, which is 5 characters |
| `the admin password is hunter2` | Unchanged. Nothing marks which word is the secret |
| `ssn 078-05-1120` | Unchanged. No rule looks for personal data |

Expect these to get through:

- **Short secrets.** An assigned value needs 16 characters, or 8 for an access, refresh, or ID token.
- **Secrets with symbols or spaces.** Seshi reads an assigned value up to its first space or symbol other than `/ + = . _ -`. If the part before it is too short, nothing is removed. If it is long enough, only that part is.
- **Secrets in plain sentences,** unless they have a known format, or are in quotes right after a word such as `password` or `password is`.
- **Hex strings, file paths, and lowercase words** that aren't assigned to a name like `api_key`. They look the same as hashes and ordinary code.
- **Names, email addresses, phone numbers, customer records, and private topics.** No built-in rule looks for them.
- **Your source code.** Seshi stores what the agent read and wrote.
- **A secrets file or command that isn't on the list.** A key with a known format in its output is still removed.

The rules also don't read the fields that identify a session or structure it. These include tool names, IDs, timestamps, the branch, the project and repository names, and the name and email of the person who ran it.

If that is too much to store, you have four stronger options:

- [Write rules](redaction-rules.md) for your own key formats, files, and commands.
- Turn on [model review](model-review.md), which reads the text for private details. It can miss things too, and it sends sessions to a model provider.
- [Store sessions without their tool calls](capture-rules.md#store-sessions-without-their-tool-calls) in repositories you choose.
- [Exclude a repository](uploads.md#your-organizations-capture-rules), so its sessions are never stored.

## Where redaction runs

- **On the laptop.** The uploader runs the built-in rules and your team's own rules [before it sends anything](uploads.md#secrets-are-removed-before-upload).
- **On the server.** The server runs its rules again on everything it receives or imports, before it writes to the bucket. It does this whatever the laptop did.
- **In serverless mode, only on the laptop.** No server checks the result, so a changed or outdated client could write text that isn't redacted.

Seshi never writes the raw transcript to your bucket. Your agent's own logs stay on the laptop, unredacted, and Seshi doesn't change them.

There is no setting that turns redaction off. A [rule pack](redaction-rules.md#turn-off-a-built-in-rule) can turn off built-in rules one by one, so treat changes to your packs as security changes.

<details>
<summary>The order the rules run in</summary>

1. If the repository is on a [tool-call redaction list](capture-rules.md#store-sessions-without-their-tool-calls), every string in every tool call's input and result becomes `[redacted:tool-call]`.
2. Tool calls that read secrets files or run commands that print secrets have their results withheld. On a laptop, step 1 has already replaced the paths and commands, so in a listed repository these results read `[redacted:tool-call]`. The server checks the calls before it replaces them, so there they read `[redacted:sensitive-file]` or `[redacted:secret-output]`.
3. Your own text rules run, in the order of your packs.
4. The built-in text rules run.

If a source records its LLM calls, the text rules also run on their error messages and text parameters. They run on [label](uploads.md#labels) values too, when a session is uploaded.

</details>

## See what was redacted

Each session's `metadata.json` records which rules fired, how many times, and the hash of the rule set, under `redaction`. It never records what they matched.

In the session itself, the marker names the rule, such as `[redacted:aws-access-key]`. A withheld tool result also has a `withheld` field.

## Trying and applying rules

New rules apply to sessions stored after you load them. Test them first, load them, then apply them to older sessions if you need to.

### Test rules on a file

`seshi redact test` runs on your machine. It needs no server and sends nothing:

```sh
seshi redact test ./transcript.jsonl                     # the built-in rules
seshi redact test --pack ./acme.toml ./transcript.jsonl  # with your own pack
```

It prints which rules matched and where, and never the text they matched:

```text
claude-code transcript: 7 record(s)
  secret-output      1  records 4
  sensitive-file     2  records 3, 5
Redacted: 2 rule(s) matched 3 time(s); what they matched is not shown (--print shows the redacted records)
```

To judge what the rules miss, add `--print` and read the redacted session. That text can hold any secret the rules didn't catch, so treat it like the original.

| Option | What it does |
| --- | --- |
| `--pack <file>` | Adds a rule pack. You can repeat it |
| `--config <file>` | Adds the packs in a server config. Without this or `--set`, only the built-in rules and `--pack` files run |
| `--agent <format>` | Names the transcript's format, if Seshi doesn't detect it |
| `--text` | Reads the file as plain text and reports line numbers |
| `--field <field>` | With plain text, treats it as `text`, `tool_input`, or `tool_output` |
| `--print` | Writes the redacted output to stdout, and the report to stderr |
| `--json` | Prints one JSON document, which also lists every rule |

Use `-` as the file to read standard input. The command exits with `1` if one of a rule's own [tests](redaction-rules.md#test-each-rule) fails, `3` if a pack is invalid, and `4` if a file or pack doesn't exist.

### Apply new rules to stored sessions

> [!WARNING]
> You can't undo redaction. Run with `--dry-run` first.

1. [Load the new rules](redaction-rules.md#load-your-rules) on the server, so new uploads use them.
2. On a machine with the server's config and access to the bucket, see what would change:

   ```sh
   seshi redact backfill --config seshi.toml --since 30d --dry-run
   ```

3. Run it without `--dry-run`:

   ```sh
   seshi redact backfill --config seshi.toml --since 30d
   ```

You can leave out `--config` if the file is `/etc/seshi/seshi.toml` or `SESHI_CONFIG` names it. In serverless mode, [an admin's machine](serverless.md#what-you-are-trusting) runs it with a server config that points to the bucket.

Seshi rewrites each session whose text changes under the new rules, deletes the old copy, and tells search and other readers to use the new one. It also redacts the stored [OpenTelemetry](otlp.md) and [Datadog](datadog.md) records behind those sessions, including records of sessions that were never published. It doesn't run model review, and it doesn't change label values that are already stored.

If the command stops, or exits with `8` because a session changed or failed, run it again. Sessions that are already done are skipped.

| Option | What it does |
| --- | --- |
| `--since <age or time>` | Covers sessions written since then, such as `30d` or `2026-11-01` |
| `--all` | Covers every session. Give this or `--since` |
| `--owner <id>` | Covers one owner. You can repeat it |
| `--limit <n>` | Stops after rewriting this many sessions |
| `--as <owner>` | The name recorded as the author of the change. Default `admin` |
| `--dry-run` | Reports what would change, and changes nothing |
| `--json` | Prints the summary as JSON |

> [!CAUTION]
> The old text can outlive the rewrite. If your bucket keeps old object versions, as it does with Seshi's Helm and OpenTofu setups, it stays there until those versions expire. A [LanceDB search index](search-lancedb.md) also keeps it on disk for up to a day, unless you run `seshi search --scrub`. If a real secret leaked, change it.

### Clear leftovers from an interrupted rewrite

If a rewrite stops halfway, the bucket can keep an old copy that no session points to. Seshi never serves these copies, but they can hold text your new rules remove. The server's worker deletes them once a day, and every backfill cleans up the sessions it looks at.

If you run no worker, or don't want to wait, clear them yourself:

```sh
seshi redact sweep --config seshi.toml --dry-run
seshi redact sweep --config seshi.toml
```

It lists each object it deletes, and leaves anything less than an hour old in case an upload is still using it. It takes `--owner <id>` and `--json`, and exits with `1` if it couldn't clear a session. The next sweep tries that session again.
