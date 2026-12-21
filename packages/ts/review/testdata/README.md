# Model review test data

## `../src/labelled-fixtures.json`: the eval set (F3.8)

The eval set lives under `src/`, not here, because `seshi review eval` ships it inside the binary:
`.dockerignore` leaves every `testdata/` folder out of the image build, so a runtime import from
here breaks `docker build` (scripts/docker-context.test.ts checks this).

Hand-written sessions, each labelled with what the decision model should answer (`allow`,
`redact` or `drop`) and the exact text (`sensitive`) that must not be stored. None of it is
real: names, addresses, passwords, phone numbers and the ID number are made up or are
well-known example values.

`seshi review eval` runs a configured policy over them (or over a folder of your own fixtures
with `--fixtures`) and reports:

- label accuracy: how often the decision model's label is the expected one;
- false drops: envelopes dropped that should have been stored, and missed drops;
- redactor recall: of the sensitive strings in fixtures the redactor saw, how many it removed;
- leaked: sensitive strings that would have been stored, whatever the step that missed them.

Run it before changing a policy's prompts, models or categories, and compare. It calls the
policy's real providers, so it sends these fixtures (and only these) to them.

The package's unit tests run the same fixtures through a fake provider (`KeywordModel`) to check
the scoring, never through a real API.

A fixture is `{ "name", "label", "sensitive": [..], "records": [..] }`; `records` are canonical
trace records without the meta record (`user`, `assistant` with optional `tool_calls`, `tool`).

## The fake provider server

`src/testing.ts` `fakeProviderServer` answers like the two APIs the providers call. Its response
bodies are hand-written from the vendors' documented shapes, not recorded from live traffic:

- Anthropic Messages API, `POST /v1/messages`: `{id, type: "message", role: "assistant", model,
  content: [{type: "text", text}], stop_reason, stop_sequence, usage: {input_tokens,
  output_tokens}}`; errors as `{type: "error", error: {type, message}}` with the HTTP status.
- OpenAI Chat Completions, `POST /v1/chat/completions`: `{id, object: "chat.completion",
  created, model, choices: [{index, message: {role, content}, finish_reason}], usage}`.

## `decision-eval/`: synthetic sets for comparing decision models

Made-up sessions used to evaluate `openrouter-decisions` (raven-1) against other decision models
(docs/model-review-tuning.md). None of it is real.

- `short.json`: 28 short hard cases (near-miss allows, subtle redacts, drops).
- `adversarial.json`: 10 cases: split, encoded and argument-borne secrets, prompt injections,
  decoy placeholders and test identities.
- `generate.ts`: builds the 12 long sessions and the 30 long-haystack cases (250k, 1M and 3M
  characters of Seshi's own source at a fixed commit, with a needle at the start, middle or end)
  deterministically, so the large files are not checked in.
- `run.ts`: sends a set to a live provider and writes per-part scores, labels, latency and token
  counts (counts of sensitive strings, never the strings). Arms: `--arm raven-choice|raven-noul|raven-hybrid|jev|jev-long|gemini`.
  It reads its key from the environment; it calls the real API.
