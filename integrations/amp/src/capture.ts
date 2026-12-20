/** Capturing Amp threads (F9): the payloads its plugin sends, where seshi keeps the threads it
 * exported, and the installer that writes that plugin. Loaded alone by `seshi hook amp <event>`,
 * so it imports only `@seshi/kit` and `node:` modules at the top (X3.3); the converter is
 * imported only when a captured thread is read.
 *
 * Amp keeps its threads on its servers, not in local files, and runs no shell hooks. seshi's
 * plugin (`./plugin.ts`) runs `seshi hook amp Stop` with `{session_id: <thread id>, cwd}` when
 * a turn is over. Once the thread is captured, seshi runs `amp threads export <id>` (the full
 * JSON, which only the thread's creator can export), converts it to an ATIF document
 * (`./convert.ts`), writes it to `<capture dir>/transcripts/amp/<id>.json` and uploads it whole.
 * Amp has no end-of-thread event, so a thread ends when the uploader finds it quiet. Threads the
 * plugin never saw (started on the web or on a phone) are left to `scripts/import-amp.ts`. */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import {
  type CaptureAgent,
  type CaptureHost,
  expandTilde,
  type HookHandler,
  handedTranscriptDir,
  handedTranscriptPath,
  type InstallContext,
  type Installer,
  type InstallPlan,
  type InstallReport,
  type InstallStatus,
  installOwnedFiles,
  isJsonObject,
  type OwnedFile,
  onPath,
  ownedFileNotes,
  ownedFileState,
  payloadObject,
  planOwnedFiles,
  removeOwnedFiles,
  stringAfter,
  stringField,
  type TranscriptInfo,
} from "@seshi/kit";
import { ampPlugin, EXPORT_TIMEOUT_MS, PLUGIN_MARKER } from "./plugin";

export const AGENT = "amp";

export const THREAD_ID = /^T-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** The thread a payload names, and where Amp ran. */
function which(payload: unknown): { session_id: string; cwd?: string } {
  const object = payloadObject(payload, AGENT);
  const id = stringField(object, "session_id");
  if (!id || !THREAD_ID.test(id)) throw new Error(`${AGENT}: the hook payload has no thread id`);
  const cwd = stringField(object, "cwd");
  return { session_id: id, ...(cwd ? { cwd } : {}) };
}

/** Amp's environment, proxy settings included, without seshi's API and OTLP credentials or the
 * import script's thread API token: Amp needs none of them. */
function ampEnv(host: CaptureHost): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(host.env)) {
    const seshis =
      key.startsWith("SESHI_") || key.startsWith("OTEL_") || key === "AMP_THREADS_TOKEN";
    if (value !== undefined && !seshis) {
      env[key] = value;
    }
  }
  return env;
}

/** `amp threads export <id>`'s output. Amp's own error text is never kept: it can hold the
 * thread's content. */
export function exportThread(host: CaptureHost, id: string, cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("amp", ["threads", "export", id], {
      env: ampEnv(host),
      ...(cwd ? { cwd } : {}),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      // npm's shim on Windows is a .cmd, which runs only through the shell.
      shell: host.platform === "win32",
    });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), EXPORT_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error(`${AGENT}: could not run amp threads export`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(new Error(`${AGENT}: amp threads export failed (${code ?? "killed"})`));
    });
  });
}

/** Whether an exported message is the last of a turn: an assistant reply that calls no tool and
 * is complete, or one that Esc or an error cut short. */
function endsTurn(message: unknown): boolean {
  if (!isJsonObject(message) || message.role !== "assistant") return false;
  const state = isJsonObject(message.state) ? message.state.type : "complete";
  if (state === "cancelled" || state === "error") return true;
  const calls =
    Array.isArray(message.content) &&
    message.content.some((block) => isJsonObject(block) && block.type === "tool_use");
  return state === "complete" && !calls;
}

/** The thread up to its last finished turn. Turns that end close together share one export
 * (see the plugin), which can run while the next turn streams; that turn is left for its own
 * `agent.end`, so its unfinished reply doesn't make the whole export unreadable. */
export function finishedTurns(thread: unknown): unknown {
  if (!isJsonObject(thread) || !Array.isArray(thread.messages)) return thread;
  const last = thread.messages.findLastIndex(endsTurn);
  return last < 0 ? thread : { ...thread, messages: thread.messages.slice(0, last + 1) };
}

