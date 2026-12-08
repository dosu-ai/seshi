/** Hooks in Claude Code's shape (F9): a JSON object on stdin naming the session, its transcript
 * and its folder. Copilot CLI, Factory Droid, Gemini CLI and Antigravity send much the same under
 * other names. Loaded by `seshi hook`, so it imports only this package (X3.3). */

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
  /** The session started: nothing to upload; its id goes to `envFile`, if any. */
  | "start"
  /** A turn ended, or a compaction is about to run: upload the transcript so far. */
  | "turn"
  /** A subagent finished: the parent's turn, and the subagent's own session (`subagent`). */
  | "subagent"
  /** The session ended: upload the rest and mark it final. */
  | "end";

/** An agent's hooks, where they take Claude Code's shape. */
export interface ClaudeStyleHooks {
  /** seshi's name for the agent (`seshi hook <agent> <event>`). */
  readonly agent: string;
  /** The agent's event names, each with its role. */
  readonly events: Readonly<Record<string, HookEventRole>>;
  /** Payload field names, where they differ from Claude Code's. */
  readonly fields?: {
    readonly session?: string;
    readonly transcript?: string;
    readonly cwd?: string;
  };
  /** The subagent's own session at a `subagent` event, if the payload names one. */
  subagent?(payload: Record<string, unknown>, parent: HookCapture): HookCapture | undefined;
  /** A file the agent sources for later commands (Claude Code's `CLAUDE_ENV_FILE`), so
   * `seshi capture off --session` knows its session. */
  envFile?(host: CaptureHost): string | undefined;
  /** Which other agent made the call, if any; its calls are ignored (Devin and Cursor run
   * Claude Code's hooks). */
  otherAgent?(payload: unknown, env: CaptureHost["env"]): string | undefined;
  /** Why the session is someone else's to capture on this machine, if it is: its calls are
   * ignored (Claude Code's, when a repository's own cloud hooks capture its cloud session). */
  leftTo?(host: CaptureHost): string | undefined;
  /** Other folders the session works in at once, as `HookCapture.folders` (the clones under a
   * Claude Code cloud session with several repositories). */
  folders?(cwd: string, host: CaptureHost): string[] | undefined;
}

/** seshi's handlers for `hooks`, one per event, in the order `events` gives them (an object's key
 * order: event names are never number-like). A role that isn't one throws here, not at the
 * hook's first call. */
export function claudeStyleHooks(hooks: ClaudeStyleHooks): HookHandler[] {
  const { agent } = hooks;
  const session = hooks.fields?.session ?? "session_id";
  const transcript = hooks.fields?.transcript ?? "transcript_path";
  const folder = hooks.fields?.cwd ?? "cwd";

  const capture = (payload: unknown, host?: CaptureHost, final = false): HookCapture => {
    const object = payloadObject(payload, agent);
    const id = stringField(object, session);
    if (!id) throw new Error(`${agent}: the hook payload has no ${session}`);
    const path = stringField(object, transcript);
    const cwd = stringField(object, folder);
    const folders = cwd && host ? hooks.folders?.(cwd, host) : undefined;
    return {
      session_id: id,
      ...(path ? { transcript_path: path } : {}),
      ...(cwd ? { cwd } : {}),
      ...(folders?.length ? { folders } : {}),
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
    turn: (payload, host) => ({ captures: [capture(payload, host)] }),
    subagent(payload, host) {
      const parent = capture(payload, host);
      const child = hooks.subagent?.(payloadObject(payload, agent), parent);
      return { captures: child ? [parent, child] : [parent] };
    },
    end: (payload, host) => ({ captures: [capture(payload, host, true)] }),
  };

  return Object.entries(hooks.events).map(([event, role]) => {
    const handle = Object.hasOwn(roles, role) ? roles[role] : undefined;
    if (!handle) {
      throw new Error(
        `${agent}: ${event} has no hook role "${String(role)}" (start, turn, subagent or end)`,
      );
    }
    return {
      event,
      parse(payload: unknown, host: CaptureHost) {
        const other = hooks.otherAgent?.(payload, host.env);
        if (other)
          return { captures: [], ignored: `${agent} ${event}: ignored a call from ${other}` };
        const leftTo = hooks.leftTo?.(host);
        if (leftTo) return { captures: [], ignored: `${agent} ${event}: ${leftTo}` };
        return handle(payload, host);
      },
    };
  });
}
