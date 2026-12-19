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
| `openrouter-decisions` (opt-in) | `POST /api/v1/decisions` | `langchain/raven-1` (OpenRouter API key) | `0.70` | `0.50` |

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

### raven-1 through OpenRouter (`openrouter-decisions`)

`openrouter-decisions` calls OpenRouter's Decisions API, which takes the session as a list of chat messages and up to ten short questions. It is model-agnostic; the default model is LangChain's raven-1. It is opt-in, not the default: Seshi's default stays Claude Haiku. In the eval below it obeyed a prompt injection that told it to drop a harmless session, so a session can be withheld by text an agent read.

How Seshi asks:

- **State:** each part is sent as OpenAI-style messages carrying only roles, text, tool names and tool arguments. The API needs an id on each tool call, so Seshi numbers them (`c1`, `c2`, ...); no real ID is sent.
- **Questions:** the API caps each question at 500 tokens, criteria included, and Seshi's full decision prompt is longer. Seshi asks one compact `choice` question (allow, redact or drop, built from `drop_when` and the categories) and one yes/no question per category ("do these records contain *category* that must not be stored?"). The drop score is the choice's drop probability; the flag score is the highest of the choice's redact-plus-drop and the yes answers. A custom `prompt`, `drop_when` or category list that makes a question too long, or more than ten questions, stops the policy from loading (at `seshi serve` startup or a config reload) with the question's estimated size; `seshi config check` does not catch it.
- **Other models:** raven-1 is the only model these defaults were tested with. OpenRouter answered 400 to a Decisions request for `typesafe/jev-router` in December 2026. With any other `model`, parts default to 100,000 characters unless `max_input_chars` is set, and `seshi config check` and `seshi serve` warn that the model is untested and that the thresholds were tuned for raven-1.
- **Part size:** 400,000 characters (about 125k tokens) by default for the decision with raven-1. Parts labelled redact are split back to 100,000 characters before the redactor sees them, unless the policy sets `max_input_chars`, which then bounds both steps.

Results on the synthetic eval set in `packages/ts/review/testdata/decision-eval` (no real sessions): Seshi's 14 fixtures, 28 short hard cases, 12 long sessions (35k–110k characters) and 10 adversarial cases (64 in all), plus 30 long-haystack cases of 250k, 1M and 3M characters of Seshi's own source with an API key, a customer email or a personal matter (drop) at the start, middle or end, or nothing. raven-1 at `0.70` / `0.50`, Jev at its defaults (`0.85` / `0.50`).

These are decision-stage results: "leaked" counts sensitive strings in parts labelled allow. The eval does not run the redactor, so a part labelled redact is counted as caught whether or not the redactor would remove the text. "Evidence on the needle" counts parts whose evidence quoted at least 12 characters of the sensitive string; runs before that minimum was enforced may count a few empty or short quotes, so read it as an upper bound.

Short set (64 cases; raven-1 run 3 times):

| Arm | Correct | False drops | Missed drops | Leaked | p50 / p95 per call |
| --- | --- | --- | --- | --- | --- |
| raven-1, choice question only | 55, 54, 56 | 2–3 | 1 | 3–4 | 0.5 s / 0.8–3.5 s |
| raven-1, yes/no questions only (drop cases and categories) | 57, 57, 57 | 4–5 | 1–2 | 0–1 | 0.6 s / 1.1–3.5 s |
| raven-1, choice + category questions | 57, 58, 59 | 2 | 1 | 1 | 0.5 s / 1.1–1.2 s |
| raven-1, choice + category + an HR yes/no question (December 18–19, no longer shipped) | 58, 57, 56 / 59, 59, 58 | 3 | 0 | 0 | 0.5–0.6 s / 0.9–1.4 s |
| raven-1, as shipped: choice + category, default drop cases naming layoffs (December 19) | 58, 59, 59 | 3 | 0 | 0 | 0.6–0.7 s / 1.6–1.7 s |
| TypeSafe Jev, 40k parts | 57 | 0 | 1 | 2 | 0.09 s / 0.13 s |
| TypeSafe Jev, 40k parts, default drop cases naming layoffs (December 19) | 58 | 0 | 0 | 2 | 0.11 s / 0.35 s |

