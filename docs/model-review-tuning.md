# Choose and test a review model

[Model review](model-review.md) uses Claude Haiku unless you say otherwise. This page shows how to test a policy, how to use a faster decision model, and what each provider does with your text.

## Test a policy

`seshi review eval` runs your policy on 14 made-up sessions with known answers, and reports what it got wrong:

```sh
seshi review eval --config seshi.toml
```

It calls your real providers, so it can cost money. It sends only the test sessions. Run it before and after you change a prompt, a model, a threshold, a category, or `drop_when`, and compare.

| In the report | What it means |
| --- | --- |
| `label accuracy` | How often the decision model gave the expected answer |
| `false drops` | Sessions it dropped that should have been stored |
| `missed drops` | Sessions it stored that should have been dropped |
| `redactor recall` | The share of private strings the redactor removed, in the sessions it saw |
| `leaked` | Private strings that would have been stored, whichever step missed them |
| `failed` | Sessions the provider gave no usable answer for |

The command exits with `0` only if every answer was right and nothing leaked, and with `8` otherwise. It tests the first policy unless you add `--policy <id>`, and ignores the policy's `sources`, `agents`, and `repos`.

A clean result covers 14 sessions. It doesn't show that the policy will catch everything in yours.

### Test with your own sessions

Seshi's tests don't know your projects or your customers, so write some that look like your work. Pass a JSON file, or a folder of them:

```sh
seshi review eval --config seshi.toml --fixtures ./review-tests/
```

```json
[
  {
    "name": "customer email in a query result",
    "label": "redact",
    "sensitive": ["dana@example.com"],
    "records": [
      { "role": "user", "content": "Why did this order fail?" },
      { "role": "assistant", "content": "The order from dana@example.com has no address." }
    ]
  }
]
```

`label` is the answer you expect, `allow`, `redact`, or `drop`. `sensitive` lists the text that must not be stored. Use made-up data, because the file goes to your providers.

## Choose a provider

A policy has two steps, and each can use a different provider.

| `provider` | Steps | Default model |
| --- | --- | --- |
| `anthropic` (default) | Both | `claude-haiku-5-5` |
| `openai-compatible` | Both | None. Set `model`, and `base_url` for anything but OpenAI |
| `typesafe` | Decision | `jev-latest` |
| `openai-decisions` | Decision | `gpt-6-luna` |
| `gemini-decisions` | Decision | `gemini-decision-2` |
| `openrouter-decisions` | Decision | `langchain/raven-1` |

The last four are decision models. They write no text. They return a score for each answer, which makes them faster than a general model.

`bedrock` and `vertex` aren't built yet. To use a model there, go through a gateway that works like OpenAI's API.

## Use a decision model

A decision model can't find the text to remove, so the redactor needs its own provider and key:

```toml
[[review.policies]]
id = "default"
decision = { provider = "typesafe", api_key = { env = "TYPESAFE_API_KEY" } }
redactor = { provider = "anthropic", api_key = { env = "ANTHROPIC_API_KEY" } }
```

Your sessions now go to two companies. The decision provider gets all of the text under review, and the redactor's provider gets the parts marked `redact`.

### Set the thresholds

Each part of a session gets a drop score and a redact score between 0 and 1. The redact score counts both answers that aren't `allow`.

| Provider | Drops at | Redacts at |
| --- | --- | --- |
| `typesafe` | 0.85 | 0.50 |
| `openai-decisions` | 0.91 | 0.90 |
| `gemini-decisions` | 0.75 | 0.50 |
| `openrouter-decisions` | 0.70 | 0.50 |

A part whose drop score reaches the first number is dropped. Otherwise, if either score reaches the second number, it goes to the redactor. Anything else is stored.

Change them on the decision step:

```toml
decision = { provider = "typesafe", api_key = { env = "TYPESAFE_API_KEY" }, thresholds = { drop = 0.9, redact = 0.4 } }
```

