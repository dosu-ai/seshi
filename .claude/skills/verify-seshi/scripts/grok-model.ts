/** A stand-in for an OpenAI Responses endpoint on localhost, so a real grok CLI runs with no xAI
 * account: grok takes it as a custom model (see features/grok.md). Words in the prompt script
 * the turn, one tool call each, before a long reply:
 * - `RUNCMD`: runs `ls && cat login.ts`. `FAILCMD`: runs `cat missing.txt`, which fails.
 * - `READ`: reads `login.ts`. `SPAWN`: starts a background subagent. `THINK`: reasons first.
 * - `SESHI-STATUS`: runs `seshi capture status --session --agent grok`.
 * - `SESHI-OFF`: runs `seshi capture off --session --agent grok`.
 *   bun .claude/skills/verify-seshi/scripts/grok-model.ts [port] */

const port = Number(process.argv[2] ?? 18766);
const REPLY =
  "The login handler lives in src/auth/login.ts: it checks the password hash, issues a session cookie and redirects to the dashboard. ";

type Item = Record<string, unknown>;
let n = 0;

function stream(items: Item[]): Response {
  const id = `resp_${++n}`;
  const response = (status: string, output: Item[]) => ({
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model: "stand-in",
    status,
    output,
    ...(status === "completed"
      ? { usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } }
      : {}),
  });
  const events: [string, Item][] = [["response.created", { response: response("in_progress", []) }]];
  items.forEach((item, index) => {
    // grok reads reasoning from its summary's deltas, not from the finished item.
    const summary = item.type === "reasoning" ? (item.summary as Item[]) : undefined;
    events.push(["response.output_item.added", { output_index: index, item: summary ? { ...item, summary: [] } : item }]);
    if (summary) {
      events.push(["response.reasoning_summary_text.delta", { output_index: index, summary_index: 0, item_id: item.id, delta: summary[0]?.text }]);
    }
    if (item.type === "message") {
      const text = (item.content as Item[])[0]?.text;
      events.push(["response.output_text.delta", { output_index: index, content_index: 0, item_id: item.id, delta: text }]);
    }
    events.push(["response.output_item.done", { output_index: index, item }]);
  });
  events.push(["response.completed", { response: response("completed", items) }]);
  const body = events
    .map(([type, data], i) => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: i, ...data })}\n\n`)
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const run = (callId: string, name: string, args: Item): Item => ({
  type: "function_call",
  id: `fc_${callId}`,
  call_id: callId,
  name,
  arguments: JSON.stringify(args),
});
const shell = (callId: string, command: string) =>
  run(callId, "run_terminal_command", { command, description: `Run ${command}` });

/** The next tool call the prompt scripts, once each. */
function nextCall(input: string): Item | undefined {
  const steps: [string, string, () => Item][] = [
    ["SESHI-STATUS", "call_status", () => shell("call_status", "seshi capture status --session --agent grok")],
    ["SESHI-OFF", "call_off", () => shell("call_off", "seshi capture off --session --agent grok")],
    ["RUNCMD", "call_cmd", () => shell("call_cmd", "ls && cat login.ts")],
    ["READ", "call_read", () => run("call_read", "read_file", { target_file: "login.ts" })],
    ["FAILCMD", "call_fail", () => shell("call_fail", "cat missing.txt")],
    ["SPAWN", "call_spawn", () => run("call_spawn", "spawn_subagent", { prompt: "Where is the logout handler?", description: "Find the logout handler" })],
  ];
  for (const [word, id, call] of steps) if (input.includes(word) && !input.includes(id)) return call();
  return undefined;
}

const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/models")) {
      return Response.json({ object: "list", data: [{ id: "stand-in", object: "model" }] });
    }
    if (!url.pathname.endsWith("/responses")) return new Response("not found", { status: 404 });
    const request = (await req.json().catch(() => ({}))) as { input?: unknown };
    const input = JSON.stringify(request.input ?? []);
    const call = nextCall(input);
    if (call) return stream([call]);
    const reasoning = input.includes("THINK")
      ? [{ type: "reasoning", id: `rs_${n}`, summary: [{ type: "summary_text", text: "Check login.ts first, then answer." }] }]
      : [];
    const message = {
      type: "message",
      id: `msg_${n}`,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: REPLY.repeat(6).trim(), annotations: [] }],
    };
    return stream([...reasoning, message]);
  },
});
console.log(`grok-model: http://127.0.0.1:${server.port}/v1`);
