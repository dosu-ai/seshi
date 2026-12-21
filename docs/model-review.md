# Model review

Model review asks a language model to read each session before Seshi stores it. It looks for what [redaction rules](redaction.md) can't match, such as a password in a sentence, personal or customer data, or a session that shouldn't be stored at all. It is off until you add a policy.

> [!IMPORTANT]
> Review sends the text of your sessions to the model provider you choose, and it can miss things. It lowers the risk of storing private text. It doesn't remove it.

| Page | What it covers |
| --- | --- |
| Model review (this page) | Turn it on, see what is sent and stored, and choose what to drop |
| [Choose and test a review model](model-review-tuning.md) | Test a policy with `seshi review eval`, use a decision model, and compare results |

## Turn it on

These steps are for a server. For a bucket without a server, see [Serverless mode](#review-in-serverless-mode).

1. Add a policy to `seshi.toml`. This one uses Claude Haiku for both steps of the review:

   ```toml
   [[review.policies]]
   id = "default"
   decision = { api_key = { env = "ANTHROPIC_API_KEY" } }
   ```

2. Check the config. It lists every provider that will receive session text:

   ```sh
   seshi config check --config seshi.toml
   ```

   ```text
   note: review policy 'default' sends envelopes to anthropic at https://api.anthropic.com (decision: claude-haiku-5-5)
   note: review policy 'default' sends envelopes to anthropic at https://api.anthropic.com (redactor: claude-haiku-5-5)
   ok: …/seshi.toml
   ```

3. Try the policy on made-up sessions that ship with Seshi. This calls the provider, so it can cost money:

   ```sh
   seshi review eval --config seshi.toml
   ```

4. [Reload the server](config.md#reloading) or restart it.

Seshi now reviews every session it receives or imports. Sessions you already have stay as they are. Neither a new policy nor `seshi redact backfill` reviews them.

### Review only some sessions

Add any of these to a policy. Seshi uses the first policy that matches, so put narrow ones first.

| Setting | Matches |
| --- | --- |
| `sources` | [Source](config-sources.md) IDs. `upload` means uploads from laptops |
| `agents` | Session formats, such as `claude-code` |
| `repos` | The session's project name, with `*` as a wildcard, such as `payroll` or `pay*`. Not `acme/payroll`, which never matches. A session without a project matches only a policy that leaves `repos` out |

A session that matches no policy isn't reviewed, and nothing records that it wasn't.

## What happens to a session

Review runs after the redaction rules and the [session filter](config-server.md#which-sessions-are-too-short-to-store-filter), and before Seshi writes the session. First, a **decision** model picks one of three answers. If the answer is `redact`, a second model, the **redactor**, finds the text to remove.

| Answer | What Seshi stores |
| --- | --- |
| `allow` | The session, as the redaction rules left it |
| `redact` | The session, with each piece of text the redactor found replaced by `[redacted:<category>]`. A whole tool result can be withheld |
| `drop` | Nothing from this upload, except a record that it was dropped |

The redactor points at exact text, and Seshi removes it. The model never rewrites your session. It can remove too much or too little, but it can't add or change words. It can't remove a piece of text shorter than four characters, unless it withholds the whole tool result.

Know these limits before you rely on review:

- **It judges one upload at a time.** A long session arrives in many uploads, and the model sees only the new part of each one. Seshi splits a large upload into parts. If one part is dropped, the whole upload is.
- **It reads messages, reasoning, and tool inputs and results.** It doesn't read labels, the branch, the project name, or the error messages and parameters of LLM calls.
- **It doesn't cover raw trace records.** For [OpenTelemetry](otlp.md) and [Datadog](datadog.md) sources, Seshi stores each span in the bucket before review, with only the redaction rules applied. Spans stay there even if review drops or redacts the session, until you delete it. `seshi sessions rm` can't find a session that was never published, so delete its `spans/` folder from the bucket yourself.
- **Text can try to steer it.** The prompts tell the model that session text is data and not instructions, but a page your agent read can still sway its answer.

### After a drop

Later parts of the session are reviewed and stored as usual. If the first upload was dropped, the stored session begins after it, and Seshi keeps only the position, size, and hash of the missing part.

> [!WARNING]
> A dropped beginning is gone from Seshi for good. Sending the session again leaves it out, even if you change the policy, and even if it was dropped because the provider was down. If you would rather store such sessions with the redaction rules alone, set `on_failure = "skip"`.

Your agent's own log on the laptop isn't touched.

## What is sent, and under whose key

| | With a server | In serverless mode |
| --- | --- | --- |
| Who calls the provider | The server | Each laptop |
| Whose key | The one your policy names, on the server | The one on that laptop |

**Seshi sends** the text of the records it is judging, with their roles, field names, and tool names, after the redaction rules have run. It also sends the policy's instructions, which include your `drop_when` cases and categories. The decision model gets every record. The redactor gets only the parts marked `redact`.

**Seshi doesn't send** the raw transcript, IDs, timestamps, the owner, labels, or the session's working directory, branch, and project. Any of those can still appear inside a message or a command, and then it is sent with that text.

Each key goes only to the endpoint configured for it. Seshi refuses redirects, turns off request logging in the providers' libraries, and never records the body of a provider's error.

What the provider keeps, and whether it trains on your text, depends on your agreement with it. Read [Provider terms](model-review-tuning.md#provider-terms) before you choose one.

### Keep sessions inside your network

Point the policy at a model you host, through any API that works like OpenAI's chat completions:

```toml
[[review.policies]]
id = "default"
decision = { provider = "openai-compatible", model = "your-model", base_url = "https://llm.internal.acme.com/v1" }
```

The redactor uses the same model unless you configure another. Seshi warns you if a key would travel over plain `http` to another machine.

## Review in serverless mode

Each laptop runs the review itself, with its own key. An admin adds the policy to the team's [shared settings](serverless-admin.md#change-shared-settings), and each person saves a key:

```sh
seshi review key set anthropic
```

> [!WARNING]
> By default, a laptop without a key still uploads its sessions, unreviewed. Seshi marks them `skipped` and `seshi doctor` warns about it. To hold uploads until there is a key, set `required = true` under `[review]` in the shared settings.

A saved key goes only to the provider's own address, never to a `base_url` from the shared settings. See [Model review keys](serverless-admin.md#set-up-model-review-keys).

## When the provider fails

Seshi tries a failed call again, up to `retries` times (3 by default). It doesn't try again if the provider rejects your key or the model refuses. If it has no usable answer, `on_failure` decides:

| `on_failure` | What happens |
| --- | --- |
| `"drop"` (default) | Nothing from the upload is stored. The drop is recorded with the reason `review_failed` |
| `"skip"` | The upload is stored with only the redaction rules applied, and marked `skipped` |

With `drop`, an outage at your provider costs you sessions, and a wrong or expired key costs you every session that should be reviewed until you fix it. With `skip`, it lets unreviewed sessions in. To review skipped sessions later, [send them again](backfill.md#send-a-session-again) from the laptop that uploaded them. If review drops one this time, the copy that was already stored stays. Delete it with `seshi sessions rm`.

## Choose what is dropped

Drop is for sessions whose subject is private, whatever words they use. By default, Seshi drops:

- Layoffs, terminations, performance reviews, and other HR matters about a named person
- Salaries, compensation, or payroll for named people
- Personal matters unrelated to work, such as taxes, health, or housing
- Board, fundraising, or acquisition material

Everything else is redacted instead. A query result full of customer records loses the customer data, and the session stays.

To use your own cases, list them in plain language:

```toml
[[review.policies]]
id = "default"
drop_when = [
  "layoffs, terminations, a performance review, a disciplinary matter or other HR matter about a named person",
  "a security incident that is restricted to the security team",
  "anything about Project Falcon",
]
decision = { api_key = { env = "ANTHROPIC_API_KEY" } }
```

> [!IMPORTANT]
> `drop_when` replaces all four default cases. List again any that you want to keep.

You can't combine `drop_when` with your own decision `prompt`.

## Choose what is redacted

The redactor looks for three categories by default, `secret`, `personal`, and `customer-data`. Your own list replaces them:

```toml
[review.policies.redactor]
categories = [
  { name = "secret", description = "passwords, keys and tokens" },
  { name = "partner", description = "names of partners we haven't announced" },
]
```

The name appears in the marker, as `[redacted:partner]`. The decision model sees these categories too. [Review configuration](config-review.md) lists every setting.

Test a changed policy with [`seshi review eval`](model-review-tuning.md#test-a-policy) before you load it.

## See what review did

List what was dropped from laptops, or give another source's ID in place of `upload`:

```sh
seshi sync dropped upload --config seshi.toml
```

Each line has the time, the session, the policy, and whether it was a decision (`review_drop`) or a failure (`review_failed`). Add `--json` to see the models and scores too. The records never hold the dropped text, and Seshi deletes them after [30 days](config-server.md#how-long-to-keep-operational-records-records). In serverless mode, they are on the laptop that ran the review, so run the command there without `--config`.

For each upload it stores, Seshi also writes a review record beside the session, in `owners/<owner>/sessions/<id>/review/`. It has the policy and its hash, the models, the answer, and where each finding was, but not the text that was removed. Read it through the API:

```http
GET /v1/sessions/:format/:session_id/reviews
```

Admins see the whole record. Other people who can read the session see only the answer and when it was given.

## Change policies without redeploying

If your server keeps [runtime config in the bucket](config.md#runtime-config-in-the-bucket-serverruntime_config--store), an admin can change policies and keys through the API. Store a key with `PUT /v1/admin/review/keys/<name>`, then use it in a policy as `api_key = { stored = "<name>" }` through `PATCH /v1/admin/config`. Seshi encrypts the key and never returns it. You can't delete a key that a policy uses.
