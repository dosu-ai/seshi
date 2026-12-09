import type { FormatRegistry, NormalizeInput, NormalizeOutcome } from "@seshi/formats";
import { compileRuleSet, type RuleSet, redactLlmCalls, ruleRedactor } from "@seshi/redact";
import { storedLinks } from "./pull-requests";

/** Normalize one transcript to redacted trajectory-v1 records. `empty` for a transcript the
 * adapter reads but finds no conversation in; throws `NormalizeError` for one it cannot read.
 * With `chunk`, the transcript is a chunk of a log and the records are the chunk's own: no meta
 * record, and `empty` only when it holds no records at all. `rules` are the redaction rules;
 * the built-in pack alone when omitted. The LLM calls the records name, when the log records
 * them, are redacted with the same rules, and the pull requests the records show are kept as a
 * trace would keep them. */
export function normalizeTranscript(
  formats: FormatRegistry,
  input: NormalizeInput,
  rules: RuleSet = compileRuleSet(),
): NormalizeOutcome {
  const redactor = ruleRedactor(rules);
  const outcome = formats.normalize(input, {
    postprocess: (records) => redactor.redact(records).records,
  });
  if (outcome.empty) return outcome;
  const pull_requests = storedLinks(outcome.pull_requests, outcome.records, redactor);
  const named = new Set(outcome.records.map((r) => (r as { llm_call?: string }).llm_call));
  const calls = outcome.llm_calls
    ? redactLlmCalls(
        redactor,
        outcome.llm_calls.filter((call) => named.has(call.id)),
      ).calls
    : undefined;
  return {
    records: outcome.records,
    ...(calls && calls.length > 0 ? { llm_calls: calls } : {}),
    ...(pull_requests.length > 0 ? { pull_requests } : {}),
  };
}
