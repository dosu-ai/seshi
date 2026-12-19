# Model review

Regular expressions detect secrets with predictable formats. Model review is an optional second stage that catches what regular expressions miss: passwords and connection strings in prose, personal data, customer data, and entire sessions that should not be stored at all.

Model review is disabled by default. Enable it by defining a review policy with a provider API key (`[[review.policies]]`, see [Review configuration](config.md#review)):

```toml
[[review.policies]]
id = "default"
decision = { api_key = { env = "ANTHROPIC_API_KEY" } }
```

## How the review pipeline works

Model review runs inline after regex redaction and the session filter, before any data is written. It evaluates only the newly added records of each upload (for a continuation, only the new records).

1. **Classify (`decision` model).** The decision model assigns each upload part a single label: `allow`, `redact`, or `drop`.
   - Long uploads are split along turn boundaries into parts that fit within `max_input_chars`. If any part receives `drop`, the entire upload is dropped.
   - On `anthropic`, any part that would exceed `max_input_tokens` (100,000 by default, the upper bound of Haiku's lower pricing tier) is split further before sending.
2. **Identify findings (`redactor` LLM).** For parts labeled `redact`, the redactor model inspects only those parts and returns structured findings: the record index, field name, exact substring, category, and whether to remove the substring or withhold the entire tool result.
   - Deterministic code applies the findings: every occurrence of the matched text in that field becomes `[redacted:<category>]`, or the entire tool result becomes `[redacted:<category>]` marked `withheld: review`.
   - Because the model never rewrites transcripts directly, a poor model response can over-redact but cannot fabricate or alter text.
   - Substrings shorter than four characters are never removed on their own.
3. **Store or drop.** Uploads labeled `allow` or `redact` are written to the store. Uploads labeled `drop` write nothing to the session trace and record a drop entry under `sources/<id>/dropped/` containing the policy ID, policy hash, and decision model (inspect with `seshi sync dropped <id>`).
   - In all cases, the session's log offset advances past the evaluated segment.
   - When a session's *first* upload is dropped, Seshi writes a **stub**: a traceless session recording only where the dropped prefix ended (byte offset, record count) and a hash of the dropped prefix, never any text. Subsequent uploads continue after that offset and are reviewed independently, so the stored trace begins after the dropped segment and dropped content is never stored or re-sent to a model even if a client uploads the full log again. Stubs are excluded from session listings and reads, though owners can still delete or retract them.

### Failures, retries, and re-review

- **Retries and fallback:** Failed API calls and malformed responses are retried with exponential backoff (`retries`, default `3`). Once retries are exhausted, `on_failure` controls the outcome:
  - `drop` (default): records a drop entry with reason `review_failed` and the failing step, then advances the log offset like any drop (leaving a stub on a first upload).
  - `skip`: stores the upload with regex redaction only and marks its review status as `skipped`.
- **Resends vs. rebuilds:** Resending an already-processed upload is answered from the stored session without re-running model review. A `rebuild` (triggered by `seshi capture resend` or when the uploader resends a stale session) re-reviews the entire session, allowing envelopes skipped or dropped during a provider outage to be reviewed later.
- **Dropped first-upload permanence:** Because a dropped first upload stores the dropped prefix's byte offset, record count, and hash, subsequent rebuilds, replacements, and reassembled OTLP sessions omit that prefix. It is never stored or sent to a model again, even if rules or normalizers change, and even when the first upload was dropped due to `review_failed`.
- **Policy updates and backfills:** Policy changes apply only to writes processed after the server restarts with the updated policy. `seshi redact backfill` applies new regex rules to stored sessions without re-running model review; text previously removed by model review stays removed.

## Data boundaries and audit records

### What leaves the server

Only the text under evaluation is sent to review providers: each record's content and each tool call's arguments, paired with record roles and tool names. Raw uploaded transcripts, metadata records (working directory, branch), IDs, timestamps, and LLM call details are never sent.

- **Strict endpoint and key isolation:** API keys and endpoints come exclusively from Seshi's configuration (never implicitly from ambient environment variables like `ANTHROPIC_API_KEY`). Each key is sent only to its configured endpoint.
- **No redirects or request logging:** HTTP redirects are refused, provider SDKs never log requests (regardless of `ANTHROPIC_LOG`), and provider error response bodies are never recorded or logged.
- **Minimal redactor exposure:** Only parts labeled `redact` are sent to the redactor model.
- **Verify egress:** Run `seshi config check` to list every provider and endpoint each policy contacts.

> [!TIP]
> To keep all transcript data inside your own infrastructure, point both the decision and redactor steps at a self-hosted model using `provider = "openai-compatible"` and `base_url`.

### What is stored

For every stored write reviewed by a policy, Seshi writes an audit record to `owners/<o>/sessions/<a>/review/<n>.json` containing:

- The policy ID and hash (covering prompts, models, endpoints, categories, `drop_when`, and scope so policy changes are auditable)
- Both model identifiers (for example, `anthropic/claude-haiku-5-5`)
- The assigned label (`allow`, `redact`, or `drop`)
- Findings indexed by record, field, and category (never the matched text)
- The skip reason, if review was skipped

`GET /v1/sessions/:format/:session_id/reviews` returns the full audit record to admins and returns only each write's label to regular session readers.

## Configuring drop criteria

Use `drop` based on what a session is *about*, not the volume of sensitive text it contains. By default, Seshi drops four categories:

1. HR matters involving a named person (such as layoffs, terminations or a performance review).
2. Salaries or payroll for named individuals.
3. Personal matters unrelated to work (such as taxes or health).
4. Board, fundraising, or acquisition material.

Everything else is redacted rather than dropped, including a query result full of customer rows, so the underlying engineering work is preserved.

Changing the default drop cases changes the default decision prompt, so the policy hash recorded with each decision changes too. Layoffs and terminations were added to the first case in December 2026; a policy with its own `drop_when` or decision prompt is unaffected.

To define your own drop criteria, list plain-language rules in `drop_when`. The redactor's `categories` remain the backstop for everything else, and Seshi injects both lists into the decision prompt automatically so redaction rules are maintained in one place:

```toml
[[review.policies]]
id = "default"
drop_when = [
  "layoffs, terminations, a performance review, disciplinary matter or other HR matter about a named person",
  "a security incident that is restricted to the security team",
  "anything about Project Falcon",
]
decision = { api_key = { env = "ANTHROPIC_API_KEY" } }
```

> [!IMPORTANT]
> Setting `drop_when` replaces all four built-in drop cases, so explicitly include any defaults you want to retain. With `drop_when` set, the decision prompt also builds its redaction examples from your `categories` instead of Seshi's built-in examples, and drops records matching any listed case even if redacting text could make them safe. You cannot combine `drop_when` with a custom decision `prompt` or `prompt_file`.

## Purpose-built decision models

Instead of running an LLM for classification, you can configure the decision step to use a dedicated decision model. These models generate no text and return per-label probabilities, making them significantly faster and less expensive than an LLM.

| Provider | Endpoint | Default model | Default `drop` threshold | Default `redact` threshold |
| --- | --- | --- | --- | --- |
| `typesafe` (TypeSafe Jev) | `POST /v1/systemone` | Jev | `0.85` | `0.50` |
| `openai-decisions` | `POST /v1/decisions` | `gpt-6-luna` | `0.91` | `0.90` |
| `gemini-decisions` | `POST /v1beta/decisions` | `gemini-decision-2` (Gemini API key from Google AI Studio) | `0.75` | `0.50` |

Because decision models only classify, you must configure a separate LLM provider and key for the `redactor` step:

```toml
[[review.policies]]
id = "default"
decision = { provider = "typesafe", api_key = { env = "TYPESAFE_API_KEY" } }
redactor = { provider = "anthropic", api_key = { env = "ANTHROPIC_API_KEY" } }
```

On a server configured with `server.runtime_config = "store"`, admins can configure review policies and sealed API keys without redeploying: store each key via `PUT /v1/admin/review/keys/<name>`, then reference it with `api_key = { stored = "<name>" }` via `PATCH /v1/admin/config` ([Runtime config in the bucket](config.md#runtime-config-in-the-bucket-serverruntime_config--store)).

### Scoring and thresholds

Seshi constructs the decision input from `drop_when` and the redactor's `categories` (or a custom decision `prompt`), adds label descriptions, and maps returned probabilities to labels using `thresholds`:

- **`drop`:** The drop probability is greater than or equal to the `drop` threshold.
- **`redact`:** Otherwise, the redaction probability is greater than or equal to the `redact` threshold (OpenAI's default `0.90` is higher because its probabilities run higher on the same inputs). A near-drop below the `drop` threshold is also labeled `redact` if its drop probability reaches `redact`, even when the `flag` score is lower.
- **`allow`:** All other parts.

The review audit record stores each part's two probability scores and the answering model version (for example, `typesafe/jev-1.14.0`), never transcript text.

### Latency and context settings

- **Gemini Decision 2:** Across Seshi's fixtures and 40 synthetic sessions, Gemini Decision 2 scored true drops at 0.96–0.99 and non-drops at <= 0.15, flagged redacts at >= 0.55 and allows at <= 0.18, with a median latency of ~170 ms per part.
- **TypeSafe Jev (`long_context`):** By default, Jev uses its 32k-token limit and Seshi splits uploads into 40,000-character parts. Setting `long_context = true` sends Jev's long-context header (262k tokens per request) and increases part size to 100,000 characters. In Seshi's evaluation, `long_context = true` did not improve classification accuracy and increased latency (median 216 ms, p95 822 ms vs. median 111 ms, p95 157 ms with it disabled).

### Provider privacy terms

Decision models receive the same minimal text payload sent exclusively to the configured endpoint. Retention and training terms are governed by your agreement with TypeSafe, OpenAI, or Google. Seshi disables OpenAI prompt caching on these calls so records are not retained as cache state, and never sends images or user IDs.

> [!WARNING]
> On Google's free tier, Gemini API inputs may be used to improve Google's products. Always use a paid-tier Gemini API key for real sessions.

## Evaluating policy changes

Before deploying changes to a review policy, run the evaluation suite:

```sh
seshi review eval [--policy <id>] [--fixtures <dir>]
```

The command sends Seshi's labeled fixtures (or your custom fixtures directory) through the policy's configured providers and reports label accuracy, false and missed drops, redactor recall, and any content that would have leaked.

## Defaults

When fields are omitted from a policy, Seshi uses:

- **Models and provider:** Claude Haiku 5.5 (`claude-haiku-5-5`) via the Anthropic Messages API for both `decision` and `redactor`, using structured outputs along with the model's default thinking and effort settings.
- **Prompts and categories:** Seshi's built-in prompts and the default categories `secret`, `personal`, and `customer-data`.

You can override prompts, categories, models, and providers individually. Seshi's core framing wrapper (the label schema, the findings format, and the prompt-injection boundary stating that records are data rather than instructions) cannot be overridden.
