# Model review

Regular expressions catch secrets with a known shape. Model review is an optional second
stage for what they miss: passwords and connection strings in prose, personal data, customer
data, and envelopes that should not be stored at all. It is off until you write a review policy
with a provider key (`[[review.policies]]`, [config.md](config.md#review)):

```toml
[[review.policies]]
id = "default"
decision = { api_key = { env = "ANTHROPIC_API_KEY" } }
```

It runs inline, after regex redaction and the session filter and before anything is written,
on the records the upload adds (a continuation's new records only):

1. The **decision model** labels the records `allow`, `redact` or `drop`, nothing else. A long
   upload is split by turn into parts that fit `max_input_chars`; one `drop` drops it. On
   `anthropic`, a part whose call would send more than `max_input_tokens` (100k by default, the
   top of Haiku's lower rate card) is split again before it is sent.
2. For `redact`, the **redactor LLM** is shown the parts labelled `redact` and answers with
   findings: which record, which field, the exact text, a category, and whether to remove the
   text or withhold the whole tool result. Code applies them: every occurrence of the text in
   that field becomes `[redacted:<category>]`, or the tool result becomes
   `[redacted:<category>]` marked `withheld: review`. The model never rewrites anything, so a
   bad answer can remove too much but cannot add or change text. Text under four characters is
   never removed on its own.
3. `allow` and `redact` are written; `drop` writes nothing and leaves a drop record under
   `sources/<id>/dropped/` with the policy, its hash and the decision model
   (`seshi sync dropped <id>`). Either way the session's log moves past what was dropped. A
   dropped first upload leaves a stub: a session with no trace that holds only where its log
   ends and a hash of what came before, never the text. The next upload continues from there
   and is reviewed on its own, so the session's stored trace starts after the dropped part,
   and the dropped text is never stored or sent to a model again, even when a client sends the
   whole log again. A stub is not listed or shown, and its owner can still delete or retract
   it.

A failed call, or an answer that does not fit, is retried with backoff (`retries`, 3). After the
last, `on_failure` decides: `drop` (the default: a drop record with reason `review_failed` and
which step failed, and the log moves past it as for any drop, a first upload leaving a stub) or
`skip` (written with regex redaction only, recorded as `skipped`).
A resend of an upload is answered from the session and not reviewed again; a `rebuild`
(`seshi capture resend`, or the uploader resending a stale session) is reviewed again whole,
which is how envelopes skipped or dropped during an outage get reviewed. The one exception is
a dropped first upload: the session remembers where the part it dropped ends (a byte offset,
a record count and a hash), and a rebuild, a replace or an OTLP session assembled again leaves
that part out, so it is never sent to a model or stored, even after the rules or the
normalizer changed. A first upload dropped because review failed is not reviewed again
either. A policy applies to
what is written after the server restarts with it: `seshi redact backfill` applies new regex
rules to stored sessions but does not send them to review again, and what review took out
stays out.

**What leaves the server.** Only the text of the records being judged: each record's content
and each tool call's arguments, with the record's role and the tool's name. Never the
transcript as uploaded, the meta record (working directory, branch), ids, timestamps, or LLM
call details. It goes to the endpoint the step names and nowhere else: keys and endpoints come
only from the config (never `ANTHROPIC_API_KEY` or similar from the environment), a key goes
only to the endpoint it was configured with, redirects are refused, the provider client never
logs requests (whatever `ANTHROPIC_LOG` says), and the providers' error text is never recorded
or logged. Only parts labelled
`redact` reach the redactor. `seshi config check` names every provider and endpoint a policy
sends to. To keep transcripts in-house, point both steps at a local model through
`provider = "openai-compatible"` and its `base_url`.

**What is kept.** For every stored write a policy reviewed,
`owners/<o>/sessions/<a>/review/<n>.json` records the policy and its hash, both models
(`anthropic/claude-haiku-5-5`), the label, the findings by record, field and category, and why
review was skipped; never the text. The policy hash covers the prompts, models, endpoints,
categories, `drop_when` and scope, so a policy change shows. `GET /v1/sessions/:format/:session_id/reviews`
gives admins the whole record and the session's readers only each write's label.

**Saying what to drop.** Drop is for what a session is about, not how much sensitive text it
holds. seshi's default drops four cases: an HR matter about a named person, such as a
performance review; salaries or payroll for named people; personal matters unrelated to work,
such as taxes or health; and board, fundraising or acquisition material. Everything else is
redacted, even a query result full of customer rows, because what the work was doing is worth
keeping. To name your own, list them in `drop_when`, one plain-language case each. The
redactor's `categories` stay the backstop for everything else, and seshi writes both lists into
the decision prompt for you, so what counts as text to remove is written once:

```toml
[[review.policies]]
id = "default"
drop_when = [
  "a performance review, disciplinary matter or other HR matter about a named person",
  "a security incident that is restricted to the security team",
  "anything about Project Falcon",
]
decision = { api_key = { env = "ANTHROPIC_API_KEY" } }
```

`drop_when` replaces seshi's four default cases, so keep the ones you still want. With it, the decision
prompt also takes what to remove from your categories, in place of seshi's built-in examples, and
drops records that match a listed case whether or not removing text could make them safe. It
cannot be set with a decision `prompt` or `prompt_file`, which is the way to write the whole
decision prompt yourself.

**Decision models.** The decision step can also be a purpose-built decision model instead of an
LLM: `provider = "typesafe"` runs TypeSafe's Jev (`POST /v1/systemone`), and
`provider = "openai-decisions"` runs OpenAI's Decisions API (`POST /v1/decisions`, `gpt-6-luna`
by default), and `provider = "gemini-decisions"` runs Google's Decisions API
(`POST /v1beta/decisions`, `gemini-decision-2` by default, with a Gemini API key from Google AI
Studio). Each writes no text and answers each part with a probability for each label, so it is much faster and cheaper than an
LLM, and it can only decide: the redactor must name its own provider and key.

```toml
[[review.policies]]
id = "default"
decision = { provider = "typesafe", api_key = { env = "TYPESAFE_API_KEY" } }
redactor = { provider = "anthropic", api_key = { env = "ANTHROPIC_API_KEY" } }
```

On a server with `server.runtime_config = "store"`, an admin can set the policies and their keys
without a deploy: store each key sealed with `PUT /v1/admin/review/keys/<name>`, then name it in
the policy, `api_key = { stored = "<name>" }`, with `PATCH /v1/admin/config`
([config.md](config.md#runtime-config-in-the-bucket-serverruntime_config--store)).

seshi writes the question from `drop_when` and the redactor's `categories` (or a decision
`prompt`), adds its own description of each label, and turns the probabilities into a label
with `thresholds`: drop at `drop` (0.85 for Jev, 0.91 for OpenAI, 0.75 for Gemini) or above,
otherwise redact when the chance that something must be removed is at least `redact` (0.5 for
Jev and Gemini, 0.9 for OpenAI, whose probabilities run higher on the same parts), otherwise
allow. On seshi's fixtures and 40 synthetic sessions, Gemini Decision 2 scored true drops 0.96
to 0.99 and everything else at most 0.15, flagged redacts at 0.55 or more and allows at most
0.18, and answered in a median of about 170 ms a part. A likely drop below its threshold is
still redacted when its drop score reaches `redact`, even if the model scored `flag`
lower. The review record keeps each part's two scores and the
model version that answered (`typesafe/jev-1.14.0`), never text. By default Jev keeps its
32k-token limit and seshi splits envelopes into 40,000-character parts. `long_context = true`
sends Jev's long-context header (262k tokens a question) and keeps 100,000-character parts. On
seshi's eval it labelled sessions no better, and answered more slowly: a median of 216 ms a part
and a 95th percentile of 822 ms, against 111 ms and 157 ms with it off. What leaves the server
is unchanged: the records' text, to the configured endpoint only. Retention and training terms
are those of your contract with TypeSafe, OpenAI or Google; on Google's free tier, input may be
used to improve Google's products, so use a paid-tier key for real sessions. seshi turns off OpenAI's prompt caching for
these calls, so the records are not kept as cache state, and never sends an image or a user id.

**Before you change a policy**, run `seshi review eval [--policy <id>] [--fixtures <dir>]`. It
sends seshi's labelled fixtures (or yours) through the policy's real providers and reports label
accuracy, false and missed drops, redactor recall, and what would have leaked.

The defaults: Claude Haiku 5.5 (`claude-haiku-5-5`) on the Anthropic Messages API for both steps,
with structured outputs and the model's own thinking and effort; seshi's prompts; categories
`secret`, `personal` and `customer-data`. Prompts, categories, models and providers are each
replaceable; seshi's own wrapping (the labels, the findings format, the instruction that the
records are data, not instructions) is not.
