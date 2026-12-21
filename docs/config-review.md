# Model review settings

Model review sends each session to a language model before it is stored, and drops or redacts what your rules can't catch. It's off until you add a policy. This page lists every setting. [Model review](model-review.md) explains how it works and how to choose what to drop.

## Turn on review

1. Add a policy with a provider key. This one uses Claude Haiku and the default rules:

   ```toml
   [[review.policies]]
   id = "default"
   decision = { api_key = { env = "ANTHROPIC_API_KEY" } }
   ```

2. Check the config. Seshi lists every provider and address that the policy sends sessions to:

   ```sh
   seshi config check --config seshi.toml
   ```

3. Try the policy on Seshi's labeled examples. This calls the provider:

   ```sh
   seshi review eval --config seshi.toml
   ```

4. [Reload](config.md#reloading) the server.

> [!IMPORTANT]
> By default, a session that can't be reviewed is not stored. If the provider is down and the retries run out, Seshi drops what it was reviewing. To store it with only the usual redaction rules instead, set `on_failure = "skip"`.

## Policies (`[[review.policies]]`)

A policy has two steps. The `decision` model says `allow`, `redact`, or `drop` for each part of a session. For `redact`, the `redactor` model finds the text to remove. Seshi uses the first policy that matches a session.

| Key | Default | Description |
| --- | --- | --- |
| `id` | Required | The policy's name, recorded with every decision |
| `sources` | All | Only sessions from these sources. `"upload"` means laptops and direct uploads |
| `agents` | All | Only sessions from these agents, such as `"claude-code"` |
| `repos` | All | Only sessions from these projects, by name, such as `payroll` or `pay*`. A session with no project then never matches |
| `drop_when` | Four built-in cases | What must never be stored, one plain sentence each. Replaces the built-in cases |
| `on_failure` | `"drop"` | After the last retry, `"drop"` the session or `"skip"` the review |
| `retries` | `3` | How often to retry a failed call, up to `10` |
| `max_input_chars` | `100000` | Text sent in one call, at least `1000`. Seshi splits longer sessions between turns |
| `decision`, `redactor` | See below | The two steps |

Seshi compares `repos` with the session's project. For an upload from a laptop, that is the name of the repository's folder, such as `payroll`. The entries you write for [`capture.exclude`](config-capture.md#write-an-entry), such as `acme/payroll` or `github.com/acme/*`, never match here. If no policy matches a session, Seshi stores it without review.

`max_input_chars` has other defaults for two decision models. It is `40000` for `typesafe` without `long_context`, which can't take more, and `400000` for `langchain/raven-1` on `openrouter-decisions`. The redactor still gets at most `100000` at a time unless you set a value.

## Steps (`decision` and `redactor`)

```toml
[[review.policies]]
id = "default"
decision = { provider = "typesafe", api_key = { env = "TYPESAFE_API_KEY" } }
redactor = { provider = "anthropic", api_key = { env = "ANTHROPIC_API_KEY" } }
```

Both steps take these settings:

| Key | Default | Description |
| --- | --- | --- |
| `provider` | `"anthropic"` | Who runs the model. See [Providers](#providers) |
| `model` | The provider's | The model's name there |
| `api_key` | None | The provider's key. A [secret](config.md#keep-secrets-out-of-the-file), or [`{ stored = "<name>" }`](config-shared.md#save-a-review-key) |
| `base_url` | The provider's | Another address, such as a proxy or a model you host |
| `prompt`, `prompt_file` | Built in | Your own prompt, as text or as a file. Set one at most |
| `timeout` | `"60s"` | How long one call may take. `"10s"` for a decision model, or `"30s"` with `long_context` |
| `max_tokens` | `4096`, or `16000` for the redactor | The longest answer. An error for a decision model, which writes no text |
| `effort` | The model's | `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`. For `anthropic` only |
| `max_input_tokens` | `100000` | The most tokens in one call, at least `10000`. For `anthropic` only. Seshi splits a part that is over |

- **Write the full path in `prompt_file`.** Seshi reads the file at startup and on every reload.
- **You can't use `drop_when`** together with your own decision prompt, because the prompt replaces it.

### Settings for one step only

| Key | Step | Default | Description |
| --- | --- | --- | --- |
| `long_context` | `decision` | `false` | For `typesafe` only. Reads longer parts at once, and answers more slowly |
| `thresholds.drop`, `thresholds.redact` | `decision` | See [Providers](#providers) | For decision models only. How sure the model must be, above `0` and up to `1` |
| `categories` | `redactor` | `secret`, `personal`, `customer-data` | What to remove. Your list replaces the built-in one |

Each category has a `name` of up to 40 characters, a `description`, and optional `examples`. The name appears in the stored text as `[redacted:<name>]`:

```toml
[[review.policies]]
id = "default"
decision = { api_key = { env = "ANTHROPIC_API_KEY" } }

[review.policies.redactor]
provider = "anthropic"
api_key = { env = "ANTHROPIC_API_KEY" }

[[review.policies.redactor.categories]]
name = "customer-data"
description = "Names, emails and account numbers of our customers"
examples = ["the customer on account 4471"]
```

TOML can't add to a `redactor = { … }` written on one line, so write the redactor as a section when you list categories.

`thresholds.redact` can't be higher than `thresholds.drop`. If you set only `drop`, and set it below the default for `redact`, Seshi lowers `redact` to match.

### What the redactor takes from the decision step

If the redactor has no `provider`, or the same one as the decision step, it also uses the decision step's `model`, `base_url`, `effort`, `timeout`, and `max_input_tokens`. It uses the same `api_key` only if the address is the same, so a key never goes to an address you didn't pair it with.

With another provider, the redactor takes nothing, so give it a key of its own. A decision model can't be a redactor. If you use one for `decision`, name the redactor's provider.

## Providers

| `provider` | Default `model` | Default `base_url` | Thresholds (`drop`, `redact`) |
| --- | --- | --- | --- |
| `anthropic` | `claude-haiku-5-5` | `https://api.anthropic.com` | None |
| `openai-compatible` | Required | `https://api.openai.com/v1` | None |
| `typesafe` | `jev-latest` | `https://api.typesafe.ai` | `0.85`, `0.5` |
| `openai-decisions` | `gpt-6-luna` | `https://api.openai.com/v1` | `0.91`, `0.9` |
| `gemini-decisions` | `gemini-decision-2` | `https://generativelanguage.googleapis.com/v1beta` | `0.75`, `0.5` |
| `openrouter-decisions` | `langchain/raven-1` | `https://openrouter.ai/api/v1` | `0.7`, `0.5` |

The last four are decision models. They return a score for each answer instead of text, so they work only in the `decision` step.

Every provider needs an `api_key`, except `openai-compatible` with your own `base_url`. Include the version, such as `/v1`, in a `base_url` for any provider except `anthropic` and `typesafe`. For Amazon Bedrock or Google Vertex AI, use a gateway that speaks OpenAI's API. Seshi can't call them directly yet.

> [!WARNING]
> If a `base_url` starts with `http://` and is on another machine, your key and your sessions travel unencrypted. `seshi config check` and the server warn you, but don't stop it.

## Require review on laptops (`review.required`)

| Key | Default | Description |
| --- | --- | --- |
| `review.required` | `false` | In [serverless mode](serverless.md), don't upload without review |

In serverless mode each laptop runs the review, and needs the provider's key. This setting decides what happens on a laptop that has none:

- **`true`:** Uploads wait, and the status line shows `needs review key`.
- **`false`:** Seshi uploads with only the usual redaction rules, and `seshi doctor` shows a warning.

To add a key to a laptop, run `seshi review key set <provider>`. A server ignores this setting, because it always needs its keys to start.

In settings [shared through the bucket](config-shared.md), a policy with a key can use only the provider's own address. Otherwise, anyone who can edit those settings could send your key somewhere else.
