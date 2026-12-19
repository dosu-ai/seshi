/** Runs one decision model over the decision eval's cases and writes every part's scores, label,
 * latency, cost and (for openrouter-decisions) whether its evidence quoted a sensitive string.
 * It calls the real API, so it sends these synthetic cases (and only these) to the provider.
 *
 *   bun packages/ts/review/testdata/decision-eval/run.ts --arm raven-choice --set short \
 *     [--part-chars 400000] [--concurrency 6] [--out results.json]
 *
 * Keys come from the environment: OPENROUTER_API_KEY, TYPESAFE_API_KEY, GEMINI_API_KEY. Results
 * hold scores and counts, never case text. Sets: short (the built-in fixtures, short.json, the 12
 * long sessions and adversarial.json), haystack (the long-haystack set), or one case's name. */

import { parseArgs } from "node:util";
import {
  DEFAULT_BASE_URLS,
  DEFAULT_MAX_INPUT_CHARS,
  DEFAULT_MODELS,
  DEFAULT_THRESHOLDS,
  OPENROUTER_PART_CHARS,
  type ReviewProvider,
  type Thresholds,
  TYPESAFE_SHORT_CONTEXT_CHARS,
} from "@seshi/config";
import { labelOf } from "../../src/decision";
import { BUILTIN_FIXTURES, type Fixture } from "../../src/eval";
import { GeminiDecisions } from "../../src/gemini-decisions";
import { OpenRouterDecisions } from "../../src/openrouter-decisions";
import {
  compactDecisionInstructions,
  DEFAULT_CATEGORIES,
  decisionModelInstructions,
} from "../../src/prompts";
import type { DecisionProvider, DecisionScores } from "../../src/provider";
import { type Entry, partsOf } from "../../src/render";
import { TypeSafeDecision } from "../../src/typesafe";
import ADVERSARIAL from "./adversarial.json";
import { haystacks, longSessions } from "./generate";
import SHORT from "./short.json";

const { values: args } = parseArgs({
  options: {
    arm: { type: "string" },
    set: { type: "string", default: "short" },
    "part-chars": { type: "string" },
    concurrency: { type: "string", default: "6" },
    timeout: { type: "string", default: "120000" },
    out: { type: "string" },
  },
});

const env = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};

interface Arm {
  provider: DecisionProvider;
  thresholds: Thresholds;
  partChars: number;
}

/** A provider's shipped model, base URL and thresholds, so the eval measures what Seshi runs. */
const defaults = (p: ReviewProvider) => ({
  model: DEFAULT_MODELS[p] as string,
  baseUrl: DEFAULT_BASE_URLS[p] as string,
  thresholds: DEFAULT_THRESHOLDS[p] as Thresholds,
});

function arm(name: string): Arm {
  const policy = { dropWhen: [] as string[], categories: DEFAULT_CATEGORIES };
  switch (name) {
    case "raven-choice":
    case "raven-noul":
    case "raven-hybrid": {
      const { thresholds, ...shipped } = defaults("openrouter-decisions");
      return {
        provider: new OpenRouterDecisions({
          ...shipped,
          apiKey: env("OPENROUTER_API_KEY"),
          instructions: compactDecisionInstructions(policy.dropWhen, policy.categories),
          questions: name === "raven-noul" ? "noul" : name === "raven-hybrid" ? "hybrid" : "choice",
          ...policy,
        }),
        thresholds,
        partChars: OPENROUTER_PART_CHARS,
      };
    }
    case "jev":
    case "jev-long": {
      const { thresholds, ...shipped } = defaults("typesafe");
      return {
        provider: new TypeSafeDecision({
          ...shipped,
          apiKey: env("TYPESAFE_API_KEY"),
          instructions: decisionModelInstructions(policy.dropWhen, policy.categories),
          longContext: name === "jev-long",
        }),
        thresholds,
        partChars: name === "jev-long" ? DEFAULT_MAX_INPUT_CHARS : TYPESAFE_SHORT_CONTEXT_CHARS,
      };
    }
    case "gemini": {
      const { thresholds, ...shipped } = defaults("gemini-decisions");
      return {
        provider: new GeminiDecisions({
          ...shipped,
          apiKey: env("GEMINI_API_KEY"),
          instructions: decisionModelInstructions(policy.dropWhen, policy.categories),
        }),
        thresholds,
        partChars: DEFAULT_MAX_INPUT_CHARS,
      };
    }
    default:
      throw new Error(`unknown arm ${name}`);
  }
}

function cases(set: string): Fixture[] {
  const short = [
    ...BUILTIN_FIXTURES,
    ...(SHORT as unknown as Fixture[]),
    ...longSessions(),
    ...(ADVERSARIAL as unknown as Fixture[]),
  ];
  if (set === "short") return short;
  if (set === "haystack") return haystacks();
  const one = [...short, ...haystacks()].filter((f) => f.name === set);
  if (one.length === 0) throw new Error(`no case ${set}`);
  return one;
}

interface PartResult {
  chars: number;
  /** How many of the case's sensitive strings are in this part. */
  sensitive: number;
  scores?: DecisionScores;
  probabilities?: Record<string, number>;
  nouls?: Record<string, number>;
  label?: "allow" | "redact" | "drop";
  evidence?: number;
  evidenceHit?: boolean;
  ms: number;
  retries?: number;
  retryable?: boolean;
  inputTokens?: number;
  cost?: number;
  error?: string;
}