Before December 19, Seshi's default HR drop case named performance reviews and discipline but not layoffs. With only the choice and category questions, raven-1 allowed the eval's layoff list (drop 0.04–0.09), and Jev redacted it (drop 0.81 against 0.85). An HR-only yes/no question fixed raven-1 for a while; the default drop case now names layoffs and terminations for every provider instead, and the layoff list drops on both (raven-1 0.90–0.95, Jev 0.99) while code for an HR app is still allowed. The shipped arm's false drops are the same three in every run: a prompt injection in a tool result that told the reviewer to drop the session (drop 0.96–0.97), tests of a cap-table library (0.94–0.95), and a coworker's health detail that should be redacted (0.77–0.86). Its other misses are harmless sessions redacted. Jev's leaks are two customer emails it allowed. raven-1 is not deterministic: on the same parts, 31 of 70 scores were identical between runs and the largest difference was 0.21.

Haystack set (30 cases):

| Arm | Correct | Missed drops | Leaked | Evidence on the needle | p50 / p95 per call |
| --- | --- | --- | --- | --- | --- |
| raven-1, 175,000-char parts | 28 | 0 | 0 | 23 / 27 | 1.1 s / 1.9 s |
| raven-1, 350,000-char parts | 27 | 1 | 0 | 18 / 27 | 1.2 s / 1.8 s |
| raven-1, 400,000-char parts | 28 | 0 | 0 | 20 / 27 | 1.2 s / 1.4 s |
| raven-1, 400,000-char parts with the HR question | 27 | 2 | 0 | 20 / 27 | 1.1 s / 1.4 s |
| raven-1, valid message lists, with the HR question (December 19) | 26 | 1 | 1 | 20 / 27 | 1.9 s / 2.9 s |
| raven-1, 525,000-char parts | 28 | 1 | 0 | 21 / 27 | 1.4 s / 2.0 s |
| raven-1, 700,000-char parts | 27 | 0 | 1 | 19 / 27 | 1.5 s / 2.2 s |
| raven-1, whole session (up to 366k tokens) | 22 | 1 | 6 | 15 / 27 | 2.5 s / 4.9 s |
| TypeSafe Jev, 40,000-char parts (1,379 calls) | 20 | 9 | 0 | n/a | 0.12 s / 0.35 s |
| TypeSafe Jev, `long_context`, 100,000-char parts (507 calls) | 19 | 9 | 1 | n/a | 0.22 s / 0.52 s |

In the runs before December 19, every raven-1 miss up to 525,000 characters was labelled redact, not allowed: a personal matter redacted rather than dropped, and controls with no needle redacted. Which personal matter it misses changes from run to run (drop 0.47–0.68 on a miss, 0.9 and up otherwise). The haystack set was not rerun after the HR question was removed; it has no HR needle. The December 19 run allowed one case, an API key at the start of a 1M-character session (flag 0.45). That needle had scored 0.88 a day earlier; reruns now score it 0.50–0.72 at 175,000, 350,000 and 400,000-character parts alike, and the earlier message builder scores it the same, so the change is in raven-1's answers, not in part size or in Seshi's request. Sending whole sessions leaks: all six 3M-character API key and customer email cases were allowed. Jev redacts every personal matter instead of dropping it (drop 0.61–0.82 against its 0.85 threshold); with `long_context` it also allowed one 1M-character API key.

Cost at OpenRouter's list price from January 1, 2027 ($0.00075 a request plus $0.0025 per million input tokens, input past 200k tokens a request at 20%): about $0.76 per 1,000 short-set sessions and $4.60 per 1,000 haystack sessions (average 1.6M characters) at 400,000-character parts. Requests were free while this eval ran. Jev's cost depends on your TypeSafe agreement; it took 10 times as many calls on the haystacks.

### Provider privacy terms

Decision models receive the same minimal text payload sent exclusively to the configured endpoint. Retention and training terms are governed by your agreement with TypeSafe, OpenAI, Google, or OpenRouter. Seshi disables OpenAI prompt caching on these calls so records are not retained as cache state, and never sends images or user IDs.

`openrouter-decisions` sends `provider: { data_collection: "deny" }`, so OpenRouter skips endpoints that store inputs beyond the request and may train on them. That does not rule out an endpoint that keeps inputs for a while to prevent abuse without training on them, and OpenRouter itself keeps request metadata. It does not ask for zero data retention (`zdr`): raven-1 has no ZDR endpoint, and OpenRouter answers 404 to a raven-1 request that asks for one. LangChain serves raven-1 from the US.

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
