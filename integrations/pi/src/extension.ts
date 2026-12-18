/** The pi extension `seshi capture install pi` writes to `~/.pi/agent/extensions/seshi.ts`, and
 * `seshi capture install omp` to `~/.omp/agent/extensions/seshi.ts`: Oh My Pi, a fork of pi, keeps
 * pi's extension API.
 *
 * pi runs no shell hooks: it loads extensions, TypeScript modules it imports (through jiti) at
 * start-up, in every mode (interactive, print, JSON, RPC). This one hands pi's lifecycle events
 * to `seshi hook pi <event>` with a JSON payload on stdin, the way an agent's own hooks do, so
 * capture works as it does for Claude Code: the rules, the spool and the uploader are seshi's.
 * It is plain JavaScript (no type annotations), so it loads whatever pi does with types. */

import { bridgeRuntime, CAPTURE_COMMAND } from "@seshi/kit";

export const EXTENSION_MARKER = "seshi:pi-extension";
export const OMP_EXTENSION_MARKER = "seshi:omp-extension";
export const EXTENSION_VERSION = 4;

/** The program that loads the extension. */
export interface ExtensionHost {
  /** The agent seshi files its sessions under, as in `seshi hook <agent>`. */
  readonly agent: string;
  readonly app: string;
  readonly marker: string;
  readonly shutdownMs: number;
  /** Variables the program sets for itself in a named profile, the first of them naming it,
   * which seshi is not given then. */
  readonly profileEnv?: readonly string[];
}

export const PI_HOST: ExtensionHost = {
  agent: "pi",
  app: "pi",
  marker: EXTENSION_MARKER,
  shutdownMs: 3000,
};

/** Oh My Pi gives `session_shutdown` handlers 2 seconds. A named profile sets its name, and its
 * agent folder as `PI_CODING_AGENT_DIR` in place of the person's, for what it runs; the default
 * profile sets neither. */
export const OMP_HOST: ExtensionHost = {
  agent: "omp",
  app: "Oh My Pi",
  marker: OMP_EXTENSION_MARKER,
  shutdownMs: 1500,
  profileEnv: ["OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR"],
};

export function piExtension(command: readonly string[], host: ExtensionHost = PI_HOST): string {
  const { agent, app } = host;
  return `// ${host.marker} v${EXTENSION_VERSION} -- written by "seshi capture install ${agent}", which rewrites
// it; "seshi capture uninstall ${agent}" removes it, so edits do not last.
//
// Session Capture for ${app}: when an agent run ends and when the session ends, ${app}'s session file is
// handed to seshi, which uploads it to your team's session store, or leaves it out as your
// capture rules say. The footer shows whether this session is captured;
// /session-capture off|on|status turns it off or on for this session, and /session-capture
// share|unshare lets your team read it (or not). ${app} started with --no-extensions or --no-session
// captures nothing.

import { spawn } from "node:child_process";

const SESHI = ${JSON.stringify(command)};
const AGENT = ${JSON.stringify(agent)};
const STATUS_KEY = "seshi";
// How long quitting ${app} waits for seshi to take the session that ended.
const SHUTDOWN_TIMEOUT_MS = ${host.shutdownMs};

${bridgeRuntime(host.profileEnv)}

// The session ${app} is in; undefined when it keeps no session file (--no-session).
function session(ctx) {
  const manager = ctx.sessionManager;
  const file = manager.getSessionFile();
  if (!file) return undefined;
  const header = manager.getHeader();
  return {
    session_id: manager.getSessionId(),
    transcript_path: file,
    cwd: ctx.cwd,
    ...(header && header.parentSession ? { parent_session: header.parentSession } : {}),
  };
}

async function hook(event, ctx, extra, timeoutMs) {
  const which = session(ctx);
  if (!which) return;
  const run = await seshi(["hook", AGENT, event], JSON.stringify({ ...which, ...extra }), {
    cwd: ctx.cwd,
    timeoutMs,
  });
  if (!ctx.hasUI) return;
  for (const message of messages(run.stdout)) ctx.ui.notify(message, "info");
}

async function refresh(ctx) {
  if (!ctx.hasUI) return;
  const which = session(ctx);
  if (!which) {
    ctx.ui.setStatus(STATUS_KEY, undefined);
    return;
  }
  const run = await seshi(
    ["statusline", "--agent", AGENT],
    JSON.stringify({ session_id: which.session_id, cwd: which.cwd }),
    { cwd: ctx.cwd, env: { NO_COLOR: "1" } },
  );
  const text = run.code === 0 ? run.stdout.trim().split("\\n")[0] : "";
  ctx.ui.setStatus(STATUS_KEY, text || undefined);
}

export default function (pi) {
  // Not awaited: the footer can fill in after ${app} has started.
  pi.on("session_start", (_event, ctx) => {
    void refresh(ctx);
  });
  // Not awaited either: the next prompt need not wait for seshi. In print mode the session's
  // end, which is awaited, hands it over again before ${app} exits.
  pi.on("agent_end", (_event, ctx) => {
    void hook("Stop", ctx, {}).then(() => refresh(ctx));
  });
  pi.on("session_shutdown", async (event, ctx) => {
    // /reload restarts the extensions, not the session: it carries on.
    if (event && event.reason === "reload") return;
    await hook("SessionEnd", ctx, {}, SHUTDOWN_TIMEOUT_MS);
  });
  pi.registerCommand("${CAPTURE_COMMAND}", {
    description:
      "Session Capture: turn it off or on for this session, show whether it is captured, or share it with your team (off, on, status, share, unshare)",
    handler: async (args, ctx) => {
      await hook("Command", ctx, { prompt: \`/${CAPTURE_COMMAND} \${args || ""}\`.trim() });
      await refresh(ctx);
    },
  });
}
`;
}