/** A captured thread as the ATIF document seshi keeps and uploads. */
async function readThread(host: CaptureHost, id: string, cwd?: string) {
  const { ampUpload } = await import("./convert");
  const thread: unknown = JSON.parse(await exportThread(host, id, cwd));
  const upload = ampUpload(finishedTurns(thread));
  if (upload.session_id !== id) throw new Error(`${AGENT}: the export is for another thread`);
  return { transcript: upload.transcript };
}

/** What the plugin shows for a message seshi has for the person: it notifies `message`. */
const reply = (message: string) => ({ message });

export const AMP_HOOKS: readonly HookHandler[] = [
  {
    // A thread started or was opened: the plugin shows whether it is captured.
    event: "SessionStart",
    reply,
    parse: (payload) => ({ captures: [], announce: which(payload) }),
  },
  {
    event: "Stop",
    reply,
    parse(payload, host) {
      const thread = which(payload);
      return {
        captures: [{ ...thread, read: () => readThread(host, thread.session_id, thread.cwd) }],
      };
    },
  },
];

/** A thread file's name: `<thread id>.json`. */
const isThreadFile = (name: string) => name.endsWith(".json") && THREAD_ID.test(name.slice(0, -5));

/** Which thread a document seshi wrote is: its file name, which the document must name too. */
export function identifyAmpThread(path: string, head: string): TranscriptInfo | null {
  const id = basename(path, ".json");
  if (!isThreadFile(basename(path)) || !head.startsWith('{"schema_version":"ATIF-')) return null;
  return stringAfter(head, "session_id") === id ? { session_id: id } : null;
}

export function locateAmpThread(sessionId: string, host: CaptureHost): string | undefined {
  if (!THREAD_ID.test(sessionId)) return undefined;
  const file = handedTranscriptPath(host, AMP_CAPTURE, sessionId);
  return file && existsSync(file) ? file : undefined;
}

/** Amp's settings folder: `$XDG_CONFIG_HOME/amp`, else `~/.config/amp` (on Windows too). */
export function ampConfigDir(host: CaptureHost): string {
  const configured = host.env.XDG_CONFIG_HOME;
  return configured
    ? join(expandTilde(configured, host.home), "amp")
    : join(host.home, ".config", "amp");
}

export function pluginPath(host: CaptureHost): string {
  return join(ampConfigDir(host), "plugins", "seshi.ts");
}

const owned = (context: InstallContext): OwnedFile[] => [
  {
    path: pluginPath(context),
    text: ampPlugin(context.command),
    marker: PLUGIN_MARKER,
    summary: "seshi's plugin: it hands each finished turn to seshi",
  },
];

const RESTART = "Amp loads plugins when it starts: restart Amp to load it";

export const ampInstaller: Installer = {
  detect: (host) =>
    existsSync(ampConfigDir(host)) ||
    existsSync(join(host.home, ".local", "share", "amp")) ||
    onPath(host, "amp"),

  async install(context: InstallContext): Promise<InstallReport> {
    const { changed, notes } = installOwnedFiles(owned(context), AGENT);
    if (changed.length > 0) notes.push(RESTART);
    return { changed, notes };
  },

  async plan(context: InstallContext): Promise<InstallPlan> {
    const { files, notes } = planOwnedFiles(owned(context), AGENT);
    if (files.some((f) => f.action !== "unchanged")) notes.push(RESTART);
    return { files, notes };
  },

  async uninstall(context: InstallContext): Promise<InstallReport> {
    return { changed: removeOwnedFiles(owned(context)), notes: [] };
  },

  async status(context: InstallContext): Promise<InstallStatus> {
    const states = owned(context).map(ownedFileState);
    return {
      installed: states.every((s) => s.ours),
      files: states.map(({ path, present, ours }) => ({ path, present, ours })),
      notes: ownedFileNotes(states, AGENT),
    };
  },
};

export const AMP_CAPTURE: CaptureAgent = {
  name: AGENT,
  // Seshi reads the converted thread with its ATIF reader, as the import scripts send it, so a
  // thread captured live and one imported later are the same session.
  format: "atif",
  encoding: "json",
  chunkable: false,
  hooks: AMP_HOOKS,
  sweep: [
    {
      root: "~/.local/state/seshi/transcripts/amp",
      resolve: (host) => handedTranscriptDir(host, AGENT),
      depths: [1],
      match: isThreadFile,
    },
  ],
  identify: identifyAmpThread,
  locate: locateAmpThread,
  installer: ampInstaller,
};
