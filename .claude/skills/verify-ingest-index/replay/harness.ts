// Shared pieces for the replays: a folder store in a temp dir, a store wrapper that pauses
// (or fails) a chosen call so a replay can put the real code's steps in a model path's order,
// and a seeded session. Run a replay from the repository root: `bun <replay>.ts`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ingest } from "@seshi/pipeline";
import { MEMORY_INDEX, SqliteIndex } from "@seshi/search";
import { archiveId, FsStore, keys, type Store } from "@seshi/store";

export const OWNER = "alice";
export const FORMAT = "trajectory";
export const EVENTS = ["user", "assistant", "tool_call"] as const;

export function tempStore(): { store: FsStore; dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "seshi-replay-"));
  return { store: new FsStore(dir), dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

export function memoryIndex(): SqliteIndex {
  return new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
}

export const archive = (session: string) => archiveId(OWNER, FORMAT, session);
export const metadataKey = (session: string) => keys.metadata(OWNER, archive(session));
export const traceKey = (session: string, hash: string) => keys.trace(OWNER, archive(session), hash);

const TS = "2026-12-01T00:00:00.000Z";

export function records(...texts: string[]) {
  return [
    { role: "meta", source: FORMAT },
    ...texts.map((content, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content, timestamp: TS })),
  ] as never;
}

export function upload(
  store: Store,
  session: string,
  texts: string[],
  extra: Record<string, unknown> = {},
) {
  const { metadata, ...rest } = extra;
  return ingest({
    store,
    owner: OWNER,
    records: records(...texts),
    metadata: { session_id: session, format: FORMAT, ...(metadata as object) },
    ...rest,
  } as never);
}

/** A latch the replay opens when it wants the paused call to go on. */
export function latch() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

type Method = "get" | "put" | "delete" | "stat" | "list";

/** `store`, except that the first `method` call on a key that `match` accepts tells `reached`
 * and waits for `release` first (when = "before") or after it returns (when = "after"); with
 * `fail`, it throws instead of running once released. Every other call goes straight through. */
export function pauseAt(
  store: Store,
  method: Method,
  match: (key: string) => boolean,
  options: { when?: "before" | "after"; fail?: Error } = {},
) {
  const reached = latch();
  const release = latch();
  let armed = true;
  const wrapped = new Proxy(store, {
    get(target, prop, receiver) {
      const real = Reflect.get(target, prop, receiver);
      if (prop !== method || typeof real !== "function") {
        return typeof real === "function" ? real.bind(target) : real;
      }
      return async (key: string, ...rest: unknown[]) => {
        if (!armed || !match(key)) return real.call(target, key, ...rest);
        armed = false;
        if (options.when === "after") {
          const result = await real.call(target, key, ...rest);
          reached.open();
          await release.opened;
          return result;
        }
        reached.open();
        await release.opened;
        if (options.fail) throw options.fail;
        return real.call(target, key, ...rest);
      };
    },
  }) as Store;
  return { store: wrapped, reached: reached.opened, release: release.open };
}

export function verdict(bug: boolean, found: string, fixed: string): void {
  console.log(bug ? `REPRODUCED: ${found}` : `NOT REPRODUCED: ${fixed}`);
  process.exit(bug ? 1 : 0);
}
