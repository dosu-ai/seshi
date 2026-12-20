/** The Amp plugin `seshi capture install amp` writes to `~/.config/amp/plugins/seshi.ts`.
 *
 * Amp runs no shell hooks and keeps its threads on its servers, not in local files. It loads
 * plugins, TypeScript modules whose default export it calls with its plugin API, and fires
 * `agent.end` when a turn is over. This one hands that to `seshi hook amp Stop` with the
 * thread's id on stdin, the way an agent's own hooks do, so capture works as it does for
 * Claude Code: the rules, the spool and the uploader are seshi's. seshi then exports the thread
 * with `amp threads export`, only once it is captured. It is plain JavaScript (no type
 * annotations), so it loads whatever Amp does with types. */

import { bridgeRuntime } from "@seshi/kit";

export const PLUGIN_MARKER = "seshi:amp-plugin";
export const PLUGIN_VERSION = 1;

/** How long a turn's hand-over may take: seshi exports the whole thread before it returns. The
 * plugin never waits for it, so the next prompt doesn't either. */
export const STOP_TIMEOUT_MS = 120_000;

export function ampPlugin(command: readonly string[]): string {
  return `// ${PLUGIN_MARKER} v${PLUGIN_VERSION} -- written by "seshi capture install amp", which rewrites
// it; "seshi capture uninstall amp" removes it, so edits do not last.
//
// Session Capture for Amp: when a turn ends, the thread's id is handed to seshi, which exports
// the thread with "amp threads export" and uploads it to your team's session store, or leaves
// it out as your capture rules say. "seshi capture pause" in a terminal pauses it.

import { spawn } from "node:child_process";

const SESHI = ${JSON.stringify(command)};
const AGENT = "amp";
const STOP_TIMEOUT_MS = ${STOP_TIMEOUT_MS};

${bridgeRuntime()}

async function hook(event, threadId, ctx, timeoutMs) {
  if (typeof threadId !== "string" || !threadId) return;
  const cwd = process.cwd();
  const run = await seshi(["hook", AGENT, event], JSON.stringify({ session_id: threadId, cwd }), {
    cwd,
    timeoutMs,
  });
  if (!ctx || !ctx.ui || typeof ctx.ui.notify !== "function") return;
  for (const message of messages(run.stdout)) await ctx.ui.notify(message);
}

export default function (amp) {
  // Not awaited: the thread need not wait for seshi to say whether it is captured.
  amp.on("session.start", (event, ctx) => {
    void hook("SessionStart", event.thread && event.thread.id, ctx).catch(() => {});
  });
  // Not awaited either: the next prompt need not wait for the export.
  amp.on("agent.end", (event, ctx) => {
    void hook("Stop", event.thread && event.thread.id, ctx, STOP_TIMEOUT_MS).catch(() => {});
  });
}
`;
}
