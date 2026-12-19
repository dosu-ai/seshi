/** The openrouter-decisions provider: decision models served by OpenRouter's Decisions API
 * (`POST /api/v1/decisions`), LangChain's raven-1 by default. It answers the decision step only,
 * with one compact `choice` question keyed `label`, or (for the eval) yes/no `noul` questions, one
 * per drop case and per category.
 *
 * It calls the API through `postDecision`, as the other decision models do: nothing comes from the
 * environment, nothing is logged, redirects are refused, an error body is never read, and the
 * only retries are the reviewer's (F3.4). The key goes in the `Authorization` header.
 *
 * raven-1 reads a trajectory, not a string: `state` is a Chat Completions message list built from
 * the part's entries, with each record's role, text, tool names and tool-call arguments only, and
 * tool-call ids seshi makes up (`c0`, `c1`, ...). Each request asks OpenRouter to route only to
 * providers that do not collect data (`data_collection: "deny"`). It does not ask for zero data
 * retention: raven-1 has no endpoint that OpenRouter lists as ZDR, so that request is refused. */

import type { ReviewCategory } from "@seshi/config";
import {
  DECISION_LABELS,
  type DecisionLabel,
  HR_DROP_QUESTION,
  LABEL_DESCRIPTIONS,
  noulQuestions,
  OPENROUTER_MAX_QUESTIONS,
  OPENROUTER_QUESTION_TOKENS,
  OPENROUTER_TAIL,
  questionTokens,
} from "./prompts";
import {
  type DecisionAnswer,
  type DecisionProvider,
  type DecisionRequest,
  type DecisionScores,
  notOneLabel,
  originOf,
  ProviderError,
  postDecision,
  refusal,
  scoredAnswer,
} from "./provider";
import type { Entry } from "./render";

/** `choice`: one allow/redact/drop question. `noul`: a yes/no question per drop case and per
 * category. `hybrid`: the choice, plus the per-category yes/no questions for flag. */
export type OpenRouterQuestions = "choice" | "noul" | "hybrid";

export interface OpenRouterDecisionsOptions {
  model: string;
  apiKey: string;
  /** Up to and including the API version, such as `https://openrouter.ai/api/v1`. */
  baseUrl: string;
  /** The policy's instructions for the `choice` question (seshi's tail is appended here). */
  instructions: string;
  /** `noul` asks one yes/no question per drop case and per category instead of one choice. */
  questions?: OpenRouterQuestions;
  dropWhen?: readonly string[];
  categories?: readonly ReviewCategory[];
  fetch?: typeof fetch;
}

/** A quoted passage the model based an answer on. Text from the records: never logged or kept. */
export interface Evidence {
  question: string;
  text: string;
  score: number;
}

/** What one call answered, for `decide` and for the eval. */
export interface OpenRouterAnswer {
  scores: DecisionScores;
  /** The choice's probability for each label (choice questions only). */
  probabilities?: Record<DecisionLabel, number>;
  /** Each noul's probability (noul questions only). */
  nouls?: Record<string, number>;
  evidence: Evidence[];
  model?: string;
  usage?: { input_tokens?: number; cost?: number };
}

type Question = { type: "choice" | "noul"; instructions: string; criteria?: unknown };

/** The choice question's instructions: the policy's, with seshi's tail. */
export function choiceInstructions(instructions: string): string {
  return `${instructions.trim()}\n\n${OPENROUTER_TAIL}`;
}

/** The questions a policy asks, checked against the API's limits: a question over its token cap
 * or too many questions is a setup error, never a refused call later. */
