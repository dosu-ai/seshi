import { isJsonObject, normalizeRemote, repoLabel } from "@seshi/kit";
import {
  codePoints,
  type JsonObject,
  type NormalizedRecord,
  type TraceRecord,
  type Upload,
} from "@seshi/model";

function check(condition: unknown, problem: string): asserts condition {
  if (!condition) throw new Error(problem);
}

function name(value: unknown, field: string): string {
  check(typeof value === "string" && value.trim() !== "", `expected nonempty ${field}`);
  return value;
}

function tokens(value: unknown, field: string): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0, `invalid ${field}`);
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
    model: name(usage.model, `${at} usage.model`),
    usage: {
      input_tokens: input,
      output_tokens: tokens(usage.outputTokens, `${at} outputTokens`),
      cache_read_input_tokens: reads,
      cache_creation_input_tokens: writes,
    },
  };
}

/** Tool results are user blocks, sometimes in a different order from the calls. */
function toolResult(run: unknown, where: string) {
  check(isJsonObject(run), `${where}: invalid tool run`);
  const { status, error, result: output } = run;
  let result: unknown;
  if (status === "done") result = output;
  else if (status === "error") result = "error" in run ? error : output;
  else if (status === "cancelled" || status === "rejected-by-user")
    result = { status, error, result: output };
  else throw new Error(`${where}: unknown or unfinished tool status`);
  check(result !== undefined, `${where}: missing tool result`);
  const content =
    typeof result === "string"
      ? result
      : JSON.stringify(result, (_, part) =>
          isJsonObject(part) && part.type === "image" ? "[image]" : part,
        );
  return { content, ok: status === "done", size: { chars: codePoints(content) } };
}

type Block = Exclude<NormalizedRecord, { role: "meta" }> & TraceRecord;

function* ampMessages(messages: unknown[], api: boolean) {
  const pending = new Set<string>();
  const seen = new Set<string>();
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
    check(
      createdAt === undefined ||
        (typeof createdAt === "string" && Number.isFinite(Date.parse(createdAt))),
      `${at}: invalid createdAt`,
    );
    const timestamp = createdAt ?? "";
    const metrics = role === "assistant" && usage !== undefined ? usageOf(usage, at) : undefined;
    let stopReason: string | undefined;
    if (role === "assistant" && state !== undefined) {
      check(
        isJsonObject(state) && state.type === "complete",
        `${at}: unfinished assistant message`,
      );
      if (state.stopReason !== undefined) stopReason = name(state.stopReason, `${at} stopReason`);
    }
    const blocks: Block[] = [];
    for (const [i, block] of msg.content.entries()) {
      const where = `${at}, block ${i + 1}`;
      check(isJsonObject(block), `invalid ${where}`);
      if (role !== "info" && block.type === "text" && typeof block.text === "string") {
        blocks.push({ role, timestamp, content: block.text });
      } else if (role === "user" && block.type === "image") {
        blocks.push({ role, timestamp, content: "[image]" });
      } else if (role === "info" && block.type === "summary") {
        const summary = block.summary;
        check(
          isJsonObject(summary) &&
            summary.type === "message" &&
            typeof summary.summary === "string",
          `${where}: invalid compaction summary`,
        );
        blocks.push({
          role: "user",
          timestamp,
          content: summary.summary,
          synthetic: true,
          compaction: true,
        });
      } else if (
        role === "assistant" &&
        block.type === "thinking" &&
        typeof block.thinking === "string"
      ) {
        blocks.push({ role: "reasoning", timestamp, content: block.thinking });
      } else if (role === "assistant" && block.type === "redacted_thinking") {
        blocks.push({ role: "reasoning", timestamp, content: "[redacted thinking]" });
      } else if (role === "assistant" && block.type === "tool_use") {
        const id = name(block.id, `${where} tool id`);
        check(!seen.has(id), `${where}: duplicate tool id`);
        check(
          isJsonObject(block.input) && block.complete !== false,
          `${where}: invalid or incomplete tool input`,
        );
        seen.add(id);
        pending.add(id);
        blocks.push({
          role,
          timestamp,
          content: null,
          tool_calls: [
            { id, name: name(block.name, `${where} tool name`), args: JSON.stringify(block.input) },
          ],
        });
      } else if (role === "user" && block.type === "tool_result") {
        const id = name(block.toolUseID, `${where} toolUseID`);
        check(pending.delete(id), `${where}: no pending call for tool result`);
        blocks.push({ role: "tool", timestamp, tool_call_id: id, ...toolResult(block.run, where) });
      } else {
        throw new Error(`${where}: unsupported or malformed ${role} block`);
      }
    }
    yield { at, id, role, timestamp, metrics, stopReason, blocks };
  }
  check(!pending.size, `incomplete thread: ${pending.size} unanswered tool calls`);
}

function initial(thread: JsonObject) {
  const env = isJsonObject(thread.env) ? thread.env.initial : undefined;
  return isJsonObject(env) ? env : {};
}

export function ampUploadFields(thread: JsonObject) {
  const env = initial(thread);
  const fields: Partial<Upload> = {};
  const repo = Array.isArray(env.trees)
    ? env.trees[0]?.repository
    : Array.isArray(thread.repositories)
      ? thread.repositories[0]
      : undefined;
  if (isJsonObject(repo)) {
    const label = repoLabel(normalizeRemote(name(repo.url, "repository URL")));
    if (label) fields.project = fields.repo = label;
    if (repo.ref) fields.branch = name(repo.ref, "repository ref").replace(/^refs\/heads\//, "");
    if (repo.sha) fields.commit = name(repo.sha, "repository sha");
  }
  if (thread.creatorUserID !== undefined)
    fields.labels = { "amp.creator": name(thread.creatorUserID, "creatorUserID") };
  return fields;
}

/** The API returns messages oldest first, without the thread id or CLI usage. */
function apiMessages(input: unknown): unknown[] {
  const pages = Array.isArray(input) ? input : [input];
  return pages.flatMap((page, index) => {
    check(isJsonObject(page) && Array.isArray(page.messages), `invalid messages page ${index + 1}`);
    if (index < pages.length - 1) name(page.nextCursor, `nextCursor on page ${index + 1}`);
    else check(page.nextCursor === undefined, "incomplete thread: fetch the nextCursor page");
    return page.messages;
  });
}

/** Only the ATIF converter takes API pages. A native transcript is a full CLI export. */
export function ampThread(thread: unknown, pages?: unknown) {
  check(isJsonObject(thread), "expected an Amp thread");
  const id = name(thread.id, "thread id (use --thread-id for API messages)");
  const messages = pages === undefined ? thread.messages : apiMessages(pages);
  check(
    Array.isArray(messages) && messages.length && thread.nextCursor === undefined,
    "expected a complete Amp export",
  );
  const { platform } = initial(thread);
  const version = isJsonObject(platform) ? platform.clientVersion : undefined;
  return {
    id,
    version: version === undefined ? undefined : name(version, "clientVersion"),
    messages: ampMessages(messages, pages !== undefined),
    thread,
  };
}
