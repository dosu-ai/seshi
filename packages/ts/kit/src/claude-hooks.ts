/** Hooks in Claude Code's shape, for any agent that has them (F9). Claude Code's hooks get a JSON
 * object on stdin naming the session, its transcript and the folder it runs in; Copilot CLI,
 * Factory Droid, Gemini CLI and Antigravity hand theirs much the same object, under field names
 * and at events that differ a little. An agent describes its hooks once
 * (`ClaudeStyleHooks`: which events, what each is to seshi, which fields) and gets seshi's
 * handlers for them; what goes beyond names (a subagent's own transcript, a file the agent reads
 * `export` lines from, how a call from another agent shows) it gives as functions. Loaded by
 * `seshi hook`, so it imports only this package (X3.3). */

import {
  type CaptureHost,
  type HookCapture,
  type HookHandler,
  type HookResult,
  payloadObject,
  stringField,
} from "./capture";

/** What a hook event is to seshi. */
export type HookEventRole =
  /** The session started: nothing to upload yet. Where the agent allows it (`envFile`), the
   * session's id goes to the commands it runs later. */
  | "start"
  /** A turn ended, or the conversation is about to be compacted: what the transcript holds so far
   * is uploaded. */
  | "turn"
  /** A subagent finished, in its parent's session: the parent's turn, and the subagent's own
   * transcript when the payload names it (`subagent`). */
  | "subagent"
  /** The session ended: the rest is uploaded, and the session is final. */
  | "end";

/** An agent's hooks, where they take Claude Code's shape. */
export interface ClaudeStyleHooks {
  /** seshi's name for the agent (`seshi hook <agent> <event>`), in errors and the log. */
  readonly agent: string;
  /** Each event seshi handles, under the agent's own name for it, and what it is to seshi. */
  readonly events: Readonly<Record<string, HookEventRole>>;
  /** The payload's fields for the session id, the transcript's path and the folder; Claude
   * Code's (`session_id`, `transcript_path`, `cwd`) where unset. */
  readonly fields?: {
    readonly session?: string;
    readonly transcript?: string;
    readonly cwd?: string;
  };
  /** At a `subagent` event, the subagent's own session, from the payload and its parent's
   * capture; undefined when the payload names none. */
  subagent?(payload: Record<string, unknown>, parent: HookCapture): HookCapture | undefined;
  /** At a `start` event, a file the agent reads `export` lines from for every command it runs
   * later in the session (Claude Code's `CLAUDE_ENV_FILE`): seshi writes `SESHI_SESSION_ID` and
   * `SESHI_AGENT` there, so `seshi capture off --session` knows the session it runs in. */
  envFile?(host: CaptureHost): string | undefined;
  /** Which other agent made the call, and how that shows; undefined when it is this agent's.
   * Agents read each other's hook settings (Devin and Cursor run Claude Code's), and a call
   * another agent made is ignored (`HookResult.ignored`). */
  otherAgent?(payload: unknown, env: CaptureHost["env"]): string | undefined;
}

/** seshi's handlers for `hooks`, one per event, in the order `events` gives them. */
export function claudeStyleHooks(hooks: ClaudeStyleHooks): HookHandler[] {
  const { agent } = hooks;
  const session = hooks.fields?.session ?? "session_id";
  const transcript = hooks.fields?.transcript ?? "transcript_path";
  const folder = hooks.fields?.cwd ?? "cwd";

  const capture = (payload: unknown, final = false): HookCapture => {
    const object = payloadObject(payload, agent);
    const id = stringField(object, session);
    if (!id) throw new Error(`${agent}: the hook payload has no ${session}`);
    const path = stringField(object, transcript);
    const cwd = stringField(object, folder);
    return {
      session_id: id,
      ...(path ? { transcript_path: path } : {}),
      ...(cwd ? { cwd } : {}),
      ...(final ? { final } : {}),
    };
  };

  const roles: Record<HookEventRole, (payload: unknown, host: CaptureHost) => HookResult> = {
    start(payload, host) {
      const { session_id } = capture(payload);
      const file = hooks.envFile?.(host);
      return {
        captures: [],
        ...(file
          ? { exportEnv: { file, vars: { SESHI_SESSION_ID: session_id, SESHI_AGENT: agent } } }
          : {}),
      };
    },
    turn: (payload) => ({ captures: [capture(payload)] }),
    subagent(payload) {
      const parent = capture(payload);
      const child = hooks.subagent?.(payloadObject(payload, agent), parent);
      return { captures: child ? [parent, child] : [parent] };
    },
    end: (payload) => ({ captures: [capture(payload, true)] }),
  };

  return Object.entries(hooks.events).map(([event, role]) => ({
    event,
    parse(payload, host) {
      const other = hooks.otherAgent?.(payload, host.env);
      if (other)
        return { captures: [], ignored: `${agent} ${event}: ignored a call from ${other}` };
      return roles[role](payload, host);
    },
  }));
}