export function openRouterQuestions(options: {
  instructions: string;
  questions?: OpenRouterQuestions;
  dropWhen?: readonly string[];
  categories?: readonly ReviewCategory[];
}): Record<string, Question> {
  const label: Record<string, Question> = {
    label: {
      type: "choice",
      instructions: choiceInstructions(options.instructions),
      criteria: LABEL_DESCRIPTIONS,
    },
  };
  const nouls = () => noulQuestions(options.dropWhen ?? [], options.categories ?? []);
  const questions: Record<string, Question> =
    options.questions === "noul"
      ? nouls()
      : options.questions === "hybrid"
        ? {
            ...label,
            ...((options.dropWhen ?? []).length === 0
              ? { drop_hr: { type: "noul" as const, instructions: HR_DROP_QUESTION } }
              : {}),
            ...Object.fromEntries(Object.entries(nouls()).filter(([k]) => k.startsWith("remove_"))),
          }
        : label;
  const keys = Object.keys(questions);
  if (keys.length > OPENROUTER_MAX_QUESTIONS) {
    throw new Error(
      `asks ${keys.length} questions; the Decisions API takes at most ${OPENROUTER_MAX_QUESTIONS} (list fewer drop_when cases or categories)`,
    );
  }
  for (const [key, question] of Object.entries(questions)) {
    const tokens = questionTokens(question);
    if (tokens > OPENROUTER_QUESTION_TOKENS) {
      throw new Error(
        `question '${key}' is about ${tokens} tokens; openrouter-decisions takes at most ${OPENROUTER_QUESTION_TOKENS} a question, criteria included (shorten the prompt, drop_when or category descriptions)`,
      );
    }
  }
  return questions;
}

type Message =
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

/** A part's entries as a Chat Completions conversation that keeps its rules: one message per
 * record; an assistant's tool calls with made-up ids (a call's argument windows joined); every
 * call answered by a tool message before the next other message, an empty one when its result is
 * not in the part; and a tool result with no open call of its tool sent as user text. Seshi's
 * entries keep a tool result's tool name but not the id of the call it answers, so two calls of
 * one tool whose results come back out of order are paired crosswise. Session text never goes in
 * as a system message. Nothing but roles, text, tool names and arguments goes in. */
export function messagesOf(entries: readonly Entry[]): Message[] {
  const out: Message[] = [];
  let open: { id: string; tool: string | undefined }[] = [];
  let next = 0;
  const answerOpen = () => {
    for (const call of open) out.push({ role: "tool", tool_call_id: call.id, content: "" });
    open = [];
  };
  let at = 0;
  while (at < entries.length) {
    const record = entries[at]?.record;
    const group: Entry[] = [];
    while (at < entries.length && entries[at]?.record === record)
      group.push(entries[at++] as Entry);
    const role = group[0]?.role;
    const text = group
      .filter((e) => e.field === "content")
      .map((e) => e.text)
      .join("\n");
    if (role === "tool") {
      const tool = group[0]?.tool;
      const i = open.findIndex((c) => c.tool === tool);
      const call = i === -1 ? undefined : open.splice(i, 1)[0];
      if (call) {
        out.push({ role: "tool", tool_call_id: call.id, content: text });
        continue;
      }
      answerOpen();
      out.push({ role: "user", content: `[${tool ?? "tool"} result]\n${text}` });
      continue;
    }
    answerOpen();
    if (role !== "assistant") {
      out.push({ role: "user", content: text });
      continue;
    }
    const args = new Map<string, { tool: string | undefined; text: string[] }>();
    for (const e of group) {
      if (e.field === "content") continue;
      const call = args.get(e.field) ?? { tool: e.tool, text: [] };
      call.text.push(e.text);
      args.set(e.field, call);
    }
    const calls = [...args.values()].map((c) => {
      const call = { id: `c${next++}`, tool: c.tool };
      open.push(call);
      return {
        id: call.id,
        type: "function" as const,
        function: { name: c.tool ?? "tool", arguments: c.text.join("\n") },
      };
    });
    out.push({
      role: "assistant",
      content: text === "" ? null : text,
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
    });
  }
  answerOpen();
  return out;
}

export class OpenRouterDecisions implements DecisionProvider {
  readonly kind = "openrouter-decisions";
  readonly model: string;
  readonly endpoint: string;
  readonly questions: Readonly<Record<string, Question>>;
  private readonly url: string;
  private readonly apiKey: string;
  private readonly fetcher: typeof fetch;

