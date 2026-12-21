import type { ChangesPage } from "@seshi/model";
import { changeStamp, keys, parseChangeKey } from "@seshi/store";
import { type Backend, ServerBackend, ServerlessBackend } from "../backend";
import type { ChangesFound, ChangesRead, ServerView } from "./deps";

const CHANGE_PAGE = 1000;

/** An owner's change feed as the doctor reads it: a page of keys at a time, from `after` (the
 * last page's `cursor`) or else from `since`, and the entries behind the keys it keeps. */
export interface ChangeFeed {
  list(page: { after?: string; since: string; limit: number }): Promise<{
    keys: string[];
    cursor: string | undefined;
    truncated: boolean;
  }>;
  load(keys: string[]): Promise<ChangesPage["entries"]>;
}

export function serverView(backend: Backend): ServerView {
  const view: ServerView = {
    mode: backend.mode,
    where: backend.where,
    getSession: (format, id) => backend.getSession(format, id),
    getTrace: (format, id, hash) => backend.getTrace(format, id, { hash }),
    reviews: (format, id) => backend.reviews(format, id),
    search: (q, format) => backend.search({ q, agent: format, limit: 50 }),
  };
  if (backend instanceof ServerBackend) {
    view.changes = (read) => {
      // The API answers with the entries themselves, so a page's are kept until asked for.
      let listed = new Map<string, ChangesPage["entries"][number]>();
      return readAll(
        {
          list: async (page) => {
            const got = await backend.db.changes(page);
            listed = new Map(got.entries.map((e) => [e.key, e]));
            return { keys: [...listed.keys()], cursor: got.cursor, truncated: got.truncated };
          },
          load: async (wanted) => wanted.flatMap((key) => listed.get(key) ?? []),
        },
        read,
      );
    };
  }
  if (backend instanceof ServerlessBackend) {
    const { instance, owner } = backend;
    view.pointer = async (format, id) => {
      const { getSession } = await import("@seshi/pipeline");
      return getSession(instance.store, owner, format, id);
    };
    view.changes = async (read) => {
      const { readChangeEntries } = await import("@seshi/store");
      const prefix = keys.changes(owner);
      // Keys name their time and session, so only the session's own entries are read.
      return readAll(
        {
          list: async ({ after, since, limit }) => {
            const page = await instance.store.list(prefix, {
              startAfter: after ?? `${prefix}${changeStamp(since)}`,
              limit,
            });
            return { keys: page.keys, cursor: page.keys.at(-1), truncated: page.truncated };
          },
          load: (wanted) => readChangeEntries(instance.store, owner, wanted),
        },
        read,
      );
    };
  }
  return view;
}

/** Pages through `feed` to its end for `read.archive`'s entries, judging each by its key, which
 * names its session. Not only up to the session's `updated_at`: an entry whose pointer write
 * failed is stamped after it, and is what the doctor is there to show. */
export async function readAll(feed: ChangeFeed, read: ChangesRead): Promise<ChangesFound> {
  const entries: ChangesPage["entries"] = [];
  let seen = 0;
  let after: string | undefined;
  for (;;) {
    const page = await feed.list({ after, since: read.since, limit: CHANGE_PAGE });
    const room = read.max - seen;
    const keys = page.keys.slice(0, room);
    seen += keys.length;
    const wanted = keys.filter((key) => parseChangeKey(key)?.archive_id === read.archive);
    if (wanted.length > 0) entries.push(...(await feed.load(wanted)));
    if (page.keys.length > room) return { entries, complete: false };
    if (!page.truncated || page.cursor === undefined) return { entries, complete: true };
    if (seen >= read.max) return { entries, complete: false };
    after = page.cursor;
  }
}
