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

- **Prices** come from the model catalogue of [Tokedex](https://github.com/ArtificialAnalysis/Tokedex),
  Artificial Analysis's open-source (MIT) gateway: USD per million input, output, cached-input
  and cache-write tokens for each provider's endpoint, with the date each price took effect and
  where it was read. `packages/ts/model/src/pricing/prices.json` holds what seshi uses of it, and
  names the Tokedex commit it came from.
- **The model** is matched on its id with the provider prefix, release date, Bedrock region and
  version, and Claude Code's context suffix taken off, and `.` read as `-`:
  `us.anthropic.claude-sonnet-5-v1:0`, `anthropic/claude-sonnet-5` and `claude-sonnet-5` are the
  same model. When the call names its provider and the table has that provider's price (Bedrock,
  Vertex, Azure), that price is used; otherwise the model maker's own.
- **The date**: the prices in effect when the call started. The catalogue dates a price by when
  it first saw it, so a call older than that is priced at the earliest price it has.
- **Tokens**: Claude's usage counts cache reads and writes apart from `input_tokens`; OpenAI's,
  Gemini's and OpenTelemetry's count cached tokens inside it, and seshi takes them out before
  pricing the rest as uncached input. Reasoning tokens are part of `output_tokens`, as providers
  bill them. A prompt over a long-context threshold is priced at that tier's rates.

What it is not: a bill. Cache writes are priced at the 5-minute rate (no source records which
lifetime a write had), batch and priority discounts are not known, and a model the catalogue
does not list (older or retired models, a coding agent's own model names) is left unpriced
rather than guessed.

## Updating the prices

```sh
bun run prices                      # the catalogue at the pinned Tokedex commit
bun run prices --revision <commit>  # a newer one; then update PINNED_REVISION in scripts/prices.ts
```

Prices are worked out when read, so a newer table reprices every session. The `sql` views read
the search index, which keeps each call's cost as of when the index wrote it: `seshi search
--rebuild` reprices those too.
