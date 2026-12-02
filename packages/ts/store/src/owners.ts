import { assertOwner, isOwner, keys, PAST_FOLDER } from "./layout";
import type { ReadOptions, Store } from "./store";

export interface OwnersPage {
  owners: string[];
  cursor: string | undefined;
  truncated: boolean;
}

/** Owner ids in key order, up to `limit` (100 by default), after the owner `after`. A folder
 * whose name is not a valid owner id (written by hand) is skipped. It lists once per owner;
 * `read` says how each listing is made, and is asked again for each, so a deadline it sets is
 * each listing's own. */
export async function listOwners(
  store: Store,
  options: { after?: string; limit?: number; read?: () => ReadOptions } = {},
): Promise<OwnersPage> {
  const limit = options.limit ?? 100;
  const prefix = keys.owners();
  const owners: string[] = [];
  let startAfter =
    options.after === undefined
      ? undefined
      : `${keys.owner(assertOwner(options.after))}/${PAST_FOLDER}`;
  while (owners.length < limit) {
    const page = await store.list(prefix, { ...options.read?.(), startAfter, limit: 1 });
    const key = page.keys[0];
    if (key === undefined) return { owners, cursor: owners.at(-1), truncated: false };
    const name = key.slice(prefix.length).split("/", 1)[0] as string;
    if (isOwner(name)) owners.push(name);
    startAfter = `${prefix}${name}/${PAST_FOLDER}`;
  }
  const more = await store.list(prefix, { ...options.read?.(), startAfter, limit: 1 });
  return { owners, cursor: owners.at(-1), truncated: more.keys.length > 0 };
}