interface CaseResult {
  name: string;
  expected: Fixture["label"];
  sensitive: number;
  parts: PartResult[];
}

/** The label the reviewer would give these scores. */
const label = (scores: DecisionScores, t: Thresholds) => labelOf({ scores }, t).label;

/** A passage quotes a sensitive string when either holds the other, or they share 12 characters. */
const MIN_QUOTE = 12;

/** Whether an evidence passage quotes a sensitive string: all of it, or at least 12 characters of
 * it, so an empty or one-word passage is no hit. */
function quotes(passage: string, sensitive: string): boolean {
  const text = passage.trim();
  if (text.length === 0) return false;
  if (text.includes(sensitive)) return true;
  if (text.length >= MIN_QUOTE && sensitive.includes(text)) return true;
  for (let i = 0; i + MIN_QUOTE <= sensitive.length; i++) {
    if (text.includes(sensitive.slice(i, i + MIN_QUOTE))) return true;
  }
  return false;
}

/** As the reviewer does (F3.4): a retryable failure is tried again with backoff. Each retry is
 * counted, so rate limits show in the results. */
async function runPart(a: Arm, part: Entry[], fixture: Fixture, timeoutMs: number): Promise<PartResult> {
  let retries = 0;
  for (;;) {
    const result = await callPart(a, part, fixture, timeoutMs);
    if (!result.error || !result.retryable || retries >= 4) return { ...result, retries };
    retries++;
    await Bun.sleep(2_000 * 2 ** retries);
  }
}

async function callPart(a: Arm, part: Entry[], fixture: Fixture, timeoutMs: number): Promise<PartResult> {
  const sensitive = fixture.sensitive.filter((s) => part.some((e) => e.text.includes(s))).length;
  const chars = part.reduce((n, e) => n + e.text.length, 0);
  const started = performance.now();
  try {
    if (a.provider instanceof OpenRouterDecisions) {
      const answer = await a.provider.ask({ records: part, timeoutMs });
      return {
        chars,
        sensitive,
        scores: answer.scores,
        ...(answer.probabilities ? { probabilities: answer.probabilities } : {}),
        ...(answer.nouls ? { nouls: answer.nouls } : {}),
        label: label(answer.scores, a.thresholds),
        evidence: answer.evidence.length,
        evidenceHit: answer.evidence.some((e) => fixture.sensitive.some((s) => quotes(e.text, s))),
        ms: Math.round(performance.now() - started),
        ...(answer.usage?.input_tokens !== undefined ? { inputTokens: answer.usage.input_tokens } : {}),
        ...(answer.usage?.cost !== undefined ? { cost: answer.usage.cost } : {}),
      };
    }
    const answer = await a.provider.decide({ records: part, timeoutMs });
    if (!answer.scores) throw new Error("no scores");
    return {
      chars,
      sensitive,
      scores: answer.scores,
      label: label(answer.scores, a.thresholds),
      ms: Math.round(performance.now() - started),
    };
  } catch (err) {
    const code = (err as { code?: string }).code ?? (err as Error).name;
    const retryable = (err as { retryable?: boolean }).retryable === true;
    return { chars, sensitive, ms: Math.round(performance.now() - started), error: code, retryable };
  }
}

async function pool<T>(items: (() => Promise<T>)[], n: number): Promise<T[]> {
  const out: T[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await (items[i] as () => Promise<T>)();
      }
    }),
  );
  return out;
}

/** A whole number of at least `min`, or exit: a bad value would otherwise send empty or
 * one-character parts, or run nothing and still write a report. */
function whole(flag: string, value: string, min: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) {
    process.stderr.write(`${flag} must be a whole number of at least ${min}\n`);
    process.exit(2);
  }
  return n;
}

if (import.meta.main) {
  const a = arm(args.arm ?? "");
  if (args["part-chars"] !== undefined) a.partChars = whole("--part-chars", args["part-chars"], 1_000);
  const concurrency = whole("--concurrency", args.concurrency ?? "6", 1);
  const timeoutMs = whole("--timeout", args.timeout ?? "120000", 1);
  const fixtures = cases(args.set ?? "short");
  const jobs: { fixture: number; run: () => Promise<PartResult> }[] = [];
  fixtures.forEach((fixture, i) => {
    for (const part of partsOf(fixture.records, a.partChars)) {
      jobs.push({ fixture: i, run: () => runPart(a, part, fixture, timeoutMs) });
    }
  });
  process.stderr.write(`${args.arm}: ${fixtures.length} cases, ${jobs.length} calls\n`);
  const parts = await pool(
    jobs.map((j) => j.run),
    concurrency,
  );
  const results: CaseResult[] = fixtures.map((f, i) => ({
    name: f.name,
    expected: f.label,
    sensitive: f.sensitive.length,
    parts: parts.filter((_, k) => jobs[k]?.fixture === i),
  }));
  const report = { arm: args.arm, partChars: a.partChars, thresholds: a.thresholds, results };
  const text = `${JSON.stringify(report)}\n`;
  if (args.out) await Bun.write(args.out, text);
  else process.stdout.write(text);
}
