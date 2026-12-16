/** Convert one complete Amp thread. See docs/amp.md for the two input shapes. */
import { parseArgs } from "node:util";
import { ampThread, ampUploadFields } from "@seshi/integration-amp";
import type { AtifStep, Upload } from "@seshi/model";

function check(condition: unknown, problem: string): asserts condition {
  if (!condition) throw new Error(problem);
}

function stepsOf(messages: ReturnType<typeof ampThread>["messages"], api: boolean): AtifStep[] {
  const steps: AtifStep[] = [];
  const owners = new Map<string, AtifStep>();
  const timestamps = new Set<number>();
  for (const { at, role, timestamp, metrics, blocks } of messages) {
    const step: AtifStep = {
      step_id: steps.length + 1,
      source: role === "assistant" ? "agent" : role === "info" ? "system" : "user",
      message: "",
    };
    if (timestamp) step.timestamp = timestamp;
    if (role === "assistant" && !api) check(metrics, `${at}: missing assistant usage`);
    if (metrics) {
      // Seshi's ATIF reader links LLM calls by timestamp. A collision drops both calls.
      check(timestamp, `${at}: missing assistant timestamp`);
      const time = Date.parse(timestamp);
      check(!timestamps.has(time), `${at}: repeated assistant timestamp`);
      timestamps.add(time);
      step.model_name = metrics.model;
      step.metrics = {
        prompt_tokens: metrics.usage.input_tokens,
        completion_tokens: metrics.usage.output_tokens,
        cached_tokens: metrics.usage.cache_read_input_tokens,
      };
    }
    const text: string[] = [];
    const reasoning: string[] = [];
    for (const block of blocks) {
      if (block.role === "tool") {
        const owner = owners.get(block.tool_call_id);
        check(owner, `${at}: missing tool call`);
        owner.observation ??= { results: [] };
        owner.observation.results.push({
          source_call_id: block.tool_call_id,
          content: block.content,
          extra: { is_error: !block.ok },
        });
      } else if (block.role === "assistant" && block.content === null) {
        for (const call of block.tool_calls) {
          step.tool_calls ??= [];
          step.tool_calls.push({
            tool_call_id: call.id,
            function_name: call.name,
            arguments: JSON.parse(call.args),
          });
          owners.set(call.id, step);
        }
      } else if (block.role === "reasoning") reasoning.push(block.content);
      else if (block.content !== null) text.push(block.content);
    }
    if (role === "user" && !text.length) continue;
    step.message = text.join("\n");
    if (reasoning.length) step.reasoning_content = reasoning.join("\n");
    steps.push(step);
  }
  return steps;
}

/** Pass a CLI export, or an API thread from the thread list plus its /messages page(s). */
export function ampUpload(input: unknown, pages?: unknown): Upload {
  const { id, version, messages, thread } = ampThread(input, pages);
  const steps = stepsOf(messages, pages !== undefined);
  const model = steps.find((step) => step.model_name)?.model_name;
  const document = {
    schema_version: "ATIF-v1.8",
    session_id: id,
    agent: { name: "amp", version: version ?? "unknown", model_name: model },
    steps,
  };
  const upload: Upload = {
    ...ampUploadFields(thread),
    format: "atif",
    encoding: "json",
    session_id: id,
    transcript: JSON.stringify(document),
  };
  const parent = thread.parentThreadID;
  if (parent !== undefined) {
    check(typeof parent === "string" && parent.trim() !== "", "expected nonempty parentThreadID");
    upload.parent_session_id = parent;
  }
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
