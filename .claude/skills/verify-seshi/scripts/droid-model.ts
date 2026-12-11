/** A scripted stand-in for the Anthropic Messages API, for driving a real Droid CLI with no
 * Factory plan and no model key: Droid takes it as a custom model (see features/droid.md).
 *
 *   bun .claude/skills/verify-seshi/scripts/droid-model.ts <project folder> [port] [log file]
 *
 * A prompt that starts with one of the words below gets that script, one reply per turn of the
 * conversation; any other request (a title, a summary) gets a line of text.
 *
 * - `SESHI-MAIN`: starts an explorer subagent, then rewrites calc.py and runs it.
 * - `SESHI-SUB`: the explorer's own session, which reads calc.py (its prompt is the handoff).
 * - `SESHI-STATUS`: runs `seshi capture status --session --agent droid`.
 * - `SESHI-OFF`: runs `seshi capture off --session --agent droid`. */

import { appendFileSync } from "node:fs";
import { join } from "node:path";

const [folder, portArg, log] = process.argv.slice(2);
if (!folder) throw new Error("usage: droid-model.ts <project folder> [port] [log file]");
const calc = join(folder, "calc.py");

type Block = Record<string, unknown> & { type: string };
type Reply = { blocks: Block[]; stop: "tool_use" | "end_turn" };

const call = (id: string, name: string, input: object): Reply => ({
  blocks: [{ type: "tool_use", id, name, input }],
  stop: "tool_use",
});
const say = (text: string): Reply => ({ blocks: [{ type: "text", text }], stop: "end_turn" });
const run = (id: string, summary: string, command: string) =>
  call(id, "Execute", { summary, command, riskLevel: "low" });

const SCRIPTS: Record<string, Reply[]> = {
  "SESHI-MAIN": [
    {
      blocks: [
        { type: "thinking", thinking: "A subagent first, then the edit." },
        { type: "text", text: "Starting an explorer on calc.py." },
        {
          type: "tool_use",
          id: "toolu_task",
          name: "Task",
          input: {
            subagent_type: "explorer",
            description: "Describe calc py",
            prompt: "SESHI-SUB Read calc.py and say in one sentence what it holds.",
          },
        },
      ],
      stop: "tool_use",
    },
    say("Waiting for the explorer's report."),
    call("toolu_create", "Create", {
      file_path: calc,
      content: "def add(a, b):\n    return a + b\n\n\ndef subtract(a, b):\n    return a - b\n",
    }),
    run("toolu_run", "Check the new subtract function", "python3 -c 'import calc; print(calc.subtract(5, 3))'"),
    say("calc.py now has subtract(a, b), and subtract(5, 3) printed 2."),
  ],
  "SESHI-SUB": [
    call("toolu_read", "Read", { file_path: calc }),
    say("calc.py defines add(a, b), which returns a + b."),
  ],
  "SESHI-STATUS": [
    run("toolu_status", "Check this session's capture status", "seshi capture status --session --agent droid"),
    say("That is what Session Capture says about this session."),
  ],
  "SESHI-OFF": [
    run("toolu_off", "Turn capture off for this session", "seshi capture off --session --agent droid"),
    say("Session Capture is off for this session."),
  ],
};

interface Message {
  role: string;
  content: string | { type: string; text?: string }[];
}

const said = (m: Message) =>
  typeof m.content === "string" ? m.content : m.content.map((b) => b.text ?? "").join("\n");

/** The script the latest prompt that names one asks for, at the turn it has reached since. A
 * subagent's handoff names SESHI-SUB in its own session only (in its parent's, it is a call). */
function reply(messages: Message[]): Reply {
  for (let at = messages.length - 1; at >= 0; at--) {
    const message = messages[at] as Message;
    if (message.role !== "user") continue;
    const word = Object.keys(SCRIPTS).find((w) => said(message).includes(w));
    if (!word) continue;
    const script = SCRIPTS[word] as Reply[];
    const turn = messages.slice(at).filter((m) => m.role === "assistant").length;
    return script[Math.min(turn, script.length - 1)] as Reply;
  }
  return say("A stand-in model's reply.");
}

function events(r: Reply, model: string): string {
  const ev = (type: string, data: object) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const usage = { input_tokens: 120, output_tokens: 1 };
  let out = ev("message_start", {
    message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content: [], usage },
  });
  r.blocks.forEach((b, index) => {
    if (b.type === "text") {
      out += ev("content_block_start", { index, content_block: { type: "text", text: "" } });
      out += ev("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
    } else if (b.type === "thinking") {
      out += ev("content_block_start", { index, content_block: { type: "thinking", thinking: "" } });
      out += ev("content_block_delta", { index, delta: { type: "thinking_delta", thinking: b.thinking } });
      out += ev("content_block_delta", { index, delta: { type: "signature_delta", signature: "c3R1Yg==" } });
    } else {
      out += ev("content_block_start", {
        index,
        content_block: { type: "tool_use", id: b.id, name: b.name, input: {} },
      });
      out += ev("content_block_delta", {
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) },
      });
    }
    out += ev("content_block_stop", { index });
  });
  out += ev("message_delta", { delta: { stop_reason: r.stop }, usage: { output_tokens: 42 } });
  return out + ev("message_stop", {});
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(portArg ?? 18765),
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as { messages?: Message[]; stream?: boolean; model?: string };
    if (log) appendFileSync(log, `${JSON.stringify({ path: new URL(req.url).pathname, body })}\n`);
    const r = reply(body.messages ?? []);
    const model = body.model ?? "stand-in";
    if (body.stream) return new Response(events(r, model), { headers: { "content-type": "text/event-stream" } });
    const content = r.blocks.map((b) => (b.type === "thinking" ? { ...b, signature: "c3R1Yg==" } : b));
    return Response.json({ id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content, stop_reason: r.stop, usage: { input_tokens: 120, output_tokens: 42 } });
  },
});
console.log(`droid-model: http://127.0.0.1:${server.port}`);
