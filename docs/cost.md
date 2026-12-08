# What sessions cost

seshi prices every model call that records its tokens, and sums the prices over each session.
Nothing is sent anywhere and nothing new is stored: the cost is worked out from the tokens a
trace already holds and a price table built into seshi.

## Where it shows

| Where | What |
|---|---|
| `seshi sessions read`, the `read_session` tool, `GET /v1/owners/{owner}/sessions/{archive_id}/events` | The session's header: `cost_usd`, the sum over its priced calls, and `unpriced_calls`, the calls with tokens but no price |
| `sql`, the `llm_calls` view | `cost_usd` on each call, `NULL` for a model with no price |

Spend per person and model over the last 30 days, in DuckDB:

```sql
SELECT s.owner, c.model, round(sum(c.cost_usd), 2) AS usd, count(*) FILTER (WHERE c.cost_usd IS NULL) AS unpriced
FROM llm_calls c JOIN sessions s USING (owner, archive_id)
WHERE c.started_at > now() - INTERVAL 30 DAY GROUP BY ALL ORDER BY usd DESC NULLS LAST;
```

## How a call is priced

- **A reported cost** wins: a call whose source says what it cost (an ATIF step's
  `metrics.cost_usd`, kept as the call's `cost_usd`) is that cost, whatever its model and
  tokens. The rules below price every other call.

- **Prices** come from the model catalogue of [Tokedex](https://github.com/ArtificialAnalysis/Tokedex),
  Artificial Analysis's open source (MIT) gateway: USD per million input, output, cached-input
  and cache-write tokens for each provider's endpoint, with the date each price took effect and
  where it was read. `packages/ts/model/src/pricing/prices.json` holds what seshi uses of it, and
  names the Tokedex commit it came from.
- **The model** is matched on its id with the provider prefix, release date, Bedrock region and
  version (`-v1:0`, on a Bedrock id only: elsewhere `deepseek-v3` keeps its `-v3`), Vertex's
  `@date` and Claude Code's context suffix taken off, and `.` read as `-`:
  `us.anthropic.claude-sonnet-5-v1:0`, `anthropic/claude-sonnet-5` and `claude-sonnet-5` are the
  same model. When the call names its provider and the table has that provider's price (Bedrock,
  Vertex, Azure), that price is used; otherwise the model maker's own, or, for a model only
  another provider lists (some Codex models are Azure's alone), that provider's.
- **The date**: the prices in effect when the call started. The catalogue dates a price by when
  it first saw it, so a call older than that is priced at the earliest price it has.
- **Tokens**: how `input_tokens` counts cached tokens depends on where the session came from,
  not on the model. Claude Code transcripts hold Anthropic's own usage, which counts cache reads
  and writes apart from `input_tokens`. Codex (OpenAI's usage), OTLP sources and the Claude
  Console (the OpenTelemetry GenAI conventions) and Datadog count them inside it, and seshi takes
  them out before pricing the rest as uncached input. A call that says how its input counts
  them (`input_holds_cache`, as Claude Code's OpenTelemetry calls do) is priced that way,
  whatever its source. Input smaller than its cache tokens cannot hold them, whatever the
  source. Reasoning tokens are part of `output_tokens`, as providers bill
  them. A prompt over a long-context threshold is priced at that tier's rates.
- **Fast mode**: a Claude call made with `speed: "fast"` costs a multiple of the model's standard
  rates, cache rates included. Claude Code transcripts say which speed served each call
  (`usage.speed`), which seshi keeps as the call's `parameters.speed` when it is not the
  standard one. Tokedex has no fast-mode prices, so the multiples are kept in
  `FAST_MODE_MULTIPLIERS` (`pricing.ts`), from
  [Anthropic's fast-mode pricing](https://platform.claude.com/docs/en/build-with-claude/fast-mode#pricing),
  and applied to Anthropic's own rates only. A fast call of a model not listed there, a fast call
  priced at another provider's rates (Google Cloud and Microsoft Foundry set their own), and a
  speed seshi does not know are left unpriced.
- **Cache writes**: Anthropic bills a write kept for an hour above one kept for five minutes.
  Claude Code and the Claude Console record the two apart, and a trace keeps
  `cache_creation_input_tokens` (all writes) and `cache_creation_1h_input_tokens` (the 1-hour
  part of them). The 1-hour part is priced at Tokedex's `cacheWriteLong` rate, the rest at the
  5-minute rate. Where the catalogue has no 1-hour rate for a Claude model (some Bedrock and
  Azure entries), it is Anthropic's rule for every Claude model, twice the input rate; any other
  model with 1-hour writes and no such rate is left unpriced. Older
  seshi versions refuse a trace that holds `cache_creation_1h_input_tokens`: upgrade every
  client and server that reads the bucket.

What it is not: a bill. Batch and priority discounts are not known, and a model the catalogue
does not list (older or retired models, such as `claude-sonnet-4-5`) is left unpriced rather than
guessed.

## Updating the prices

A workflow (`.github/workflows/prices.yml`) does this once a day: it regenerates the table from
Tokedex's main branch and, when a price moved, opens or updates the `chore/refresh-prices` pull
request. By hand:

```sh
bun run prices                      # again, from the commit prices.json names
bun run prices --revision latest    # Tokedex's main branch now
bun run prices --revision <commit>  # another commit
```

The table is a function of the catalogue alone: the same catalogue writes the same bytes on any
machine, and a newer Tokedex commit that moves no price leaves the file as it is.

Prices are worked out when read, so a newer table reprices every session. The `sql` views read
the search index, which keeps each call's cost as of when the index wrote it: `seshi search
--rebuild` reprices those too.
