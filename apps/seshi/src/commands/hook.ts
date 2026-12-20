import { appendLog, claimHook, runHook } from "@seshi/capture/fast";
import { CAPTURE_COMMAND, type CaptureRequest, hookHandler } from "@seshi/kit";
import { captureAgent } from "../capture-agents";
import { EXIT } from "../cli/exit";
import { pathsOf, startUploader } from "./capture-host";
import type { CommandContext } from "./index";

const STDIN_TIMEOUT_MS = 5000;
const STALE_CLOUD_FLAG = "--cloud";

async function readInput(ctx: CommandContext): Promise<string> {
  if (ctx.tty?.stdin || !ctx.stdin) return "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(""), STDIN_TIMEOUT_MS);
  });
  try {
    return await Promise.race([ctx.stdin(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function run(ctx: CommandContext): Promise<number> {
  const { paths } = pathsOf(ctx);
  const [agentName, event, ...rest] = ctx.argv;
  const log = (line: string) =>
    appendLog(paths.log, `hook ${agentName ?? "?"} ${event ?? "?"}: ${line}`);
  // A Cursor hook an earlier seshi committed to a repository for Cursor Cloud passes `--cloud`.
  // seshi no longer captures Cursor Cloud through hooks, so such a hook does nothing.
  if (agentName === "cursor" && rest.includes(STALE_CLOUD_FLAG)) {
    log(
      "a Cursor Cloud hook committed to a repository; seshi no longer captures through it (remove it: docs/capture.md#cursor-cloud-agents)",
    );
    return EXIT.ok;
  }
  try {
    await hook(ctx, agentName, event, rest, log);
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
  }
  return EXIT.ok;
}

async function hook(
  ctx: CommandContext,
  agentName: string | undefined,
  event: string | undefined,
  rest: string[],
  log: (line: string) => void,
): Promise<void> {
  if (!agentName || !event) {
    log("usage: seshi hook <agent> <event>");
    return;
  }
  const load = captureAgent(agentName);
  // After `--`, the program Codex's `notify` named before seshi, run with the same payload:
  // Codex runs only one `notify` program.
  const dash = rest.indexOf("--");
  const args = dash === -1 ? rest : rest.slice(0, dash);
  const after = dash === -1 ? [] : rest.slice(dash + 1);
  // Codex appends the payload as the last argument, after whatever the installer wrote.
  let text: string;
  let chain: string[] = [];
  if (after.length > 0 && (after.at(-1) ?? "").trimStart().startsWith("{")) {
    text = after.at(-1) as string;
    chain = after.slice(0, -1);
  } else if (args.length > 0) {
    text = args.at(-1) as string;
    chain = after;
  } else {
    text = await readInput(ctx);
    chain = after;
  }
  if (chain.length > 0 && ctx.spawn) {
    await ctx.spawn(text ? [...chain, text] : chain).catch((err: unknown) => {
      log(`could not run ${chain[0]}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
  if (!text.trim()) return;

  if (!load) {
    log(`this seshi does not capture '${agentName}'`);
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    log("the hook payload is not JSON");
    return;
  }
  const { host, paths } = pathsOf(ctx);
  const agent = await load;
  const handler = hookHandler(agent, event);
  // A plugin's copy of this hook and install's can both run: the agent shows what each prints,
  // so the second says nothing (unless its answer also stops the message), and captures nothing
  // again.
  const once = handler?.repeatable ? undefined : claimHook(paths, agentName, event, text, payload);
  if (once?.copy) {
    log(
      "the same call ran moments ago from another copy of seshi's hooks; captured and answered once",
    );
  }
  try {
    const outcome = await runHook({ agent, event, payload, host, paths, copy: once?.copy });
    if (outcome.ignored) log(outcome.ignored);
    for (const problem of outcome.problems ?? []) log(problem);
    const reply = (message: string) =>
      ctx.stdout(JSON.stringify(handler?.reply?.(message) ?? { systemMessage: message }));
    if (outcome.said) reply(outcome.said);
    if (outcome.announced) reply(notice(outcome.announced, agentName));
    if (outcome.requested) reply(await carryOut(ctx, agentName, outcome.requested));
    if (outcome.spooled.length > 0) await startUploader(ctx, paths);
  } finally {
    once?.done();
  }
}

/** What a session is told when it starts or the person asks (Codex shows it as a notice,
 * Cursor in place of the message it stopped). */
export function notice(
  { decision }: { decision: { capture: boolean; reason: string } },
  agent: string,
): string {
  const off = `${agent === "codex" ? "$" : "/"}${CAPTURE_COMMAND} off`;
  return decision.capture
    ? `Session Capture ◉ · this session is uploaded to your team's session store as you work; ${off} stops it`
    : `Session Capture ⏸ · ${decision.reason}`;
}

/** What a command seshi runs on the person's behalf printed, and its exit code. */
export interface Ran {
  code: number;
  /** Its `--json` answer: on stdout, or on stderr when it refused. */
  said: Record<string, unknown>;
}

/** Run one of seshi's commands in this process with `--json`, as the person would have from a
 * terminal; an error it does not classify counts as a failure, with its message. */
async function runQuietly(
  ctx: CommandContext,
  run: (ctx: CommandContext) => Promise<number>,
  argv: string[],
): Promise<Ran> {
  let out = "";
  let err = "";
  let code: number;
  try {
    code = await run({
      ...ctx,
      argv: [...argv, "--json"],
      stdout: (line) => {
        out += line;
      },
      stderr: (line) => {
        err += line;
      },
    });
  } catch (error) {
    return {
      code: EXIT.failure,
      said: { error: { message: error instanceof Error ? error.message : String(error) } },
    };
  }
  try {
    return { code, said: JSON.parse(out || err) };
  } catch {
    return { code, said: err.trim() ? { error: { message: err.trim() } } : {} };
  }
}

/** Why a command refused, from its `--json` answer: a usage error's message without the usage
 * that follows it. */
function refusal({ code, said }: Ran): string {
  const error = said.error as { code?: string; message?: string } | undefined;
  const message = error?.message?.trim();
  if (!message) return `exit ${code}`;
  return error?.code === "usage" ? (message.split("\n")[0] ?? message) : message;
}

/** Turn capture off or on for the session the person asked about, as `seshi capture off|on
 * --session <id>` would, or share or unshare it, as `seshi share|unshare --session <id>` would,
 * and say what happened. */
async function carryOut(
  ctx: CommandContext,
  agent: string,
  {
    action,
    session,
  }: { action: CaptureRequest; session: { session_id: string; transcript_path?: string } },
): Promise<string> {
  const which = ["--session", session.session_id, "--agent", agent];
  if (action === "share" || action === "unshare") {
    const { run } = await import("./share");
    return shared(action, await runQuietly(ctx, (c) => run(c, action), which));
  }
  const { run } = await import("./capture");
  const ran = await runQuietly(ctx, (c) => run(c, session.transcript_path), [action, ...which]);
  if (ran.code !== 0) return `Session Capture could not be turned ${action}: ${refusal(ran)}`;
  const said = ran.said as { retracting?: boolean; fresh?: boolean; unfrozen?: boolean };
  if (action === "off") {
    return `Session Capture ⏸ · turned off for this session; ${said.retracting ? "what it uploaded is being retracted" : "nothing of it was uploaded"}`;
  }
  const more = [
    ...(said.fresh ? ["it is uploaded again from its start"] : []),
    ...(said.unfrozen ? ["a pause had stopped it, so all of it is uploaded now"] : []),
  ];
  return `Session Capture ◉ · turned on for this session${more.length > 0 ? `; ${more.join("; ")}` : ""}`;
}

/** What `seshi share|unshare` did, said for the session the person is in. Marked ✓, not ◉:
 * who may read a session says nothing about whether it is captured, and an agent's plugin reads
 * ◉ and ⏸ as that. A subagent's session it could not change, or a refusal, is unmarked. */
export function shared(action: "share" | "unshare", ran: Ran): string {
  if (ran.code !== EXIT.ok && ran.code !== EXIT.attention) {
    return `Session Capture · could not ${action} this session: ${refusal(ran)}`;
  }
  const said = ran.said as {
    visibility?: string;
    readers?: string;
    subagents?: string[];
    failed?: { session_id: string; error: string }[];
  };
  const count = said.subagents?.length ?? 0;
  const also = count > 0 ? `, with its ${count} subagent session${count === 1 ? "" : "s"}` : "";
  const done = `${action === "share" ? "shared" : "unshared"} this session${also}: visibility is ${said.visibility ?? (action === "share" ? "org" : "owner")}${said.readers ? `, so ${said.readers}` : ""}`;
  const failed = (said.failed ?? []).map(
    (f) => `subagent session ${f.session_id} not changed: ${f.error}`,
  );
  return failed.length > 0
    ? `Session Capture · ${done}; ${failed.join("; ")}`
    : `Session Capture ✓ · ${done}`;
}