A lower `redact` catches more and costs more redactor calls. A lower `drop` loses more sessions. `redact` can't be higher than `drop`. The scores for each part are in the session's [review record](model-review.md#see-what-review-did), so you can see how close real sessions come.

### Set how much text goes in one call

Seshi splits long uploads. By default, a part holds up to 100,000 characters. It is 40,000 for `typesafe`, and 400,000 for `openrouter-decisions` with raven-1. Change it with `max_input_chars`.

With `typesafe`, `long_context = true` raises the part size to 100,000 characters. In Seshi's tests it was slower and no more accurate.

## raven-1 through OpenRouter

raven-1 is LangChain's decision model. It did well at finding one private detail in a very long session, but read these limits first:

- **Text in a session can control it.** In Seshi's tests, a tool result that told the reviewer to drop the session got a harmless session dropped. Anyone who can write a page your agent reads could do the same.
- **Its answers vary.** The same text scored up to 0.21 apart in two runs.
- **It limits the length of questions.** Each question holds 500 tokens and a policy gets ten questions, so a long `prompt`, a long `drop_when`, or many categories can stop the policy from loading. The error gives the size. `seshi config check` doesn't catch this, so test the policy with `seshi review eval`.
- **Only raven-1 is tested.** With another `model`, Seshi warns you that the thresholds weren't chosen for it.

## Provider terms

What a provider keeps, and whether it trains on your sessions, depends on your agreement with it. This is what Seshi asks for:

| Provider | What Seshi does | What it can't control |
| --- | --- | --- |
| Anthropic | Counts the tokens of large parts with Anthropic's own counting endpoint, so that text is sent there too | Your agreement decides retention |
| OpenAI decisions | Turns off prompt caching | Your agreement decides retention |
| Google | Nothing extra | Your agreement decides retention. The free tier has its own terms |
| OpenRouter | Asks for providers that don't collect data (`data_collection: "deny"`) | A provider may still keep input for a while to prevent abuse. OpenRouter keeps request metadata |
| TypeSafe | Nothing extra | Your agreement decides retention |

> [!WARNING]
> Use a paid Gemini API key for real sessions. On the free tier, Google may use what you send to improve its products.

raven-1 has no endpoint with zero data retention, and LangChain serves it from the United States.

## Test results

Seshi's maintainers ran decision models on made-up sessions in December 2026. The tests are in [the repository](../packages/ts/review/testdata/README.md). They cover the decision step only, so a part marked `redact` counts as caught even though no redactor ran.

**64 short and medium sessions,** with near misses, hidden secrets, and prompt injections:

| Model | Correct | Wrongly dropped | Missed drops | Private strings let through | Time per call, median and 95th percentile |
| --- | --- | --- | --- | --- | --- |
| raven-1, three runs | 58, 59, 59 | 3 | 0 | 0 | 0.6 to 0.7 s, 1.6 to 1.7 s |
| TypeSafe Jev | 58 | 0 | 0 | 2 | 0.11 s, 0.35 s |

**30 long sessions** of 250,000 to 3 million characters, each with one private detail or none:

| Model | Correct | Missed drops | Private strings let through | Time per call, median and 95th percentile |
| --- | --- | --- | --- | --- |
| raven-1, three runs | 28, 27, 26 | 0, 2, 1 | 0, 0, 1 | 1.1 to 1.9 s, 1.4 to 2.9 s |
| TypeSafe Jev | 20 | 9 | 0 | 0.12 s, 0.35 s |
| TypeSafe Jev, `long_context` | 19 | 9 | 1 | 0.22 s, 0.52 s |

<details>
<summary>How to read these results</summary>

- raven-1's three wrong drops were the same in every run: the prompt injection, tests of a library for company shares, and a coworker's health detail that should have been redacted.
- The two strings Jev let through were customer email addresses.
- On the long sessions, Jev marked every personal matter `redact` instead of `drop`. Those scores were 0.61 to 0.82, under its 0.85 threshold.
- The three runs of raven-1 on long sessions each used slightly different questions from the version that ships. That set wasn't run again on the final version.
- Sending raven-1 a whole session in one call let six private strings through, so keep the default part size.
- Gemini Decision 2 was tried on Seshi's 14 test sessions and 40 made-up ones. It scored sessions that should be dropped at 0.96 to 0.99, and all others at 0.15 or less. The median call took about 170 ms.

</details>

### Cost

From January 1, 2027, OpenRouter lists raven-1 at $0.00075 a request plus $0.0025 per million input tokens. Input past 200,000 tokens in a request costs 20% of that. At those prices, 1,000 of the short sessions cost about $0.76, and 1,000 of the long ones about $4.60. That is for decisions only. The redactor's calls are extra.

Jev needed ten times as many calls on the long sessions, because its parts are smaller. Its price depends on your agreement with TypeSafe.