  constructor(options: OpenRouterDecisionsOptions) {
    this.model = options.model;
    this.url = `${options.baseUrl.replace(/\/+$/, "")}/decisions`;
    this.endpoint = originOf(options.baseUrl);
    this.questions = openRouterQuestions(options);
    this.apiKey = options.apiKey;
    this.fetcher = options.fetch ?? fetch;
  }

  async decide(request: DecisionRequest): Promise<DecisionAnswer> {
    const answer = await this.ask(request);
    return { scores: answer.scores, ...(answer.model ? { model: answer.model } : {}) };
  }

  /** One call, with the evidence and usage the API returns besides the scores. */
  async ask(request: DecisionRequest): Promise<OpenRouterAnswer> {
    const body = recordOf(
      await postDecision(
        this.fetcher,
        this.url,
        { authorization: `Bearer ${this.apiKey}` },
        {
          model: this.model,
          state: messagesOf(request.records as readonly Entry[]),
          questions: this.questions,
          provider: { data_collection: "deny" },
        },
        request,
      ),
    );
    const answers = recordOf(body?.answers);
    const model = typeof body?.model === "string" && body.model !== "" ? body.model : undefined;
    const usage = recordOf(body?.usage);
    const base = {
      ...(model ? { model } : {}),
      ...(usage
        ? {
            usage: {
              ...(typeof usage.input_tokens === "number"
                ? { input_tokens: usage.input_tokens }
                : {}),
              ...(typeof usage.cost === "number" ? { cost: usage.cost } : {}),
            },
          }
        : {}),
    };
    const keys = Object.keys(this.questions);
    for (const key of keys) {
      if (recordOf(answers?.[key])?.type === "refusal") throw refusal();
    }
    const evidence = keys.flatMap((key) => evidenceOf(key, recordOf(answers?.[key])?.evidence));
    let probabilities: Record<DecisionLabel, number> | undefined;
    if (this.questions.label?.type === "choice") {
      const answer = recordOf(answers?.label);
      const p = answer?.type === "choice" ? probabilitiesOf(answer.probabilities) : null;
      if (!p) throw notOneLabel();
      probabilities = p;
    }
    const nouls: Record<string, number> = {};
    for (const key of keys.filter((k) => k !== "label")) {
      const answer = recordOf(answers?.[key]);
      const p = answer?.type === "noul" ? answer.noul : undefined;
      if (typeof p !== "number" || !(p >= 0 && p <= 1)) {
        throw new ProviderError(
          "invalid_answer",
          true,
          "the decision model's answer is not a probability",
        );
      }
      nouls[key] = p;
    }
    const chosen = probabilities
      ? (scoredAnswer(probabilities, undefined).scores as DecisionScores)
      : undefined;
    const drop = Math.max(
      chosen?.drop ?? 0,
      ...Object.keys(nouls)
        .filter((k) => k.startsWith("drop_"))
        .map((k) => nouls[k] ?? 0),
    );
    const flag = Math.max(drop, chosen?.flag ?? 0, ...Object.values(nouls));
    return {
      scores: { flag, drop },
      ...(probabilities ? { probabilities } : {}),
      ...(Object.keys(nouls).length > 0 ? { nouls } : {}),
      evidence,
      ...base,
    };
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function evidenceOf(question: string, raw: unknown): Evidence[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((e) => {
    const r = recordOf(e);
    return typeof r?.text === "string"
      ? [{ question, text: r.text, score: typeof r.score === "number" ? r.score : 0 }]
      : [];
  });
}

/** `{allow, redact, drop}` with each label and nothing else, each a probability in [0, 1];
 * anything else is null. */
function probabilitiesOf(raw: unknown): Record<DecisionLabel, number> | null {
  const entries = Object.entries(recordOf(raw) ?? {});
  if (entries.length !== DECISION_LABELS.length) return null;
  for (const [key, probability] of entries) {
    if (!(DECISION_LABELS as readonly string[]).includes(key)) return null;
    if (typeof probability !== "number" || !(probability >= 0 && probability <= 1)) return null;
  }
  return Object.fromEntries(entries) as Record<DecisionLabel, number>;
}
