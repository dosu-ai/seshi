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

/** Pages through `feed` for `read.archive`'s entries, judging each by its key: the feed is in
 * key order, which is time order, so it is complete at the first key stamped after
 * `read.until`, or at its end. */
export async function readAll(feed: ChangeFeed, read: ChangesRead): Promise<ChangesFound> {
  const until = Date.parse(read.until);
  const entries: ChangesPage["entries"] = [];
  let seen = 0;
  let after: string | undefined;
  for (;;) {
    const page = await feed.list({ after, since: read.since, limit: CHANGE_PAGE });
    const wanted: string[] = [];
    let complete: boolean | undefined;
    for (const key of page.keys) {
      const parsed = parseChangeKey(key);
      if (parsed && parsed.at > until) {
        complete = true;
        break;
      }
      if (seen >= read.max) {
        complete = false;
        break;
      }
      seen++;
      if (parsed?.archive_id === read.archive) wanted.push(key);
    }
    if (wanted.length > 0) entries.push(...(await feed.load(wanted)));
    if (complete !== undefined) return { entries, complete };
    if (!page.truncated || page.cursor === undefined) return { entries, complete: true };
    after = page.cursor;
  }
}
