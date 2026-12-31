# Session costs

Seshi estimates what each request to a model cost, in US dollars, and adds the requests up for each session. It uses the token counts already in the session and a price list built into Seshi, so it sends nothing anywhere.

> [!NOTE]
> These are estimates, and your bill can differ. Seshi doesn't know about batch discounts, priority tiers, or prices you negotiated. When it has no price for a model, it leaves the cost empty instead of guessing.

## See what a session cost

```sh
seshi sessions read claude-code/4b1a7c1e-52d0-4a43-9d57-8a1f2f0b6c11 --owner alice@acme.com
```

The header ends with the total, for example `cost $0.72`. Over the [HTTP API](http-api.md) and in the [client libraries](client.md), it is `cost_usd`. `unpriced_calls` counts the requests that recorded tokens but have no price, so a session with unpriced requests cost more than it says.

## Compare costs across sessions

`seshi explore` opens a page on your machine with an Insights tab. It shows spend by day, model, session, and repository.

For your own questions, use [SQL](sql.md). This adds up the sessions that were active in the last 30 days, for each person and model, and counts the requests that have no price:

```sql
SELECT s.owner, c.model,
       round(sum(c.cost_usd), 2) AS usd,
       sum(CASE WHEN c.cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced
FROM llm_calls c JOIN sessions s USING (owner, archive_id)
GROUP BY 1, 2
ORDER BY usd DESC
```

To change the period, use `--since` and `--until`. They pick every session that was active in it, and count all of that session's requests. For exact dates, also filter on `coalesce(c.started_at, c.ended_at)`. A filter on `c.started_at` alone would drop all of Claude Code's requests, because it doesn't record when a request started.

## How a request is priced

1. **A cost in the session wins.** Some sources record what a request cost, such as `metrics.cost_usd` in an [ATIF document](formats.md#atif-documents). Seshi uses that number as it is.
2. **Otherwise Seshi looks up the model.** It ignores the parts of a name that don't change the model, such as a provider prefix, a release date, or a Bedrock region. `us.anthropic.claude-sonnet-5-v1:0`, `anthropic/claude-sonnet-5`, and `claude-sonnet-5` are the same model.
3. **It picks the provider's price.** If the request names a provider that the list has a price for, such as Bedrock, Vertex, or Azure, Seshi uses that price. If not, it uses the price of the company that makes the model.
4. **It uses the price on the day of the request.** A request from before the first known price gets that first price.
5. **It multiplies the tokens by the price.** Input, output, cache reads, and cache writes each have their own.

A model that isn't in the list, such as the retired `claude-sonnet-4-5`, has no price.

### Cached tokens

Sources count cached tokens in two ways. Seshi handles both, so no token is counted twice.

- **Claude Code, pi, Oh My Pi, and Cursor Cloud** report cached tokens apart from `input_tokens`.
- **Other formats**, such as Codex, OpenTelemetry, and Datadog, include them in `input_tokens`. Seshi takes them out before it applies the input price.

Reasoning tokens are part of `output_tokens`, as they are on the bill.

### Prices that depend on the request

- **Long prompts.** When a prompt passes a model's limit for the normal price, the whole request gets the higher one.
- **1-hour cache writes.** Anthropic charges more for these than for 5-minute ones. If the list has no price for them, Seshi uses twice the input price for Claude models and leaves other models without a cost.
- **Claude's fast mode.** Seshi doubles the price for `claude-fable-5-2`, `claude-mythos-5-2`, `claude-opus-5`, and `claude-opus-5-5`, but only for requests sent to Anthropic directly. Other requests in fast mode have no cost.

> [!WARNING]
> Seshi 0.54.0 and later record 1-hour cache writes in a field that older releases reject. Upgrade every machine and server that reads the bucket.

## Where the prices come from

Prices come from [Tokedex](https://github.com/ArtificialAnalysis/Tokedex), a catalog that Artificial Analysis publishes under the MIT license. Each Seshi release carries a copy. After you upgrade, `seshi sessions read` and the `read_session` tool use the new prices right away. SQL and Insights keep the cost from when a session was indexed, so run `seshi search --rebuild` to update them.

<details>
<summary>Update the prices in a checkout of Seshi</summary>

A GitHub workflow checks Tokedex every day and opens a pull request when a price changes. To do it yourself:

```sh
bun run prices                      # From the commit that prices.json names
bun run prices --revision latest    # From Tokedex's main branch
bun run prices --revision <commit>  # From one commit
```

The list is `packages/ts/model/src/pricing/prices.json`. If Tokedex drops a model, the list keeps its last known prices, so past sessions that used it still have a cost.

</details>
