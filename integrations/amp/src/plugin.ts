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
const PLUGIN_VERSION = 1;

/** How long `amp threads export` may take before the hand-over gives up. */
export const EXPORT_TIMEOUT_MS = 120_000;

/** How long a turn's hand-over may take: seshi exports the whole thread (up to
 * `EXPORT_TIMEOUT_MS`) before it keeps and spools it, so this leaves it time for both. The
 * plugin never waits for it, so the next prompt doesn't either. */
const STOP_TIMEOUT_MS = EXPORT_TIMEOUT_MS + 30_000;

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
  const cwd = process.cwd();
  // ended_at keeps a turn that ends right after the last one from looking like a copy of it.
  const payload = { session_id: threadId, cwd, ...(event === "Stop" ? { ended_at: Date.now() } : {}) };
  const run = await seshi(["hook", AGENT, event], JSON.stringify(payload), { cwd, timeoutMs });
  if (!ctx || !ctx.ui || typeof ctx.ui.notify !== "function") return;
  for (const message of messages(run.stdout)) await ctx.ui.notify(message);
}

// Each hand-over exports the whole thread, so a thread runs one at a time: turns that end while
// one runs share a single hand-over after it, which exports everything they added.
const running = new Set();
const again = new Set();
async function stop(threadId, ctx) {
  if (running.has(threadId)) return void again.add(threadId);
  running.add(threadId);
  try {
    do {
      again.delete(threadId);
      await hook("Stop", threadId, ctx, STOP_TIMEOUT_MS).catch(() => {});
    } while (again.has(threadId));
  } finally {
    running.delete(threadId);
  }
}

const threadOf = (event) =>
  event && event.thread && typeof event.thread.id === "string" && event.thread.id
    ? event.thread.id
    : undefined;

export default function (amp) {
  // Not awaited: the thread need not wait for seshi to say whether it is captured.
  amp.on("session.start", (event, ctx) => {
    const id = threadOf(event);
    if (id) void hook("SessionStart", id, ctx).catch(() => {});
  });
  // Not awaited either: the next prompt need not wait for the export.
  amp.on("agent.end", (event, ctx) => {
    const id = threadOf(event);
    if (id) void stop(id, ctx);
  });
}`;
}
