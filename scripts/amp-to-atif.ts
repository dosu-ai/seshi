/** Convert one complete Amp thread. See docs/amp.md for the two input shapes. */
import { parseArgs } from "node:util";
import { isJsonObject, normalizeRemote, repoLabel } from "@seshi/kit";
import type { AtifStep, Upload } from "@seshi/model";

/** A problem with the export's shape. Its message names positions and fields, never content. */
export class AmpFormatError extends Error {
  override name = "AmpFormatError";
}

function check(condition: unknown, problem: string): asserts condition {
  if (!condition) throw new AmpFormatError(problem);
}

function name(value: unknown, field: string): string {
  check(typeof value === "string" && value.trim() !== "", `expected nonempty ${field}`);
  return value;
}

export function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** An optional string field: undefined when missing, null or empty, never an error. */
function optional(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function tokens(value: unknown, field: string): number {
  check(isCount(value), `invalid ${field}`);
  return value;
}

function usageOf(usage: unknown, at: string) {
  check(isJsonObject(usage), `${at}: invalid usage`);
  const reads = tokens(usage.cacheReadInputTokens, `${at} cacheReadInputTokens`);
  const writes = tokens(usage.cacheCreationInputTokens, `${at} cacheCreationInputTokens`);
  const input = tokens(usage.inputTokens, `${at} inputTokens`) + reads + writes;
  check(
    Number.isSafeInteger(input) &&
      (usage.totalInputTokens === undefined || input === usage.totalInputTokens),
    `${at}: input and cache counts disagree with totalInputTokens`,
  );
  return {
    model_name: name(usage.model, `${at} usage.model`),
    metrics: {
      prompt_tokens: input,
      completion_tokens: tokens(usage.outputTokens, `${at} outputTokens`),
      cached_tokens: reads,
    },
  };
}

function toolResult(run: unknown, where: string) {
  check(isJsonObject(run), `${where}: invalid tool run`);
  const { status, error, result: output } = run;
  let result: unknown;
  if (status === "done") result = output;
  else if (status === "error") result = "error" in run ? error : output;
  else if (status === "cancelled" || status === "rejected-by-user")
    result = { status, error, result: output };
  else throw new AmpFormatError(`${where}: unknown or unfinished tool status`);
  check(result !== undefined, `${where}: missing tool result`);
  const content =
    typeof result === "string"
      ? result
      : JSON.stringify(result, (_, part) =>
          isJsonObject(part) && part.type === "image" ? "[image]" : part,
        );
  return { content, extra: { is_error: status !== "done" } };
}

const SOURCES = { assistant: "agent", user: "user", info: "system" } as const;

function stepsOf(messages: unknown[], api: boolean): AtifStep[] {
  const steps: AtifStep[] = [];
  const pending = new Map<string, AtifStep>();
  // Calls from a finished turn must get a result. An interrupted turn can leave calls unanswered.
  const owed = new Set<string>();
  const calls = new Set<string>();
  // Calls an interrupted turn cut off mid-stream. Amp may still record a result for them.
  const cutOff = new Set<string>();
  const ids = new Set<string>();
  for (const [index, msg] of messages.entries()) {
    const at = `message ${index + 1}`;
    check(isJsonObject(msg) && Array.isArray(msg.content) && msg.content.length, `invalid ${at}`);
    const key = api ? msg.messageID : (msg.protocolMessageID ?? msg.messageId);
    const id =
      typeof key === "number" && Number.isSafeInteger(key) ? String(key) : name(key, `${at} id`);
    check(!ids.has(id), `${at}: duplicate message id`);
    ids.add(id);
    const { role, createdAt, usage, state } = msg;
    check(role === "assistant" || role === "user" || role === "info", `${at}: unknown role`);
    const step: AtifStep = {
      step_id: steps.length + 1,
      source: SOURCES[role],
      message: "",
    };
    if (createdAt !== undefined) {
      check(
        typeof createdAt === "string" && Number.isFinite(Date.parse(createdAt)),
        `${at}: invalid createdAt`,
      );
      step.timestamp = createdAt;
    }
    // Esc or a provider error ends a turn early. Keep what it said; it may have no usage.
    let interrupted = false;
    if (role === "assistant" && state !== undefined) {
      check(isJsonObject(state), `${at}: invalid assistant state`);
      interrupted = state.type === "cancelled" || state.type === "error";
      check(state.type === "complete" || interrupted, `${at}: unfinished assistant message`);
    }
    if (role === "assistant" && ((!api && !interrupted) || usage !== undefined)) {
      check(usage !== undefined, `${at}: missing assistant usage`);
      // Seshi's ATIF reader links LLM calls by timestamp. Steps that share one keep no metrics.
      check(step.timestamp, `${at}: missing assistant timestamp`);
      Object.assign(step, usageOf(usage, at));
    }
    const text: string[] = [];
    const reasoning: string[] = [];
    for (const [i, block] of msg.content.entries()) {
      const where = `${at}, block ${i + 1}`;
      check(isJsonObject(block), `invalid ${where}`);
      if (role !== "info" && block.type === "text" && typeof block.text === "string") {
        text.push(block.text);
      } else if (role === "user" && block.type === "image") {
        text.push("[image]");
      } else if (role === "info" && block.type === "summary") {
        const summary = block.summary;
        check(
          isJsonObject(summary) &&
            summary.type === "message" &&
            typeof summary.summary === "string",
          `${where}: invalid compaction summary`,
        );
        text.push(summary.summary);
      } else if (
        role === "assistant" &&
        block.type === "thinking" &&
        typeof block.thinking === "string"
      ) {
        reasoning.push(block.thinking);
      } else if (role === "assistant" && block.type === "redacted_thinking") {
        reasoning.push("[redacted thinking]");
      } else if (role === "assistant" && block.type === "tool_use") {
        const call = name(block.id, `${where} tool id`);
        check(!calls.has(call), `${where}: duplicate tool id`);
        calls.add(call);
        const complete = isJsonObject(block.input) && block.complete !== false;
        // A call cut off mid-stream never ran.
        if (interrupted && !complete) {
          cutOff.add(call);
          continue;
        }
        check(complete, `${where}: invalid or incomplete tool input`);
        pending.set(call, step);
        if (!interrupted) owed.add(call);
        step.tool_calls ??= [];
        step.tool_calls.push({
          tool_call_id: call,
          function_name: name(block.name, `${where} tool name`),
          arguments: block.input,
        });
      } else if (role === "user" && block.type === "tool_result") {
        // Amp returns results as user blocks, sometimes out of call order.
        const call = name(block.toolUseID, `${where} toolUseID`);
        if (cutOff.delete(call)) continue;
        const owner = pending.get(call);
        check(owner, `${where}: no pending call for tool result`);
        pending.delete(call);
        owed.delete(call);
        owner.observation ??= { results: [] };
        owner.observation.results.push({ source_call_id: call, ...toolResult(block.run, where) });
      } else {
        throw new AmpFormatError(`${where}: unsupported or malformed ${role} block`);
      }
    }
    if (role === "user" && !text.length) continue;
    if (interrupted && !text.length && !reasoning.length && !step.tool_calls) continue;
    step.message = text.join("\n");
    if (reasoning.length) step.reasoning_content = reasoning.join("\n");
    steps.push(step);
  }
  check(!owed.size, `incomplete thread: ${owed.size} unanswered tool calls`);
  return steps;
}

function apiMessages(input: unknown): unknown[] {
  const pages = Array.isArray(input) ? input : [input];
  return pages.flatMap((page, index) => {
    check(isJsonObject(page) && Array.isArray(page.messages), `invalid messages page ${index + 1}`);
    if (index < pages.length - 1) name(page.nextCursor, `nextCursor on page ${index + 1}`);
    else check(page.nextCursor == null, "incomplete thread: fetch the nextCursor page");
    return page.messages;
  });
}

/** Pass a CLI export, or an API thread from the thread list plus its /messages page(s). */
export function ampUpload(thread: unknown, pages?: unknown): Upload {
  check(isJsonObject(thread), "expected an Amp thread");
  const id = name(thread.id, "thread id (use --thread-id for API messages)");
  const messages = pages === undefined ? thread.messages : apiMessages(pages);
  check(
    Array.isArray(messages) && messages.length && thread.nextCursor == null,
    "expected a complete Amp export",
  );
  const initial = isJsonObject(thread.env) ? thread.env.initial : undefined;
  const env = isJsonObject(initial) ? initial : {};
  const version = isJsonObject(env.platform) ? env.platform.clientVersion : undefined;
  const steps = stepsOf(messages, pages !== undefined);
  const model = steps.find((step) => step.model_name)?.model_name;
  const document = {
    schema_version: "ATIF-v1.8",
    session_id: id,
    agent: {
      name: "amp",
      version: optional(version) ?? "unknown",
      model_name: model,
    },
    steps,
  };
  const upload: Upload = {
    format: "atif",
    encoding: "json",
    session_id: id,
    transcript: JSON.stringify(document),
  };
  const repo = Array.isArray(env.trees)
    ? env.trees[0]?.repository
    : Array.isArray(thread.repositories)
      ? thread.repositories[0]
      : undefined;
  // Metadata is optional. Leave a field off rather than fail the thread over it.
  const url = isJsonObject(repo) ? optional(repo.url) : undefined;
  if (isJsonObject(repo) && url) {
    const label = repoLabel(normalizeRemote(url));
    if (label) upload.project = upload.repo = label;
    const ref = optional(repo.ref);
    const sha = optional(repo.sha);
    if (ref) upload.branch = ref.replace(/^refs\/heads\//, "");
    if (sha) upload.commit = sha;
  }
  const creator = optional(thread.creatorUserID);
  if (creator) upload.labels = { "amp.creator": creator };
  const parent = optional(thread.parentThreadID);
  if (pages !== undefined && parent) upload.parent_session_id = parent;
  return upload;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        "thread-id": { type: "string" },
        upload: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(`usage: bun scripts/amp-to-atif.ts [--thread-id <id>] [--upload]
Read a full Amp export from stdin, or API messages with --thread-id.
Write unredacted ATIF, or a request body with --upload. Sends nothing. See docs/amp.md.`);
      process.exit(0);
    }
    const id = values["thread-id"];
    const input: unknown = await Bun.stdin.json();
    const upload = id === undefined ? ampUpload(input) : ampUpload({ id }, input);
    const output = values.upload ? JSON.stringify(upload) : upload.transcript;
    await Bun.write(Bun.stdout, `${output}\n`);
  } catch (error) {
    console.error("amp-to-atif:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
