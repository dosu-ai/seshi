# Session costs

Seshi estimates the USD cost of every model call that includes token usage, and aggregates costs per session. Cost calculation runs locally on read using token counts already recorded in the trace and an embedded pricing catalog, with no external network requests and no additional billing data uploaded.

> [!NOTE]
> Estimated costs are for visibility and analytics, not exact billing reconciliation. Batch discounts, priority tiers, and retired or unlisted models (such as `claude-sonnet-4-5`) are not guessed; unlisted models are left unpriced (`NULL`).

## Where costs appear

| Surface | Cost fields |
|---|---|
| `seshi sessions read`, MCP `read_session`, `GET /v1/owners/{owner}/sessions/{archive_id}/events` | Session header includes `cost_usd` (sum of priced calls) and `unpriced_calls` (calls with tokens but no matching price). |
| `seshi sql`, MCP `sql` (`llm_calls` view) | Per-call `cost_usd` column (`NULL` when a model has no price). |
| `seshi explore` (Insights tab) | Daily spend, plus breakdowns by model, session, and repository computed over `llm_calls`. |

### Example SQL query

Query total spend and unpriced call count by user and model over the last 30 days (DuckDB syntax):

```sql
SELECT
  s.owner,
  c.model,
  round(sum(c.cost_usd), 2) AS usd,
  count(*) FILTER (WHERE c.cost_usd IS NULL) AS unpriced
FROM llm_calls c
JOIN sessions s USING (owner, archive_id)
WHERE c.started_at > now() - INTERVAL 30 DAY
GROUP BY ALL
ORDER BY usd DESC NULLS LAST;
```

## Pricing rules

Seshi applies the following rules in order for each LLM call:

- **Source-reported cost takes precedence.** If the trace source already reports a cost (for example, an ATIF step's `metrics.cost_usd`), Seshi preserves that value regardless of model or token counts.
- **Pricing catalog.** Rates come from the MIT-licensed [Tokedex](https://github.com/ArtificialAnalysis/Tokedex) model catalog maintained by Artificial Analysis. Each entry specifies USD per million tokens for uncached input, output, cached input reads, and cache writes, along with effective dates and sources. Seshi bundles its subset in `packages/ts/model/src/pricing/prices.json` and records the source Tokedex commit.
- **Model ID normalization.** Seshi normalizes model identifiers by stripping provider prefixes, release dates, Bedrock regions and version suffixes (`-v1:0` on Bedrock IDs only; identifiers such as `deepseek-v3` keep `-v3`), Vertex `@date` suffixes, and Claude Code context suffixes, and replacing `.` with `-`. For example, `us.anthropic.claude-sonnet-5-v1:0`, `anthropic/claude-sonnet-5`, and `claude-sonnet-5` resolve to the same model. If the call specifies a provider (Bedrock, Vertex, or Azure) and the catalog has rates for that provider, Seshi uses those rates; otherwise it uses the model maker's rates (or the sole listing provider, such as Azure for certain Codex models).
- **Effective dates.** Each call is priced using the rates in effect at the call's start timestamp. Calls older than the catalog's earliest recorded price use that earliest rate.
- **Cached and reasoning token accounting.** How `input_tokens` accounts for cached tokens depends on the trace source:
  - **Claude Code transcripts** follow Anthropic's usage format, where cache reads and cache writes are reported separately from `input_tokens`.
  - **Codex (OpenAI), OTLP / Claude Console (OpenTelemetry GenAI), and Datadog** include cached tokens inside `input_tokens`. Seshi subtracts cached tokens before applying uncached input rates (guarding against cases where `input_tokens` is smaller than reported cache tokens).
  - **Reasoning tokens** are included in `output_tokens`, matching provider billing.
  - **Long-context prompts** exceeding a model's threshold use that tier's rates.
- **Fast mode.** Claude calls with `speed: "fast"` incur a multiplier over standard rates (including cache rates). Claude Code transcripts record `usage.speed`, which Seshi stores in `parameters.speed` when non-standard. Because Tokedex does not publish fast-mode prices, multipliers live in `FAST_MODE_MULTIPLIERS` (`pricing.ts`) based on [Anthropic's fast-mode pricing](https://platform.claude.com/docs/en/build-with-claude/fast-mode#pricing) and apply only to Anthropic's direct rates. Fast calls for unlisted models, non-Anthropic providers (Google Cloud, Microsoft Foundry), or unknown speeds are left unpriced.
- **Cache write TTLs.** Anthropic prices 1-hour cache writes higher than 5-minute cache writes. Claude Code and Claude Console distinguish the two, and traces store `cache_creation_input_tokens` (total writes) alongside `cache_creation_1h_input_tokens` (the 1-hour subset). Seshi prices the 1-hour subset at Tokedex's `cacheWriteLong` rate and the remainder at the 5-minute rate. If the catalog omits a 1-hour rate for a Claude model (such as some Bedrock or Azure entries), Seshi uses Anthropic's standard rule of 2x the input rate; other models with 1-hour writes and no catalog rate are left unpriced.

> [!IMPORTANT]
> Older Seshi versions reject traces containing `cache_creation_1h_input_tokens`. Upgrade all clients and servers reading the bucket before enabling traces that record 1-hour cache writes.

## Updating the pricing catalog

A scheduled GitHub Action (`.github/workflows/prices.yml`) runs daily, regenerates `prices.json` from Tokedex's `main` branch, and opens or updates the `chore/refresh-prices` pull request whenever any price changes.

To refresh the catalog manually from a repository checkout:

```sh
bun run prices                      # regenerate from the commit pinned in prices.json
bun run prices --revision latest    # pull from Tokedex's main branch
bun run prices --revision <commit>  # pull from a specific Tokedex commit
```

Generation is deterministic: identical catalog inputs always produce identical bytes, and Tokedex commits with no price changes leave `prices.json` unchanged.

Because session reads compute prices dynamically, upgrading Seshi immediately updates costs returned by `sessions read` and `read_session`. However, `sql` views read cached costs from the search index; run `seshi search --rebuild` to reprice existing indexed calls.
