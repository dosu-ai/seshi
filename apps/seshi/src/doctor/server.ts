import type { ChangeEntry } from "@seshi/model";
import { type Backend, ServerBackend, ServerlessBackend } from "../backend";
import type { ChangesFound, ChangesRead, ServerView } from "./deps";

const CHANGE_PAGE = 1000;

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
    view.changes = (read) =>
      readAll(
        (after) =>
          backend.db.changes(
            after ? { after, limit: CHANGE_PAGE } : { since: read.since, limit: CHANGE_PAGE },
          ),
        read,
      );
  }
  if (backend instanceof ServerlessBackend) {
    const { instance, owner } = backend;
    view.pointer = async (format, id) => {
      const { getSession } = await import("@seshi/pipeline");
      return getSession(instance.store, owner, format, id);
    };
    view.changes = async (read) => {
      const { readChanges } = await import("@seshi/store");
      return readAll(
        (after) =>
          readChanges(
            instance.store,
            owner,
            after ? { after, limit: CHANGE_PAGE } : { since: read.since, limit: CHANGE_PAGE },
          ),
        read,
      );
    };
  }
  return view;
}

/** Pages through the feed for `read.archive`'s entries. The feed is in time order, so it is
 * complete once an entry is stamped after `read.until`, or the feed ends. */
export async function readAll(
  page: (after?: string) => Promise<{
    entries: { key: string; entry: ChangeEntry }[];
    cursor: string | undefined;
    truncated: boolean;
  }>,
  read: Pick<ChangesRead, "until" | "archive" | "max">,
): Promise<ChangesFound> {
  const until = Date.parse(read.until);
  const entries: { key: string; entry: ChangeEntry }[] = [];
  let seen = 0;
  let after: string | undefined;
  for (;;) {
    const got = await page(after);
    for (const item of got.entries) {
      if (Date.parse(item.entry.at) > until) return { entries, complete: true };
      if (seen >= read.max) return { entries, complete: false };
      seen++;
      if (item.entry.archive_id === read.archive) entries.push(item);
    }
    if (!got.truncated || got.cursor === undefined) return { entries, complete: true };
    after = got.cursor;
  }
}
